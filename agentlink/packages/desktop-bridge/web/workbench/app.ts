import { Check, FileText, ShieldCheck, X } from "lucide";
import type { Tool, Resource } from "../../src/workbench/schema";
import type { Plan } from "../../src/workbench/workbench";
import type { Machine } from "../../src/workbench/fleet";
import type { Dimension } from "./usage";
import { accepts, button, clients, devices, h, i, layout, names, pages, protocols, type Page, type State } from "./view";

const app = document.querySelector<HTMLElement>("#app")!;
const panel = document.querySelector<HTMLDialogElement>("#panel")!;
const toast = document.querySelector<HTMLElement>("#toast")!;
const token = location.hash.slice(1) || sessionStorage.getItem("argus-workbench");
if (token) sessionStorage.setItem("argus-workbench", token);
history.replaceState(null, "", location.pathname);

let page: Page = "providers", tool: Tool = "codex", all = false, state: State, busy = false;
let dimension: Dimension = "bucket";
let machines: Machine[] = [], generation = 0, hideToast: number;
let receipt = sessionStorage.getItem("argus-receipt");
type Result = { message: string; id?: string; workspace?: string; handoffKey?: string };
type Preview = Omit<Plan, "run"> & { id: string };

async function api<T>(path: string, body: unknown = {}): Promise<T> {
  const response = await fetch("/api/" + path, { method: "POST", body: JSON.stringify(body),
    credentials: "omit", redirect: "error", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token } });
  if (response.status === 403) throw Error("请用终端输出的完整本机链接重新打开。");
  const result = await response.json();
  if (!response.ok) throw Error(result.error || "操作失败，请检查工作台。");
  return result as T;
}
function tell(message: string, error = false) {
  clearTimeout(hideToast);
  toast.hidden = false;
  toast.className = error ? "error" : "";
  toast.textContent = message;
  hideToast = window.setTimeout(() => { toast.hidden = true; }, error ? 8500 : 4100);
}
async function work(fn: () => Promise<unknown>) {
  if (busy) return;
  busy = true;
  document.body.setAttribute("aria-busy", "true");
  try { await fn(); }
  catch (e) {
    const msg = e instanceof Error ? e.message : "操作失败，请刷新后重试。";
    const submit = panel.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submit?.textContent === "执行中…") { submit.textContent = "请重新预览"; submit.disabled = true; }
    const error = panel.querySelector<HTMLElement>("[role=alert]");
    if (!state) app.textContent = msg;
    else if (panel.open && error) error.textContent = msg;
    else tell(msg, true);
  } finally {
    busy = false;
    document.body.removeAttribute("aria-busy");
  }
}
function field(label: string, content: string) { return `<label>${h(label)}${content}</label>`; }
function input(name: string, placeholder = "", value = "", other = "required") {
  return `<input name="${name}" placeholder="${h(placeholder)}" value="${h(value)}" ${other}>`;
}
const area = (name: string, ph: string, val = "", required = true) =>
  `<textarea spellcheck="false" name="${name}" placeholder="${h(ph)}" ${required ? "required" : ""}>${h(val)}</textarea>`;
const option = (id: string, label: string, chosen = false) =>
  `<option value="${h(id)}" ${chosen ? "selected" : ""}>${h(label)}</option>`;
function dialog(title: string, content: string, submit = "", action = "") {
  panel.innerHTML = `<form autocomplete="off" data-form="${action}"><header><h2 id="dialogTitle">${h(title)}</h2>
    ${button("cancel", "关闭", X, "icon quiet")}</header><div class="fields">${content}<div role="alert"></div></div>
    <footer>${button("cancel", submit ? "取消" : "关闭")}${submit ? `<button type="submit" class="primary">${h(submit)}</button>` : ""}</footer></form>`;
  if (!panel.open) panel.showModal();
  panel.querySelector<HTMLElement>("input:not([readonly]),textarea,select,button[type=submit]")?.focus();
}
function add(batch = false) {
  const protocol = { codex: "responses", claude: "anthropic", agy: "genai", dsh: "chat" }[tool];
  const tabs = `<div class="filter"><button type="button" aria-pressed="${!batch}" data-act="add">手动添加</button>
    <button type="button" aria-pressed="${batch}" data-act="batch">JSON 导入</button></div>`;
  const fields = batch ? field("配置数组", area("profiles", '[{"name":"OpenAI","protocol":"responses","url":"https://api.openai.com/v1","model":"gpt-5.4","key":"…"}]')) +
    "<p>协议可填 responses、anthropic、chat 或 genai。</p>" :
    field("名称", input("name", "如 Studio Relay")) +
    field("API 协议", `<select name="protocol">${Object.entries(protocols).map(([k, v]) => option(k, v, k === protocol)).join("")}</select>`) +
    field("接口地址", input("url", "https://api.example.org/v1", "", "type=url required")) +
    field("模型 ID", input("model", "填写供应商提供的模型 ID")) +
    field("API Key", input("key", "仅保存在本机", "", 'type="password" autocomplete="new-password" required')) +
    `<label id="auth" ${protocol !== "anthropic" ? "hidden" : ""}>Claude 鉴权<select name="auth">
    ${option("apiKey", "ANTHROPIC_API_KEY")}${option("token", "ANTHROPIC_AUTH_TOKEN")}</select></label>`;
  dialog("添加供应商", tabs + fields + (state.demo ? "<p>演示环境请使用虚构密钥。</p>" : ""), "预览导入", batch ? "batch" : "add");
}
function resource(value?: Resource) {
  const kind = value?.kind ?? page;
  const targets = value?.targets ?? [tool];
  const body = kind === "mcp" ?
    field("服务配置 · JSON", area("server", '{"url":"https://example.org/mcp"}',
      value?.kind === "mcp" ? JSON.stringify(value.server, null, 2) : "")) +
      '<p>本机命令格式为 <code>{"command":"example","args":["serve"]}</code>。请勿在参数中放入凭据。</p>' :
    field(kind === "skill" ? "SKILL.md" : "指令正文", area("body", "输入内容",
      value && "body" in value ? value.body : kind === "skill" ? "---\nname: review\ndescription: Review local changes\n---\n" : ""));
  dialog((value ? "编辑" : "新建") + pages[page][0],
    field("标识", input("name", "review", value?.name ?? (kind === "skill" ? "review" : ""), value ? "readonly" : "required")) +
    body + `<fieldset><legend>启用范围</legend>${clients.map(t => `<label class="tick">
    <input type="checkbox" name="targets" value="${t}" ${targets.includes(t) ? "checked" : ""}>${names[t]}</label>`).join("")}</fieldset>`,
    "预览变更", "sync");
}
function tasks(migrate: boolean) {
  const list = machines.filter(d => d.live);
  if (!list.length || (migrate && list.length < 2)) throw Error("在线设备不足。");
  const select = (name: string, index: number) =>
    `<select name="${name}">${list.map((d, n) => option(d.id, d.name, n === index)).join("")}</select>`;
  if (!migrate) return dialog("派发 Codex 任务",
    field("执行端", `<select name="device">${option("", "自动选择")}${list.map(d => option(d.id, d.name)).join("")}</select>`) +
    field("项目名称 · 精确匹配", input("project", "Argus")) + field("任务说明", area("prompt", "粘贴 ChatGPT 拟定的执行计划…")) +
    '<label class="tick"><input type="checkbox" name="allowUnknown">允许额度未知的设备参与选择</label>', "查找执行端", "dispatch");
  dialog("迁移工作区", field("源设备", select("source", 0)) + field("源项目", '<select required name="from"></select>') +
    field("目标设备", select("target", 1)) + field("目标项目", '<select required name="to"></select>') +
    field("未提交的相对文件路径 · 每行一个", area("paths", "src/main.ts")) +
    field("可选 · 填写后由 Claude Code 在目标端接手", area("claudePrompt", "留空仅迁移文件", "", false)), "检查迁移", "handoff");
  return Promise.all([projects("source"), projects("target")]);
}
async function projects(name: string) {
  const id = panel.querySelector<HTMLSelectElement>("[name=" + name + "]")!.value;
  const target = panel.querySelector<HTMLSelectElement>(name === "source" ? "[name=from]" : "[name=to]")!;
  target.innerHTML = option("", "选择项目");
  const rows = await api<{ id: string; name: string }[]>("projects", { device: id });
  target.innerHTML += rows.map(v => option(v.id, v.name + " · " + v.id.slice(0, 8))).join("");
}
function selection(rows: { id: string; name: string; host: string; model: string }[], limit: number) {
  return `<div class="choiceList">${rows.map((row, n) => `<label class="tick choice">
    <input type="checkbox" name="ids" value="${h(row.id)}" ${n < limit ? "checked" : ""}>
    <span><b>${h(row.name)}</b><small>${h(row.host)} · ${h(row.model)}</small></span></label>`).join("")}</div>`;
}
function measureAll() {
  const profiles = state.providers.filter(p => state.links[tool] || accepts[tool].includes(p.protocol));
  if (!profiles.length) throw Error("请先导入兼容的供应商配置。");
  dialog("批量测速", "<p>每次最多选择 12 份配置。在下一步核对请求地址。</p>" + selection(profiles, 12), "预览请求", "measure");
}
function chooseBackup() {
  const primary = state.providers.find(p => p.id === state.active[tool]);
  if (!primary) throw Error("请先设置主用配置。");
  const backups = state.providers.filter(p => p.id !== primary.id && (state.links[tool] || p.protocol === primary.protocol));
  if (!backups.length) throw Error(state.links[tool] ? "请先添加备用配置。" : "直连时需要另一份同协议配置。");
  dialog("设置备用供应商", `<div class="notice">${i(ShieldCheck)}${names[tool]} · 当前使用 ${h(primary.name)}</div>` +
    field("备用配置", `<select required name="backup">${backups.map(p => option(p.id, [p.name, protocols[p.protocol], p.model, p.host].join(" · "))).join("")}</select>`) +
    "<p>仅在本次服务运行期间生效。已接入网关时，关闭窗口仍会继续监测。退出 Argus 或终端服务后停止。</p>", "预览规则", "watch");
}
function scopeForm(id?: string) {
  const scope = state.scopes.find(v => v.id === id);
  const choices = state.providers.filter(p => p.id !== scope?.profile);
  if (!choices.length) return tell("请先添加可选的供应商配置。");
  dialog(scope ? "热切换 · " + scope.name : "新建独立路由 · " + names[tool],
    (scope ? input("scope", "", scope.id, 'type="hidden"') :
      field("路由名称", input("name", "如 review，使用小写字母开头")) +
      field("项目目录（留空则为命名会话）", input("project", "本机绝对路径", "", ""))) +
    field("上游模型", `<select name="id">${choices.map(p => option(p.id, p.name + " · " + p.model + " / " + protocols[p.protocol])).join("")}</select>`),
    "预览", scope ? "scope-switch" : "scope-create");
}
function budget(target: string) {
  const b = state.budgets[target], s = state.scopes.find(v => v.group === target);
  const value = (k: "daily" | "monthly" | "reserve") => input(k, k === "reserve" ? "必填" : "留空不限",
    String(b?.[k] ?? (k === "reserve" ? 0.05 : "")), 'type="number" min="0.000001" max="1000000" step="any"');
  dialog("设置预算", `<p>${h(target === "all" ? "全部流量" : s?.project || s?.name || "已撤销")}</p>` +
    input("target", "", target, 'type="hidden"') +
    field("每日限额 · 美元", value("daily")) + field("每月限额 · 美元", value("monthly")) +
    field("单次预留 · 美元", value("reserve")) +
    "<p>填入至少一项限额，预留不超过限额。两项限额均留空可关闭预算。请先设置费率。实际费用可能超过预留。</p>",
    "预览", "budget");
}
function pricing(id: string) {
  const p = state.providers.find(v => v.id === id);
  if (!p) throw Error("请先刷新配置。");
  const rates = state.rates[id];
  const price = (name: "input" | "output") => input(name, "留空不估算", String(rates?.[name] ?? ""),
    'type="number" min="0" max="1000000" step="any"');
  dialog("费率与上限", `<p>${h(p.name)} · ${h(p.model)} · ${h(p.host)}</p>` + input("id", "", id, 'type="hidden"') +
    field("输入单价 · 美元 / 百万 Token", price("input")) +
    field("输出单价 · 美元 / 百万 Token", price("output")) +
    field("每月生成请求上限", input("requests", "留空不限次数", String(rates?.requests ?? ""),
      'type="number" min="1" max="1000000000" step="1"')) +
    "<p>所有接入工具共享此配置的上限。每月按 UTC 重置，已转发的失败请求也计次。新单价只影响后续请求。</p>", "预览", "pricing");
}
async function preview(action: unknown) {
  const p = await api<Preview>("plan", { action, revision: state.revision });
  const mode = { create: "新建", edit: "更新", read: "读取", delete: "移除" };
  dialog(p.title, `<div class="notice">${i(ShieldCheck)}检查以下变更，预览有效期 2 分钟</div>
    ${p.paths.map(row => `<div class="path">${i(FileText)}<code>${h(row.file)}</code><small>${mode[row.mode]}</small></div>`).join("")}
    ${p.notes.map(n => `<p>${h(n)}</p>`).join("")}
    ${p.choices ? selection(p.choices.map(v => ({ ...v, name: v.name + " · " + v.tool + " / " + v.protocol })), 100 - state.providers.length) : ""}
    ${input("id", "", p.id, 'type="hidden"')}`, p.choices ? "导入所选" : "确认执行", "commit");
}
function parse(value: string) {
  try { return JSON.parse(value); } catch { throw Error("JSON 格式无效，请核对引号、括号和逗号。"); }
}
async function submit(form: HTMLFormElement) {
  const data = new FormData(form), value = (name: string) => String(data.get(name) ?? "");
  const op = form.dataset.form;
  if (op === "commit") {
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submit) submit.textContent = "执行中…";
    const result = await api<Result>("commit", { id: value("id"), ids: data.getAll("ids") });
    panel.close();
    if (result.id) {
      receipt = result.id;
      sessionStorage.setItem("argus-receipt", result.id);
    }
    await refresh();
    if (result.workspace || result.id) dialog("操作回执", `<p>${h(result.message)}</p>
      <code>${h(result.workspace ?? result.id)}</code><small>${h(result.handoffKey)}</small>`);
    else tell(result.message);
  } else if (op === "scope-create") {
    await preview({ op, tool, name: value("name"), project: value("project") || undefined, id: value("id") });
  } else if (op === "scope-switch") {
    await preview({ op, scope: value("scope"), id: value("id") });
  } else if (op === "budget") {
    const daily = Number(value("daily")) || null, monthly = Number(value("monthly")) || null;
    const reserve = Number(value("reserve"));
    if ((daily || monthly) && (!reserve || reserve > Math.min(daily ?? Infinity, monthly ?? Infinity)))
      throw Error("请填写不超过限额的单次预留。");
    if (!daily && !monthly && !state.budgets[value("target")]) throw Error("至少填写一项限额。");
    await preview({ op, target: value("target"), budget: daily || monthly ? { daily, monthly, reserve } : null });
  } else if (op === "pricing") {
    const number = (key: string) => value(key) ? Number(value(key)) : null;
    const rates = { input: number("input"), output: number("output"), requests: number("requests") };
    if ((rates.input === null) !== (rates.output === null)) throw Error("请同时填写输入和输出单价，或同时留空。");
    await preview({ op, id: value("id"), rates });
  } else if (op === "measure") {
    await preview({ op, ids: data.getAll("ids") });
  } else if (op === "watch") {
    await preview({ op, tool, primary: state.active[tool], backup: value("backup") });
  } else if (op === "batch" || op === "add") {
    await preview({ op: "import", profiles: op === "batch" ? parse(value("profiles")) : [Object.fromEntries(data)] });
  } else if (op === "sync") {
    await preview({ op, resource: { kind: page, name: value("name"), targets: data.getAll("targets"),
      ...(page === "mcp" ? { server: parse(value("server")) } : { body: value("body") }) } });
  } else if (op === "dispatch") {
    await preview({ op, device: value("device") || undefined, project: value("project"), prompt: value("prompt"),
      allowUnknown: data.has("allowUnknown") });
  } else if (op === "handoff") {
    await preview({ ...Object.fromEntries(data), op, paths: value("paths").split("\n").map(s => s.trim()).filter(Boolean) });
  }
}
async function fleetStatus() {
  const el = document.getElementById("machines");
  if (!el) return;
  const version = ++generation;
  try {
    const results = await api<Machine[]>("fleet");
    if (version !== generation || !el.isConnected) return;
    machines = results;
    el.innerHTML = devices(machines);
  } catch {
    if (version !== generation || !el.isConnected) return;
    machines = [];
    el.textContent = "设备遥测或预算不可用，请检查本机配置。";
  }
}
function draw() {
  app.innerHTML = layout(page, state, tool, all, dimension);
  const job = document.getElementById("job");
  if (job && receipt) job.innerHTML = `<div class="row">${i(Check)}<div class="label">最近的 Codex 任务<small>${h(receipt)}</small></div>${button("receipt", "查询状态")}</div>`;
  if (job) void fleetStatus();
}
async function refresh() { state = await api<State>("state"); draw(); }
window.addEventListener("argus-route-changed", () => {
  if (state && !panel.open && !busy) void work(refresh);
});
async function click(act: string, id: string) {
  switch (act) {
    case "cancel": return panel.close();
    case "nav": page = id as Page; return draw();
    case "tool": tool = id as Tool; all = false; return draw();
    case "filter": all = id === "all"; return draw();
    case "refresh": return refresh();
    case "add": case "batch": return add(act === "batch");
    case "new": return resource();
    case "edit": case "remove": {
      const r = await api<Resource>("edit", { id: page + "/" + id });
      return act === "remove" ? preview({ op: "sync", resource: r, remove: true }) : resource(r);
    }
    case "gateway-bind": case "switch": return preview({ op: act, tool, id });
    case "gateway-unbind": case "scan": return preview({ op: act, tool });
    case "pricing": return pricing(id);
    case "budget": return budget(id);
    case "dimension": dimension = id as Dimension; return draw();
    case "scope-create": return scopeForm();
    case "scope-switch": return scopeForm(id);
    case "scope-delete": return preview({ op: act, scope: id });
    case "migrate": return preview({ op: act });
    case "measure": return preview({ op: act, ids: [id] });
    case "diagnose": return preview({ op: act, id });
    case "measure-all": return measureAll();
    case "watch": return chooseBackup();
    case "gateway-demo": case "outage": case "stop-watch": {
      const result = await api<Result>(act, { tool, ...(act === "gateway-demo" && id ? { scope: id } : {}) });
      await refresh();
      return tell(result.message);
    }
    case "forget": case "restore": return preview({ op: act, id });
    case "dispatch": case "handoff": return tasks(act === "handoff");
    case "receipt": return tell((await api<Result>("receipt", { id: receipt })).message);
  }
}
document.addEventListener("click", e => {
  const b = (e.target as Element).closest<HTMLButtonElement>("button[data-act]");
  if (b) void work(() => click(b.dataset.act!, b.dataset.id ?? ""));
});
panel.addEventListener("submit", e => { e.preventDefault(); void work(() => submit(e.target as HTMLFormElement)); });
panel.addEventListener("cancel", e => { if (busy) e.preventDefault(); });
panel.addEventListener("close", () => { if (!panel.open) panel.replaceChildren(); });
panel.addEventListener("change", e => {
  const target = e.target as HTMLSelectElement;
  if (target.name === "protocol") document.getElementById("auth")!.hidden = target.value !== "anthropic";
  if (["source", "target"].includes(target.name)) void work(() => projects(target.name));
});
app.addEventListener("input", e => {
  const target = e.target as HTMLInputElement;
  if (target.id !== "query") return;
  const rows = [...app.querySelectorAll<HTMLElement>("[data-search]")];
  for (const row of rows) row.hidden = !row.dataset.search!.includes(target.value.trim().toLowerCase());
  document.getElementById("noMatch")!.hidden = !rows.length || rows.some(r => !r.hidden);
});
window.setInterval(() => { if (page === "fleet" && !document.hidden && !panel.open) void fleetStatus(); }, 30000);
window.setInterval(() => {
  const live = page === "gateway" || page === "scopes" || page === "usage";
  if (busy || !state || (!live && !state.policies.some(w => w.status === "watching")) || document.hidden || panel.open) return;
  if (page === "providers" && document.activeElement?.id === "query") return;
  void work(async () => {
    const next = await api<State>("state");
    const samePolicies = JSON.stringify(state.policies) === JSON.stringify(next.policies);
    if (samePolicies && (!live || (next.revision === state.revision &&
      JSON.stringify(next.gateway) === JSON.stringify(state.gateway) && JSON.stringify(next.active) === JSON.stringify(state.active)))) return;
    const scroll = document.querySelector("main")?.scrollTop ?? 0;
    const focus = document.activeElement instanceof HTMLButtonElement ? document.activeElement.dataset : null;
    state = next;
    draw();
    if (focus) Array.from(app.querySelectorAll("button")).find(b => b.dataset.act === focus.act && b.dataset.id === focus.id)?.focus({ preventScroll: true });
    const main = document.querySelector("main");
    if (main) main.scrollTop = scroll;
    const changed = next.policies.find(w => w.status !== "watching");
    if (!samePolicies && changed) tell(changed.detail);
  });
}, 10000);
void work(refresh);
