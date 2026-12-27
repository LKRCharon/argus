import { z } from "zod";
import { catalog, demoProbe, formatSample, measure, type Reading, type Probe } from "./health";
import { check, tool, type Tool, type Saved } from "./schema";
import type { Plan, Workbench } from "./workbench";

const id = z.string().uuid();
const routing = z.discriminatedUnion("op", [
  z.object({ op: z.literal("measure"), ids: z.array(id).min(1).max(12) }).strict(),
  z.object({ op: z.literal("watch"), tool, primary: id, backup: id }).strict(),
]);
type Policy = {
  primary: string; backup: string; tool: Tool; failures: number; requestFailures: number;
  status: "watching" | "paused" | "switched"; detail: string; nextAt: number;
};
type Watch = {
  policy: Policy; revision: string | null; change: Plan; busy: boolean; cancel: AbortController;
};
const delay = 60_000;
const outage = new Set(["limited", "unavailable", "timeout", "network"]);
const address = (p: Saved) => p.name + " · " + p.model + "\nGET " + catalog(p).href;

export class Routing {
  private readonly samples = new Map<string, Reading>();
  private readonly watchers = new Map<Tool, Watch>();
  private readonly cancelled = new AbortController();
  private measuring = false;

  constructor(private readonly desk: Workbench, private readonly probe: Probe = measure,
    private readonly clock: () => number = Date.now) {}

  status() {
    return { policies: [...this.watchers.values()].map(w => ({ ...w.policy })), readings: [...this.samples.values()] };
  }
  stop(input: unknown) {
    const t = tool.parse(input);
    this.watchers.get(t)?.cancel.abort();
    this.watchers.delete(t);
    return { message: "已关闭此工具的自动切换" };
  }
  close() {
    this.cancelled.abort();
    for (const t of this.watchers.keys()) this.stop(t);
  }
  observe(tool: Tool, profile: string, status: number) {
    const w = this.watchers.get(tool);
    if (!w || !this.current(w) || w.policy.primary !== profile) return;
    const p = w.policy;
    p.requestFailures = status === 429 || status >= 500 ? p.requestFailures + 1 : 0;
    // At the threshold, check the standby immediately. A failing standby
    // can only be checked again on the regular cadence. Never replay a POST.
    if (p.requestFailures === 3 && !w.busy) {
      p.nextAt = 0;
      void this.poll(w);
    }
  }
  private current(w: Watch) {
    return !w.cancel.signal.aborted && this.watchers.get(w.policy.tool) === w && w.policy.status === "watching";
  }
  private pause(w: Watch, reason: string) {
    w.policy.status = "paused";
    w.policy.detail = reason;
    w.cancel.abort();
  }
  private fresh(w: Watch) {
    if (!this.current(w)) return false;
    const state = this.desk.state();
    if (state.revision === w.revision && state.active[w.policy.tool] === w.policy.primary) return true;
    this.pause(w, "配置发生变化，请核对后重新启用。");
    return false;
  }
  private record(sample: Reading) {
    this.samples.set(sample.id, sample);
    if (this.samples.size > 100) this.samples.delete(this.samples.keys().next().value!);
  }
  private async poll(w: Watch, simulate = false) {
    const policy = w.policy;
    if (w.busy || !this.current(w) || policy.nextAt > this.clock()) return;
    w.busy = true;
    try {
      if (!this.fresh(w)) return;
      const profiles = this.desk.vault.load().state.profiles;
      const primary = profiles.find(p => p.id === policy.primary)!;
      const backup = profiles.find(p => p.id === policy.backup)!;
      const [a, b] = await Promise.all([this.probe(primary, w.cancel.signal), this.probe(backup, w.cancel.signal)]);
      if (simulate && this.probe === demoProbe) Object.assign(a, { status: "unavailable", http: 503 });
      if (!this.fresh(w)) return;
      this.record(a);
      this.record(b);
      policy.failures = outage.has(a.status) ? policy.failures + 1 : 0;
      policy.detail = "主用 " + formatSample(a) + "　备用 " + formatSample(b);
      if ((policy.failures < 3 && policy.requestFailures < 3) || b.status !== "ready") return;
      // This is the same file transaction the user previewed on opt-in.
      // All original contents and the vault revision must still match.
      w.change.run();
      policy.status = "switched";
      policy.detail = "已备份并切到 " + backup.name +
        (w.change.paths.length ? "。请重启工具核验。" : "。下次请求生效，无需重启。") + "自动切换已停止。";
    } catch {
      if (this.current(w)) this.pause(w, "配置冲突或监测异常，已暂停。请核对原生文件和备份记录。");
    } finally {
      policy.nextAt = this.clock() + delay;
      w.busy = false;
    }
  }
  async tick() { await Promise.all([...this.watchers.values()].map(w => this.poll(w))); }

  async demoOutage(input: unknown) {
    const w = this.watchers.get(tool.parse(input));
    check(this.probe === demoProbe && w && this.current(w) && !w.busy, "仅支持已启用监测的演示配置。");
    for (let n = 0; n < 3 && this.current(w); n++) {
      w.policy.nextAt = 0;
      await this.poll(w, true);
    }
    return { message: w.policy.detail };
  }

  plan(input: unknown, revision: unknown): Plan {
    const { state, revision: version } = this.desk.vault.load();
    check(revision === version && !state.pending, "工作台已变化，请重新预览。");
    const parsed = routing.safeParse(input);
    check(parsed.success, "请选择 1 到 12 份配置，或指定主用和备用供应商。");
    const a = parsed.data;
    const find = (id: string) => {
      const p = state.profiles.find(v => v.id === id);
      check(p, "找不到供应商。");
      return p;
    };
    const valid = () => {
      check(!this.cancelled.signal.aborted && this.desk.vault.load().revision === version, "工作台已变化，请重新预览。");
    };
    if (a.op === "measure") {
      const profiles = [...new Set(a.ids)].map(find);
      return {
        title: "检测 " + profiles.length + " 份配置", paths: [],
        notes: ["即将向以下地址发送对应 API 密钥以读取模型列表。不会发送提示词或跟随重定向。",
          ...profiles.map(address)],
        run: async () => {
          valid();
          check(!this.measuring, "正在测速，请稍候。");
          this.measuring = true;
          try {
            const results: Reading[] = [];
            for (let i = 0; i < profiles.length; i += 4) {
              valid();
              const batch = await Promise.all(profiles.slice(i, i + 4).map(p => this.probe(p, this.cancelled.signal)));
              for (const s of batch) this.record(s);
              results.push(...batch);
            }
            return { message: "已检测 " + results.length + " 项，" + results.filter(s => s.status === "ready").length + " 项列出目标模型" };
          } finally { this.measuring = false; }
        },
      };
    }
    const primary = find(a.primary), backup = find(a.backup);
    const active = () => check(this.desk.state().active[a.tool] === primary.id, "主用配置已变化，请刷新后重新选择。");
    active();
    check(primary.id !== backup.id && (state.gateway?.links[a.tool] || primary.protocol === backup.protocol),
      "直连时请使用另一份同协议配置。跨协议切换需先接入网关。");
    const change = this.desk.plan({ op: "switch", id: backup.id, tool: a.tool }, version);
    return {
      title: "启用自动切换 · " + a.tool, paths: change.paths,
      notes: ["将用各自的 API 密钥每分钟读取一次模型列表，仅本次服务运行期间有效。",
        "主用  " + address(primary), "备用  " + address(backup),
        change.paths.length ? "主用连续 3 次网络失败、超时、HTTP 429 或 5xx，且备用列出目标模型时，自动备份并写入以下配置。之后停止监测。" :
          "连续 3 次探测故障或连续 3 次生成请求返回 429、5xx，且备用列出目标模型时，热切换一次并停止监测。",
        "切换会影响后续请求的接收方及费用。不会转发或重试当前对话。", ...change.notes.slice(1)],
      run: async () => {
        valid();
        active();
        this.stop(a.tool);
        const watch: Watch = {
          revision: version, change, busy: false, cancel: new AbortController(),
          policy: { tool: a.tool, primary: primary.id, backup: backup.id, failures: 0, requestFailures: 0,
            nextAt: 0, status: "watching", detail: "首次检测中" },
        };
        this.watchers.set(a.tool, watch);
        await this.poll(watch);
        return { message: this.current(watch) ? "已启用本次会话的自动切换" : watch.policy.detail };
      },
    };
  }
}
