import { randomBytes, randomUUID } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import { realpathSync, statSync } from "node:fs";
import { check, action, compatible, tools, type Profile, type Resource, type Tool } from "./schema";
import { costGroup, digest, Edits, Vault, type State } from "./storage";
import { identity, sync } from "./resources";
import { active, gatewayProfile, same, scan, switchProvider } from "./providers";
import type { Roots } from "./formats";
import { migration } from "./migration";

const summary = (p: Profile) => ({ name: p.name, model: p.model, host: new URL(p.url).host, protocol: p.protocol });
const native = (t: Tool, p: Profile) => (compatible[p.protocol] as Tool[]).includes(t);
const defaultWire = { codex: "responses", claude: "anthropic", agy: "chat", dsh: "chat" } as const;
function binding(t: Tool, p: Profile & { id: string }) {
  check(!p.key.startsWith("argus-local-"), "不支持将本机网关作为上游。");
  const protocol = native(t, p) ? p.protocol : defaultWire[t];
  const model = protocol === p.protocol ? p.model : t === "codex" ? "gpt-5.4" :
    t === "claude" ? "claude-sonnet-4-6" : p.model;
  return { profile: p.id, protocol, model, token: "argus-local-" + randomBytes(32).toString("hex") };
}
const wireName = { responses: "Responses", anthropic: "Messages", chat: "Chat Completions", genai: "Gemini" };
function translation(from: Profile["protocol"], to: Profile["protocol"]) {
  if (from === to) return [];
  return [wireName[from] + " → " + wireName[to] + " · 跨协议转换文本和函数工具。单次输出上限 8192 Token。",
    "不传递私有推理内容、托管工具和服务端会话状态。图片、结构化输出、远程压缩等不兼容请求将被拒绝。"];
}
const warnings = {
  codex: "写入默认模型与 API 凭据。项目配置、环境变量和启动参数仍可能覆盖选择。",
  claude: "替换设置中的模型、端点与鉴权变量。请检查项目配置和外部环境变量。",
  agy: "替换共享的 gateway 和 models 节点，包括原有请求头与模型列表。",
  dsh: "更新 Argus 供应商与本地密钥引用。首次使用或更换模型后，需在 DSH 内选择对应模型。",
};
export interface Plan {
  title: string;
  paths: { file: string; mode: "create" | "edit" | "delete" | "read" }[];
  notes: string[];
  choices?: ReturnType<typeof migration>["choices"];
  run: (ids?: unknown) => unknown;
}

export class Workbench {
  readonly vault: Vault;
  gatewayPort?: number;
  constructor(readonly roots: Roots, private readonly ccDatabase?: string) {
    this.vault = new Vault(roots.home);
    this.vault.recover();
  }

  private current(state: State, t: Tool) {
    const link = state.gateway?.links[t];
    if (!link) return active(this.roots, t, state.profiles);
    const native = gatewayProfile(t, state.gateway!.port, link);
    return active(this.roots, t, [native]) === link.profile ? link.profile : "error";
  }

  state() {
    const { state, revision } = this.vault.load();
    check(!state.pending, "存在未恢复的配置，请先重启工作台。");
    return {
      revision,
      providers: state.profiles.map(p => ({ ...summary(p), id: p.id })),
      scopes: (state.gateway?.scopes ?? []).map(s => ({
        id: s.id, tool: s.tool, name: s.name, project: s.project, group: costGroup(s),
        profile: s.link.profile, model: s.link.model, protocol: s.link.protocol,
      })),
      budgets: state.budgets ?? {},
      active: Object.fromEntries(tools.map(t => [t, this.current(state, t)])),
      links: Object.fromEntries(tools.flatMap(t => {
        const b = state.gateway?.links[t];
        if (!b) return [];
        return [[t, { id: b.profile, model: b.model, protocol: b.protocol,
          url: gatewayProfile(t, state.gateway!.port, b).url }]];
      })) as Partial<Record<Tool, { id: string; model: string; protocol: Profile["protocol"]; url: string }>>,
      rates: state.rates ?? {},
      resources: state.resources.map(({ name, kind, targets }) => ({ name, kind, targets })),
      history: state.history.map(({ id, when, label, files }) => ({ id, when, label, count: files.length })),
    };
  }
  edit(id: string): Resource {
    const item = this.vault.load().state.resources.find(x => identity(x) === id);
    check(item, "资源不存在。");
    return item;
  }

  plan(input: unknown, expected?: string | null): Plan {
    const parsed = action.safeParse(input);
    check(parsed.success, "格式有误，请检查协议、HTTPS 地址、模型、密钥或资源字段。");
    const a = parsed.data;
    const { state, revision } = this.vault.load();
    check(expected === undefined || revision === expected, "工作台已变化，请刷新页面。");
    check(!state.gateway || state.gateway.port === this.gatewayPort,
      "另一工作台持有网关，请在原工作台操作。");
    const e = new Edits(), notes: string[] = [], r = this.roots;
    let title: string;
    switch (a.op) {
      case "migrate": {
        const source = migration(r.home, this.ccDatabase, state.profiles);
        const title = "从 CC Switch 导入";
        return {
          title, choices: source.choices, paths: [{ file: this.ccDatabase ? "ARGUS_CC_SWITCH_DB" : "~/.cc-switch/cc-switch.db", mode: "read" }],
          notes: ["仅将选中的 API 配置保存到本机。保留 CC Switch 数据和现有工具设置。", ...source.notes],
          run: (ids) => {
            const items = source.selected(ids);
            this.vault.commit(revision, { ...state, profiles: [...state.profiles, ...items] }, e, title, false, false);
            return { message: "已从 CC Switch 导入 " + items.length + " 份配置" };
          },
        };
      }
      case "scan":
      case "import": {
        const list = (a.op === "scan" ? scan(r, e, a.tool) : a.profiles)
          .filter(p => !p.key.startsWith("argus-local-"));
        check(list.length, "没有可导入的直接 API 凭据。可改用手动添加，不读取 OAuth 或外部环境变量。");
        for (const p of list) {
          if (state.profiles.some(q => same(p, q))) continue;
          state.profiles.push({ ...p, id: randomUUID() });
          notes.push([p.name, new URL(p.url).host, p.model].join("  /  "));
        }
        check(notes.length, "这些配置已存在，无需重复导入。");
        check(state.profiles.length <= 100, "最多保存 100 份供应商配置。");
        title = "导入 " + notes.length + " 份配置";
        notes.push("仅保存到本机工作台，不更改工具配置。");
        break;
      }
      case "forget": {
        const p = state.profiles.find(p => p.id === a.id);
        check(p, "配置不存在。");
        check(!tools.some(t => state.gateway?.links[t]?.profile === a.id || this.current(state, t) === a.id),
          "请先切换仍使用此配置的工具。");
        check(!state.gateway?.scopes?.some(s => s.link.profile === a.id), "请先切换仍使用此配置的项目或会话。");
        check(!state.history.some(item => tools.some(t => item.gateway?.links[t]?.profile === a.id) ||
          item.gateway?.scopes?.some(s => s.link.profile === a.id)),
          "恢复网关历史还需要这份配置，请保留到相关备份过期。");
        state.profiles = state.profiles.filter(p => p.id !== a.id);
        if (state.rates) delete state.rates[a.id];
        title = "移除 " + p.name;
        notes.push("仅从工作台移除。已存在的原生文件和历史备份会保留。此操作不可撤销。");
        break;
      }
      case "budget": {
        const s = state.gateway?.scopes?.find(s => costGroup(s) === a.target);
        check(s || a.target === "all" || state.budgets?.[a.target], "预算目标不存在。");
        const budgets = state.budgets ??= {};
        title = (a.budget ? "保存预算 · " : "移除预算 · ") +
          (s ? s.name : a.target === "all" ? "全部流量" : "已撤销路由");
        if (s?.project) notes.push(s.project + " · 此目录在所有工具间共享一份预算。");
        if (a.budget) {
          budgets[a.target] = a.budget;
          const { daily, monthly, reserve } = a.budget;
          notes.push("UTC 日限额 " + (daily ? "$" + daily : "不限") + " · 月限额 " + (monthly ? "$" + monthly : "不限"),
            "每次先预留 $" + reserve + "，多项预算取最大预留值。余额不足或未配置单价时拒绝转发。按请求开始时间记账。",
            "仅依据本机估算。实际消耗可能超过预留。缺失用量或中断会保留预留金额至当期结束。以供应商账单为准。");
        } else {
          delete budgets[a.target];
          notes.push("解除此项限制，不清除用量或其他预算。");
        }
        notes.push("立即影响后续请求，不改动客户端文件，不会随路由回滚。");
        break;
      }
      case "pricing": {
        const p = state.profiles.find(p => p.id === a.id);
        check(p, "配置不存在。");
        (state.rates ??= {})[p.id] = a.rates;
        title = "保存计费设置 · " + p.name;
        notes.push(p.model + " · " + new URL(p.url).host,
          a.rates.requests ? "每个 UTC 自然月最多转发 " + a.rates.requests + " 次生成请求。" : "不限制每月生成请求次数。",
          a.rates.input === null ? "不估算新增费用。" : "每百万 Token 输入 $" + a.rates.input + "，输出 $" + a.rates.output + "。仅对后续请求生效。");
        break;
      }
      case "scope-create": {
        const p = state.profiles.find(p => p.id === a.id);
        check(p && this.gatewayPort, "网关尚未启动或配置不存在。");
        const gateway = state.gateway ??= { port: this.gatewayPort, links: {} };
        const scopes = gateway.scopes ??= [];
        check(scopes.length < 64, "最多支持 64 条独立路由。");
        check(!scopes.some(s => s.tool === a.tool && s.name === a.name), "此工具下的路由名称已使用。");
        let project: string | undefined;
        if (a.project) {
          check(isAbsolute(a.project) && statSync(a.project, { throwIfNoEntry: false })?.isDirectory(),
            "请填写本机已有项目目录的绝对路径。");
          project = realpathSync(a.project);
          check(!scopes.some(s => s.tool === a.tool && s.project && !relative(s.project, project!)), "该工具在这个目录已有路由。");
        }
        const link = binding(a.tool, p);
        scopes.push({ id: randomUUID(), name: a.name, tool: a.tool, project, link });
        title = "新建" + (project ? "项目" : "会话") + "路由 · " + a.name;
        notes.push(a.tool + " → " + p.url + " · " + p.model, project ?? "启动时用 --session " + a.name + " 指定会话。",
          "通过 Argus 启动的工具使用独立配置。不更改默认路由或已有终端。", ...translation(link.protocol, p.protocol));
        break;
      }
      case "scope-switch":
      case "scope-delete": {
        const scopes = state.gateway?.scopes;
        const s = scopes?.find(s => s.id === a.scope);
        check(scopes && s && this.gatewayPort, "独立路由不存在或网关未就绪。");
        notes.push(s.tool + " · " + (s.project ?? s.name));
        if (a.op === "scope-delete") {
          title = "撤销独立路由 · " + s.name;
          scopes.splice(scopes.indexOf(s), 1);
          notes.push("新请求将被拒绝。在途请求继续，独立配置和本地会话文件保留。回滚会重新启用原令牌。");
        } else {
          const p = state.profiles.find(p => p.id === a.id);
          check(p && p.id !== s.link.profile && !p.key.startsWith("argus-local-"), "已在使用该配置或目标不可用。");
          s.link.profile = p.id;
          title = s.name + " → " + p.name;
          notes.push(p.url + " · " + p.model, "仅该路由的后续请求及其上下文将发往新供应商。其他路由和在途请求不变。",
            ...translation(s.link.protocol, p.protocol));
        }
        break;
      }
      case "gateway-bind": {
        const p = state.profiles.find(p => p.id === a.id);
        check(p && this.gatewayPort, "网关尚未启动或配置不存在。");
        const gateway = state.gateway ??= { port: this.gatewayPort, links: {} };
        check(gateway.port === this.gatewayPort && !gateway.links[a.tool], "请检查网关端口或已有接入。");
        const b = gateway.links[a.tool] = binding(a.tool, p);
        const local = gatewayProfile(a.tool, gateway.port, b);
        switchProvider(r, e, a.tool, local, true);
        (state.attachments ??= {})[b.token] = e.snapshot();
        title = a.tool + " · 接入本机网关";
        notes.push(local.url + " → " + p.url + " · " + p.model,
          "仅首次接入需要工具重新加载配置。原生文件保存专用本机令牌。所有模型请求将使用所选上游模型。",
          warnings[a.tool], "使用期间请保持 Argus 运行。客户端显示的模型名 " + b.model + " 是固定别名。切换从下一次请求生效。",
          ...translation(b.protocol, p.protocol));
        break;
      }
      case "gateway-unbind": {
        const gateway = state.gateway, b = gateway?.links[a.tool];
        check(gateway && b, "此工具未接入网关。");
        const p = state.profiles.find(p => p.id === b.profile);
        check(p && this.current(state, a.tool) === p.id, "工具配置已改变，无法安全写回。");
        delete gateway.links[a.tool];
        if (!native(a.tool, p)) {
          const originals = state.attachments?.[b.token];
          check(originals?.length, "旧版接入没有独立的原文件备份。请先切到工具支持的直连协议，再恢复直连。");
          for (const f of originals) {
            check(digest(e.get(f.path)) === f.after, "原生文件已有改动。请先切到工具支持的直连协议，再恢复直连。");
            e.set(f.path, f.before);
          }
          title = a.tool + " · 解除网关接入";
          notes.push("此工具无法直连当前上游。恢复接入网关前的文件，撤销本机令牌。请重新加载工具。");
          break;
        }
        switchProvider(r, e, a.tool, p);
        title = a.tool + " · 恢复直连";
        notes.push("将当前配置的真实 API 密钥写回工具。旧的网关令牌立即停止接收新请求，请重新加载工具。", p.url + " · " + p.model);
        break;
      }
      case "switch": {
        const p = state.profiles.find(p => p.id === a.id);
        check(p, "配置不存在。");
        const b = state.gateway?.links[a.tool];
        if (b) {
          check(this.gatewayPort === state.gateway?.port && this.current(state, a.tool) === b.profile,
            "本机网关未就绪或工具配置已改变，请重新检查。");
          check(b.profile !== p.id && !p.key.startsWith("argus-local-"), "已在使用该配置或目标不可用。");
          b.profile = p.id;
          title = a.tool + " · 热切换到 " + p.name;
          notes.push(p.url + " · " + p.model, "不改动工具文件。在途请求继续由原供应商完成。后续请求和随附的上下文会发送给新供应商。",
            ...translation(b.protocol, p.protocol));
          break;
        }
        switchProvider(r, e, a.tool, p);
        check(e.writes.size, "原生配置已经一致。");
        title = a.tool + " → " + p.name;
        notes.push(p.url + "  /  " + p.model, warnings[a.tool], "凭据会写入工具原生文件。切换后请重启对应工具核验。");
        break;
      }
      case "restore": {
        const last = state.history.shift();
        check(last && last.id === a.id, "仅允许按时间倒序逐次恢复。");
        for (const f of last.files) {
          check(digest(e.get(f.path)) === f.after, "原生配置已被外部修改，无法安全回滚。");
          e.set(f.path, f.before);
        }
        state.resources = last.resources;
        if (last.gateway !== undefined) {
          check(!last.gateway || last.gateway.port === this.gatewayPort, "恢复前请先启动原网关。");
          state.gateway = last.gateway ?? undefined;
        }
        title = "回滚 · " + last.label;
        notes.push(last.gateway !== undefined && !last.files.length ? "恢复上次切换前的网关路由，不改写工具文件。" :
          "恢复上次操作前的文件内容和设置。此条备份将被消费。");
        break;
      }
      case "sync":
        state.resources = sync(r, e, state.resources, a.resource, a.remove);
        title = (a.remove ? "移除 " : "保存 ") + identity(a.resource);
        if (!a.remove) notes.push("启用范围  " + (a.resource.targets.join(" · ") || "仅保存到资源库"));
        notes.push("仅写入配置。启用前请核对来源，目标工具可能自动运行 MCP 命令或载入指令。");
        break;
    }
    const paths: Plan["paths"] = [];
    for (const [path, old] of e.original) {
      if (!e.writes.has(path) && a.op !== "scan") continue;
      const rel = relative(r.home, path);
      paths.push({
        file: rel.startsWith("..") || /^[a-z]:/i.test(rel) ? path : "~/" + rel.split(sep).join("/"),
        mode: a.op === "scan" ? "read" : old === null ? "create" : e.get(path) === null ? "delete" : "edit",
      });
    }
    return { title, notes, paths, run: () => {
      if (a.op === "switch" && state.gateway?.links[a.tool]) {
        const current = this.vault.load().state;
        check(current.gateway?.links[a.tool] && this.current(current, a.tool) === current.gateway.links[a.tool]!.profile,
          "网关接入配置已变化，请重新预览。");
      }
      this.vault.commit(revision, state, e, title, a.op === "restore", a.op === "sync");
      return { message: "已完成 · " + title };
    } };
  }
}
