import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { CollaborationClient } from "../collaboration-client";
import { CollaborationStore } from "../collaboration-store";
import { validatePortableHandoffPath } from "../workspace-handoff";
import { check, Notice } from "./schema";
import { Edits } from "./storage";
import type { Plan } from "./workbench";

const deviceId = z.string().regex(/^[a-z0-9-]{1,40}$/);
const project = z.object({ id: z.string().uuid(), name: z.string().min(1).max(240) });
const task = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("dispatch"), project: project.shape.name, device: deviceId.optional(),
    prompt: z.string().trim().min(1).max(32000), allowUnknown: z.boolean().default(false),
  }).strict(),
  z.object({
    op: z.literal("handoff"), source: deviceId, target: deviceId,
    from: z.string().uuid(), to: z.string().uuid(), paths: z.array(z.string()).min(1).max(100),
    claudePrompt: z.string().trim().max(32000).optional(),
  }).strict(),
]);
const percent = z.number().finite().min(0).max(100);
const budget = z.object({ remainingPercent: percent, capturedAt: z.string().datetime() }).strict();
type Budget = z.infer<typeof budget>;
const window = z.object({ usedPercent: percent, resetsAt: z.string().nullable() });
const telemetry = z.object({
  collectedAt: z.string(), desktopConnected: z.boolean(),
  agents: z.array(z.object({ agent: z.string(), available: z.boolean(), activeSessions: z.number().int().nonnegative(),
    capabilities: z.array(z.string()) })),
  alerts: z.object({ pendingApprovalsCount: z.number().nonnegative(), stalledTurns: z.number().nonnegative() }),
  codexQuota: z.object({ status: z.enum(["api-key", "quota", "no-codex", "no-snapshot"]),
    primary: window.nullable(), secondary: window.nullable(), capturedAt: z.string().nullable() }),
});
const device = z.object({ id: deviceId, name: z.string().max(100), online: z.boolean(), telemetry: z.unknown() });
type Backend = Pick<CollaborationClient, "fleetStatus" | "listProjects" | "startTask" | "handoffSync" | "taskStatus" | "delegateToAgent">;
const fresh = (iso: string | null, now: number, ttl: number) => {
  const age = now - Date.parse(iso ?? "");
  return age >= -30_000 && age <= ttl;
};
export function describe(raw: unknown, now: number, apiBudget?: Budget) {
  const { id, name, online, telemetry: data } = device.parse(raw);
  const t = telemetry.safeParse(data).data;
  const codex = t?.agents.find(a => a.agent === "codex");
  const live = !!(online && t && fresh(t.collectedAt, now, 90_000));
  const q = t?.codexQuota;
  const windows = [q?.primary, q?.secondary].filter(w => !!w);
  const source = apiBudget ? "budget" : q?.status ?? "no-snapshot";
  const capturedAt = apiBudget ? apiBudget.capturedAt : q?.capturedAt ?? null;
  const valid = fresh(capturedAt, now, 30 * 60_000);
  const remaining = apiBudget ? apiBudget.remainingPercent :
    q?.status === "quota" && q.primary ? Math.round((100 - Math.max(...windows.map(w => w!.usedPercent))) * 10) / 10 : null;
  const stale = remaining !== null && (!valid || (!apiBudget && windows.some(w => w!.resetsAt && !(Date.parse(w!.resetsAt) > now))));
  const reason = !online ? "离线" : !live ? "遥测已过期" :
    !t?.desktopConnected || !codex?.available || !codex.capabilities.includes("new") ? "Codex 未就绪" :
    t.alerts.stalledTurns > 0 ? "任务停滞" : t.alerts.pendingApprovalsCount > 0 ? "等待审批" :
    stale ? "额度已过期" : remaining === 0 ? "额度已用尽" :
    !apiBudget && q?.status === "no-codex" ? "未发现 Codex" : null;
  return { id, name, online, live, reason, remaining: stale ? null : remaining, source, capturedAt,
    load: codex?.activeSessions ?? 0, claude: !!t?.agents.some(a => a.agent === "claude" && a.available && a.capabilities.includes("new")) };
}
export type Machine = ReturnType<typeof describe>;

export class Fleet {
  constructor(readonly client: Backend, readonly budgets: () => Record<string, Budget> = () => ({})) {}
  async status() {
    const result = await this.client.fleetStatus(), budgets = this.budgets(), now = Date.now();
    return z.array(device).max(16).parse(result.devices).map(d => describe(d, now, budgets[d.id]));
  }
  async projects(id: string) {
    const result = await this.client.listProjects(deviceId.parse(id));
    return z.array(project).max(200).parse(result.projects);
  }
  async receipt(id: string) {
    const job = await this.client.taskStatus(z.string().uuid().parse(id));
    return { message: "Codex · " + String(job.state), id };
  }
  async plan(raw: unknown): Promise<Plan> {
    const parsed = task.safeParse(raw);
    check(parsed.success, "请核对项目、设备和任务内容。");
    const a = parsed.data, requestId = randomUUID();
    if (a.op === "dispatch") {
      const choose = async () => {
        const available = (await this.status()).filter(d => !d.reason && (!a.device || d.id === a.device) &&
          (d.remaining !== null || a.allowUnknown));
        const options = await Promise.all(available.map(async d => {
          try {
            const list = (await this.projects(d.id)).filter(p => p.name === a.project);
            if (list.length === 1) return { d, p: list[0] };
          } catch { /* unavailable inventory cannot receive a task */ }
        }));
        const candidates = options.filter(x => x !== undefined);
        return candidates.sort(({ d: x }, { d: y }) =>
          (y.remaining ?? -1) - (x.remaining ?? -1) || x.load - y.load || x.id.localeCompare(y.id));
      };
      const choice = (await choose())[0];
      check(choice, "没有可用且项目名称唯一的执行端。请检查额度、审批与项目列表。");
      const { d, p } = choice;
      return {
        title: "启动 Codex · " + d.name, paths: [],
        notes: [a.project + "  /  " + p.id, (d.remaining === null ? "额度未知" : "可用 " + d.remaining + "%") +
          "  ·  " + d.load + " 个活跃会话", a.prompt, "将新建会话并发送以上内容，可能消耗额度。确认后不会自动改派。"],
        run: async () => {
          const again = (await choose()).find(x => x.d.id === d.id && x.p.id === p.id);
          check(again && !(d.remaining !== null && again.d.remaining === null), "设备状态或项目已变化，请重新选择。");
          const job = await this.client.startTask({ requestId, deviceId: d.id, projectId: p.id, prompt: a.prompt });
          return { message: "Codex · " + String(job.state), id: requestId };
        },
      };
    }
    check(a.source !== a.target, "请选择另一台目标设备。");
    const paths = [...new Set(a.paths.map(path => validatePortableHandoffPath(path)))];
    const resolve = async () => {
      const devices = await this.status();
      const source = devices.find(x => x.id === a.source), target = devices.find(x => x.id === a.target);
      check(source?.live && target?.live, "设备不在线或遥测过期。");
      check(!a.claudePrompt || target.claude, "目标设备不支持新建 Claude Code 任务。");
      const from = (await this.projects(a.source)).find(p => p.id === a.from);
      const to = (await this.projects(a.target)).find(p => p.id === a.to);
      check(from && to, "源或目标项目已变更。");
      return source.name + " / " + from.name + " → " + target.name + " / " + to.name;
    };
    const line = await resolve();
    return {
      title: "迁移工作区", paths: paths.map(file => ({ file, mode: "read" })),
      notes: [line, "确认时读取选中路径的未提交变更，写入目标隔离 worktree。不会中断源会话，也不传输原对话。",
        a.claudePrompt ? "将启动 Claude Code，可能消耗额度。\n" + a.claudePrompt : "仅暂存文件，不启动模型。"],
      run: async () => {
        check(await resolve() === line, "项目或设备已变更，请重新选择。");
        try {
          const result = await this.client.handoffSync({ requestId, sourceDeviceId: a.source, sourceProjectId: a.from,
            targetDeviceId: a.target, targetProjectId: a.to, mode: "isolated-worktree", strict: true, paths,
          });
          const complete = result.mode === "isolated-worktree" && result.commitMatched === true &&
            result.skipped.length === 0 && paths.length === result.fileCount + result.deletedCount &&
            [...result.files.map((f: { path: string }) => f.path), ...result.deleted].every(p => paths.includes(p));
          let note = complete ? "" : " · 基线或变更清单不匹配，请手动核对，未启动模型";
          if (a.claudePrompt && complete) {
            const job = await this.client.delegateToAgent({ requestId: "ha_" + requestId, deviceId: a.target,
              agent: "claude", cwd: result.stagedWorkspace, prompt: a.claudePrompt });
            note = " · Claude " + job.state;
          }
          return { message: "已暂存 " + result.fileCount + " 个文件，删除 " + result.deletedCount + " 项" +
            note, workspace: result.stagedWorkspace,
            handoffKey: result.handoffKey };
        } catch { throw new Notice("迁移结果未确认，请在目标端核对 h_" + requestId + "，不要重复派发。"); }
      },
    };
  }
}

export function configuredFleet(home: string, dir: string, env: Record<string, string | undefined>) {
  const raw = env.ARGUS_COLLAB_DEVICES?.trim();
  const settings = raw ? null : new Edits().get(join(env.ARGUS_GATEWAY_HOME || join(home, "argus-desktop-gateway"), "config.json"));
  if (!raw && !settings) return null;
  const devices = raw ? JSON.parse(raw) : JSON.parse(settings!).devices;
  const client = new CollaborationClient(devices, new CollaborationStore(join(dir, "jobs.sqlite")),
    (url, init) => fetch(url, { ...init, redirect: "error" }));
  return new Fleet(client, () => {
    const json = new Edits().get(join(dir, "budgets.json"));
    return json === null ? {} : z.record(deviceId, budget).parse(JSON.parse(json));
  });
}
