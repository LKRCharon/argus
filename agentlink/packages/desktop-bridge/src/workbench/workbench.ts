import { randomUUID } from "node:crypto";
import { relative, sep } from "node:path";
import { check, action, tools, type Profile, type Resource } from "./schema";
import { digest, Edits, Vault } from "./storage";
import { identity, sync } from "./resources";
import { active, same, scan, switchProvider } from "./providers";
import type { Roots } from "./formats";
import { migration } from "./migration";

const summary = (p: Profile) => ({ name: p.name, model: p.model, host: new URL(p.url).host, protocol: p.protocol });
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
  constructor(readonly roots: Roots, private readonly ccDatabase?: string) {
    this.vault = new Vault(roots.home);
    this.vault.recover();
  }

  state() {
    const { state, revision } = this.vault.load();
    check(!state.pending, "存在未恢复的配置，请先重启工作台。");
    return {
      revision,
      providers: state.profiles.map(p => ({ ...summary(p), id: p.id })),
      active: Object.fromEntries(tools.map(t => [t, active(this.roots, t, state.profiles)])),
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
        const list = a.op === "scan" ? scan(r, e, a.tool) : a.profiles;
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
        check(!tools.some(t => active(r, t, state.profiles) === a.id), "请先切换仍使用此配置的工具。");
        state.profiles = state.profiles.filter(p => p.id !== a.id);
        title = "移除 " + p.name;
        notes.push("仅从工作台移除。已存在的原生文件和历史备份会保留。此操作不可撤销。");
        break;
      }
      case "switch": {
        const p = state.profiles.find(p => p.id === a.id);
        check(p, "配置不存在。");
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
        title = "回滚 · " + last.label;
        notes.push("恢复上次操作前的文件内容和资源清单。此条备份将被消费。");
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
      this.vault.commit(revision, state, e, title, a.op === "restore", a.op === "sync");
      return { message: "已完成 · " + title };
    } };
  }
}
