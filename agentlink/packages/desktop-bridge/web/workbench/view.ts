import {
  Activity, ArrowDownToLine, ArrowRight, ArrowUpRight, Blocks, BookOpenText, Check, ChevronRight, CircleAlert,
  Command, Cpu, FileCode2, FileText, FolderSync, HardDrive, History, KeyRound, Layers, LockKeyhole, Monitor,
  Network, Pencil, Plus, RefreshCw, RotateCcw, Search, Server, ShieldCheck, Terminal, Trash2, Gauge, Zap, Router, SlidersHorizontal,
} from "lucide";
import type { Machine } from "../../src/workbench/fleet";
import type { Tool } from "../../src/workbench/schema";
import type { Workbench } from "../../src/workbench/workbench";
import type { Routing } from "../../src/workbench/routing";
import type { LocalApi } from "../../src/workbench/local-api";
import { dimensions, summarize, type Dimension } from "./usage";

export type State = ReturnType<Workbench["state"]> & ReturnType<Routing["status"]> & {
  diagnostics: ReturnType<LocalApi["diagnostics"]["status"]>;
  demo: boolean; fleet: boolean; fleetError: boolean; gateway: ReturnType<LocalApi["status"]>;
};
export const names = { codex: "Codex", claude: "Claude Code", agy: "Antigravity", dsh: "DeepSeek Harness" };
export const clients = Object.keys(names) as Tool[];
export const protocols = { responses: "Responses", anthropic: "Messages", chat: "Chat Completions", genai: "Gemini" };
export const accepts = { codex: ["responses"], claude: ["anthropic"], agy: ["genai", "chat"], dsh: ["chat", "responses", "anthropic"] };
export const pages = {
  providers: ["供应商", Layers], mcp: ["MCP 服务", Blocks], skill: ["Skills", FileCode2],
  routing: ["测速与切换", Gauge],
  gateway: ["API 网关", Router],
  scopes: ["项目与会话", Terminal],
  usage: ["用量与预算", Activity],
  prompt: ["提示词", BookOpenText], fleet: ["执行设备", Network], history: ["备份与回滚", History],
} as const;
export type Page = keyof typeof pages;

export const h = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
type Icon = typeof Plus;
export const i = (icon: Icon) => `<svg class="ico" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${icon.map(([tag, attrs]) =>
    `<${tag} ${Object.entries(attrs).map(([k, v]) => k + '="' + h(v) + '"').join(" ")}/>`).join("")}</svg>`;
export function button(action: string, label: string, icon?: Icon, style = "", id = "") {
  return `<button type="button" data-act="${action}" data-id="${h(id)}" class="${style}" title="${h(label)}" aria-label="${h(label)}">${icon ? i(icon) : ""}${style.includes("icon") ? "" : h(label)}</button>`;
}
const toolIcons = { codex: Terminal, claude: Command, agy: Zap, dsh: Cpu };
const mark = (t: Tool) => `<span class="toolLogo ${t}">${i(toolIcons[t])}</span>`;
export function blank(icon: Icon, title: string, body: string, actions = "") {
  return `<div class="blank">${i(icon)}<strong>${h(title)}</strong><p>${h(body)}</p>${actions}</div>`;
}
export const date = (when: number | string) => new Date(when).toLocaleString("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

function navigation(page: Page, s: State) {
  const groups: [string, Page[]][] = [["工作台", ["providers", "gateway", "scopes", "routing", "usage", "fleet"]], ["共享资源", ["mcp", "skill", "prompt"]], ["本机", ["history"]]];
  return `<aside><div class="brand"><img width="34" height="34" src="/icon.png" alt="">Argus<small>LOCAL</small></div>
    <nav>${groups.map(([name, items]) => `<span class="eyebrow">${name}</span>${items.map(k => {
      const [title, icon] = pages[k];
      const count = k === "history" ? s.history.length : k === "providers" ? s.providers.length :
        k === "gateway" ? Object.keys(s.links).length :
        k === "scopes" ? s.scopes.length :
        k === "routing" ? s.policies.filter(v => v.status === "watching").length :
        k === "fleet" || k === "usage" ? null : s.resources.filter(v => v.kind === k).length;
      return `<button data-act="nav" data-id="${k}" aria-current="${k === page ? "page" : "false"}">${i(icon)}${title}${count ? `<small>${count}</small>` : ""}</button>`;
    }).join("")}`).join("")}</nav>
    <div class="foot">${i(LockKeyhole)}<div>${s.demo ? "演示环境" : "仅限本机"}<small>${s.demo ? "独立样例数据" : "127.0.0.1"}</small></div></div></aside>`;
}
function orbit() {
  return `<svg class="orbit" aria-hidden="true" viewBox="0 0 400 180" fill="none">
    <defs><linearGradient id="ray"><stop stop-color="#8a83ff"/><stop offset="1" stop-color="#70e4ff"/></linearGradient></defs>
    <g transform="translate(232 92) rotate(-24)" stroke="url(#ray)" stroke-width=".75">
    ${Array.from({ length: 31 }, (_, k) =>
      `<ellipse rx="${69 + k * 3.1}" ry="${26 + k * 2}" transform="rotate(${k * 3.3 - 55})" opacity="${.82 - k * .016}"/>`).join("")}
    <ellipse rx="183" ry="53" opacity=".32"/><circle cx="183" r="4" fill="#bff5ff"/>
    <circle cx="0" cy="0" r="13" stroke="#b4e6ff" stroke-width="1.25"/><circle r="5" fill="#cff7ff"/></g></svg>`;
}

function picker(s: State, t: Tool) {
  return `<div class="tools" role="group" aria-label="选择编程工具">${clients.map(k =>
    `<button data-act="tool" data-id="${k}" aria-pressed="${k === t}">${mark(k)}<span>${names[k]}<small>${h(s.providers.find(v => v.id === s.active[k])?.name ?? (s.active[k] === "error" ? "待检查" : "未关联"))}</small></span></button>`).join("")}</div>`;
}

function providers(s: State, t: Tool, all: boolean) {
  const profile = (key: Tool) => s.providers.find(p => p.id === s.active[key]);
  const link = s.links[t];
  const p = profile(t), enabled = s.providers.filter(v => link || accepts[t].includes(v.protocol));
  const warning = s.active[t] === "error";
  const rows = (all ? s.providers : enabled).map(v => {
    const selected = p?.id === v.id;
    const used = clients.filter(key => s.active[key] === v.id);
    return `<div class="row provider" data-search="${h([v.name, v.host, v.model, protocols[v.protocol]].join(" ").toLowerCase())}">
      <span class="avatar tone${v.name.charCodeAt(0) % 5}">${h(v.name[0].toUpperCase())}</span>
      <div class="label"><strong>${h(v.name)}</strong><small>${h(v.host)}</small></div>
      <div class="model"><code>${h(v.model)}</code><small>${protocols[v.protocol]}</small></div>
      <div class="end">${selected ? `<span class="chip">${i(Check)}已配置</span>` : enabled.includes(v) ?
        button("switch", link ? "热切换" : "切换", ArrowRight, "swap", v.id) :
        button("gateway-bind", "接入网关", Router, "swap", v.id)}
        ${used.length ? `<span class="icon muted" title="${used.map(k => names[k]).join(" · ")}">${i(LockKeyhole)}</span>` : button("forget", "移除", Trash2, "icon quiet danger", v.id)}</div></div>`;
  }).join("");
  return `${picker(s, t)}
    <section class="hero">${orbit()}<div class="heroContent">
      <div class="kicker"><b class="dot ${p ? "" : "off"}"></b>${names[t]}<span> / </span>${t === "dsh" ? "Argus 供应商" : "默认配置"}</div>
      <h2>${h(p?.name ?? (warning ? "需要检查配置" : "关联第一份 API 配置"))}</h2>
      ${p ? `<p><code>${h(p.model)}</code><em>·</em>${h(p.host)}</p>` :
        `<p>${warning ? "原生配置暂时无法解析，请先核对文件。" : "从已有设置导入，或手动添加供应商。"}</p>`}
      </div>${link ? button("nav", "网关已接入", Router, "glass", "gateway") :
        button("scan", "读取 " + names[t] + " 配置", ArrowDownToLine, "glass")}</section>
    ${s.demo ? `<div class="sheet row demoGuide">${i(Terminal)}<div class="label"><strong>两个终端，两条独立路由</strong>
      <p>新建 review 和 write，只切换其中一个会话。全部使用离线样例。</p></div>
      ${button("nav", "开始体验", ArrowRight, "swap", "scopes")}</div>` : ""}
    <div class="sectionTitle"><h2>供应商配置</h2>
      <div class="filter"><button data-act="filter" data-id="match" aria-pressed="${!all}">兼容 ${enabled.length}</button>
      <button data-act="filter" data-id="all" aria-pressed="${all}">全部 ${s.providers.length}</button></div>
      <label class="search">${i(Search)}<input type="search" id="query" aria-label="搜索配置" placeholder="搜索名称或模型"></label></div>
    <div class="sheet">${rows || blank(KeyRound, "还没有兼容的配置", "此工具可用 " + accepts[t].map(k => protocols[k as keyof typeof protocols]).join(" / "),
      button("add", "添加供应商", Plus))}<p id="noMatch" hidden>没有匹配的配置</p></div>
    <p class="hint">${i(ShieldCheck)}${link ? "下一次请求使用新上游，已开始的回复继续完成。" :
      "直连切换后可能需要重启。接入 API 网关后可热切换。" + (t === "dsh" ? "请在 DSH 内选中模型。" : "")}</p>`;
}

function usage(s: State, dimension: Dimension) {
  const { today, month } = s.gateway;
  const { total, groups, days, targets } = summarize(s, dimension);
  const count = (n: number) => n.toLocaleString("zh-CN");
  const usd = (v: number) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  const peak = Math.max(1, ...days.map(d => d.requests));
  const strips = days.map((d, index) => {
    const height = Math.max(2, d.requests * 82 / peak);
    const label = d.day + " · " + d.requests + " 次 · " + (d.priced ? usd(d.usd) : "无估价");
    return `<g><title>${h(label)}</title><rect x="${index * 22 + 3}" y="${89 - height}" rx="3" width="15" height="${height}"
      fill="${d.requests ? d.day === today ? "var(--ok)" : "var(--accent)" : "var(--line)"}"/>
      ${index === 0 || (index + 1) % 5 === 0 ? `<text x="${index * 22 + 10}" y="108" text-anchor="middle">${index + 1}</text>` : ""}</g>`;
  }).join("");
  const metric = (title: string, n: string, hint: string) =>
    `<div><small>${title}</small><b>${n}</b><small>${hint}</small></div>`;
  const progress = (name: string, used: number, limit?: number | null) => `<div><small>${name} · ${limit ? "已占用" : "无限额"}</small>
    <strong class="${limit && used >= limit ? "danger" : ""}">${usd(used)}${limit ? " / " + usd(limit) : ""}</strong>
    ${limit ? `<progress aria-label="${name}占用" max="${limit}" value="${Math.min(used, limit)}"></progress>` : ""}</div>`;
  const rows = targets.map(v => {
    const b = s.budgets[v.id];
    return `<div class="row costRow"><div class="label"><strong title="${h(v.title)}">${h(v.title)}</strong>
      <small>${b ? "每次预留 " + usd(b.reserve) : "未设置预算"}</small></div>
      ${progress("今日", v.now, b?.daily)}${progress("本月", v.month, b?.monthly)}
      ${button("budget", "设置预算", SlidersHorizontal, "icon quiet", v.id)}</div>`;
  }).join("");
  const detail = groups.map(g => `<div class="row costRow">
    <div class="label"><strong title="${h(g.title)}">${h(g.title)}</strong><small>${h(g.detail)}${g.detail ? " · " : ""}${count(g.requests)} 次 · ${count(g.errors)} 异常</small></div>
    <div><strong>${g.measured ? count(g.input) + " 入" : "未知"}</strong><small>${g.measured ? count(g.output) + " 出" : "无用量"}</small></div>
    <div><strong>${g.priced ? usd(g.usd) : "—"}</strong><small>${g.priced} / ${g.requests} 已估价</small></div>
    ${dimension === "profile" && g.detail ? button("pricing", "费率与上限", SlidersHorizontal, "icon quiet", g.key) : ""}</div>`).join("");
  return `<div class="sheet insight"><div class="figures">
    ${metric("本月估算费用", total.priced ? usd(total.usd) : "—", total.priced + " / " + total.requests + " 已估价")}
    ${metric("请求次数", count(total.requests), count(total.errors) + " 次异常")}
    ${metric("已知 Token", total.measured ? count(total.input + total.output) : "—", (total.requests - total.measured) + " 次用量未知")}
    ${metric("预算预留", usd(total.held), "在途或未结算")}</div>
    <div class="routeHeading"><h2>每日请求</h2><span class="spacer"></span><small>${month} · UTC</small></div>
    <svg class="trend" role="img" aria-label="每日请求，本月峰值 ${peak} 次" viewBox="0 0 ${days.length * 22} 116">${strips}</svg>
    </div><div class="sectionTitle"><h2>预算</h2><small>已占用含预留</small></div><div class="sheet">${rows}</div>
    <p class="hint">${i(ShieldCheck)}余额不足或未设费率时，已启用预算的请求会在本机被拦截。实际用量可能超出预留。费用仅供参考，直连流量不计入。</p>
    <div class="sectionTitle"><h2>费用明细</h2></div><div class="filter costFilter">${Object.entries(dimensions).map(([k, name]) =>
      `<button data-act="dimension" data-id="${k}" aria-pressed="${k === dimension}">${name}</button>`).join("")}</div>
    <div class="sheet">${detail || blank(Activity, "本月还没有记录", s.demo ? "在 API 网关接入任一供应商，点击模拟请求。" : "接入网关后在工具中发送请求。",
      button("nav", "前往网关", ArrowRight, "", "gateway"))}</div>
    ${groups.some(g => !g.priced || g.priced < g.requests) ? `<p class="hint">${i(SlidersHorizontal)}前往 API 网关或供应商明细设置费率，仅对后续请求生效。旧版数据计入当月总数，缺少日期时不纳入日趋势。</p>` : ""}`;
}

function scopes(s: State, t: Tool) {
  const rows = s.scopes.filter(v => v.tool === t).map(v => {
    const p = s.providers.find(p => p.id === v.profile), live = s.gateway.scoped[v.id];
    const command = "argus-preview run " + t + (v.project ? "" : " --session " + v.name);
    return `<div class="sheet route scope">
      <div class="routeHeading"><h2>${h(v.name)}</h2><span class="chip">${v.project ? "项目" : "会话"}</span>
        <div class="spacer"></div>${s.demo ? button("gateway-demo", "模拟请求", Zap, "", v.id) : ""}
        ${button("scope-switch", "热切换", ArrowRight, "swap", v.id)}${button("scope-delete", "撤销", Trash2, "icon quiet", v.id)}</div>
      <div class="pair"><div><small>${h(v.project ?? names[t])}</small><b>${protocols[v.protocol]}</b>
        <code>${h(command)}</code></div>${i(ArrowRight)}<div><small>${p ? protocols[p.protocol] : ""}</small>
        <b>${h(p?.name)}</b><code>${h(p?.model)}</code></div></div>
      <div class="pulse">${i(Activity)}<b>${live?.active ?? 0}</b> 进行中 <span>本次服务 ${live?.requests ?? 0} 次</span>
        <span>${live?.last ? "HTTP " + live.status + " · " + date(live.last) : "等待首次请求"}</span></div></div>`;
  }).join("");
  return picker(s, t) + `<div class="sectionTitle"><h2>${names[t]} 独立路由</h2></div>` +
    (rows || `<div class="sheet">${blank(Terminal, "在两个终端使用不同模型", "为项目指定目录，或为每个终端新建命名会话。",
      button("scope-create", "新建独立路由", Plus))}</div>`) +
    `<p class="hint">${i(Terminal)}${s.demo ? "演示中可直接模拟请求，终端命令仅供参考。" :
    "在项目目录运行命令，优先匹配最近的父目录。指定会话会覆盖目录选择。源码运行时用 bun --no-env-file /绝对路径/agentlink/scripts/workbench-run.ts 替换 argus-preview run。"}每条路由有独立配置，同名终端共享切换。</p>`;
}

function gateway(s: State, t: Tool) {
  const { live, month, totals, port } = s.gateway;
  const link = s.links[t], current = s.providers.find(v => v.id === link?.id);
  const stats = live[t], drift = link && s.active[t] !== link.id;
  const direct = (v: State["providers"][number]) => link ? v.protocol === link.protocol : accepts[t].includes(v.protocol);
  const choices = [...s.providers].sort((a, b) => Number(direct(b)) - Number(direct(a)));
  const converting = link && current && link.protocol !== current.protocol;
  const integer = (n: number) => n.toLocaleString("zh-CN");
  const rows = choices.map(v => {
    const used = totals.find(u => u.profile === v.id), cap = s.rates[v.id]?.requests;
    const requests = used?.requests ?? 0, selected = link?.id === v.id;
    const money = used?.priced ? "$" + used.usd.toFixed(5) : "—";
    const coverage = used?.priced ? "已估算 " + used.priced + "/" + requests : used?.measured ? "未设费率" : "暂无用量";
    const tokens = used?.measured ? integer(used.input) + " 入 · " + integer(used.output) + " 出" : "用量未知";
    return `<div class="row meterRow ${selected ? "selected" : ""}">
      <div class="label"><strong>${h(v.name)}${direct(v) ? "" : '<span class="conversion">跨协议</span>'}</strong>
        <small title="${h(v.model)} · ${protocols[v.protocol]}">${h(v.model)} · ${protocols[v.protocol]}</small></div>
      <div><strong>${integer(requests)}${cap ? " / " + integer(cap) : ""} 次</strong>
        <small title="${h(tokens)}">${h(tokens)}${used?.errors ? " · " + used.errors + " 异常" : ""}</small>
        ${cap ? `<progress aria-label="本月请求数" value="${Math.min(requests, cap)}" max="${cap}"></progress>` : ""}</div>
      <div><strong>${money}</strong><small>${coverage}</small></div>
      <div class="end">${button("pricing", "费率与上限", SlidersHorizontal, "icon quiet", v.id)}
      ${selected ? `<span class="chip">${i(Check)}当前</span>` : drift ? "" :
        button(link ? "switch" : "gateway-bind", link ? "热切换" : "接入", ArrowRight, "swap", v.id)}</div>
    </div>`;
  }).join("");
  const last = stats.last ? "HTTP " + stats.status + " · " + integer(stats.ms!) + " ms" : "等待请求";
  const detail = drift ? "工具文件已改变，请先核对本机地址和令牌。网关仍按已保存的路由接收请求。" :
    link ? "首次接入请重新加载工具。" + (t === "dsh" ? "在 DSH 选择 argus 模型。" : "") +
      (converting ? "已转换文本和函数工具。图片、托管搜索及私有推理状态不跨协议传递。" :
        "切换上游从下次请求生效。在途回复不受影响。") :
      "在下方选择配置接入，重新加载一次工具。使用期间请保持 Argus 运行。";
  return picker(s, t) + `<div class="sheet route gateway">
    <div class="routeHeading"><h2>${names[t]}</h2><span class="chip ${link && !drift ? "" : "idle"}">${drift ? "待检查" : link ? "热切换" : "未接入"}</span>
    <div class="spacer"></div>${s.demo && link ? button("gateway-demo", "模拟请求", Zap) : ""}
    ${link && !drift ? button("gateway-unbind", current && !accepts[t].includes(current.protocol) ? "解除接入" : "恢复直连") : ""}</div>
    <div class="pair"><div><small>本机入口${link ? " · " + protocols[link.protocol] : ""}</small><b>${h(link?.model ?? "等待接入")}</b>
      <code>${h(link?.url ?? "127.0.0.1:" + port)}</code></div>${i(ArrowRight)}
      <div><small>上游${current ? " · " + protocols[current.protocol] : ""}</small>
      <b>${h(current?.name ?? "选择下方配置")}${converting ? '<span class="conversion">跨协议</span>' : ""}</b>
      <code>${current ? h(current.model) + " · " + h(current.host) : "—"}</code></div></div>
    <div class="pulse">${i(Activity)}<b>${stats.active}</b> 进行中 <span>本次服务 ${integer(stats.requests)} 次</span>
      <span>${last}${stats.last ? " · " + date(stats.last) : ""}</span></div><p>${detail}</p></div>
    <div class="sectionTitle"><h2>${link ? "切换上游" : "可接入配置"}</h2><small>${month} UTC · 各工具合计</small>
      <div class="spacer"></div>${button("add", "添加供应商", Plus)}</div>
    <div class="sheet">${rows || blank(Router, "暂无兼容配置", "先在供应商页读取本机配置，或手动添加。",
      button("nav", "前往供应商", ArrowRight, "", "providers"))}</div>
    <p class="hint">${i(SlidersHorizontal)}按配置设置费率和月请求上限。仅估算已返回用量且已设费率的请求，实际费用以供应商账单为准。</p>`;
}

function diagnostics(s: State) {
  const labels = { catalog: "模型目录", text: "短文本", stream: "流式首字", context: "多轮回忆", tool: "工具参数", result: "结果回传" };
  const status = { ready: "已列出", unlisted: "未列出", unsupported: "接口不支持", denied: "鉴权失败",
    limited: "请求受限", unavailable: "服务异常", timeout: "超时", network: "连接失败", passed: "通过",
    mismatch: "内容不符", invalid: "响应异常", not_streaming: "未收到流", budget: "本机限额", skipped: "跳过", truncated: "输出截断" };
  return `<div class="sectionTitle"><h2>兼容性检查</h2><small>${s.demo ? "模拟数据" : "按次确认 · 可能计费"}</small></div>` +
    s.providers.map(p => {
      const r = s.diagnostics.find(d => d.id === p.id);
      return `<div class="sheet diagnosis"><div class="row">${i(Gauge)}<div class="label"><strong>${h(p.name)} · ${h(p.model)}</strong>
        <small>${h(p.host)} · ${r ? date(r.at) : "尚未检查"}</small></div>
        ${button("diagnose", s.demo ? "模拟检查" : "检查兼容性", Activity, "swap", p.id)}</div>
        ${r ? `<div class="checks">${r.checks.map(c => `<div><small>${labels[c.test]}</small>
          <b class="${c.status === "passed" || c.status === "ready" ? "good" : c.status === "skipped" ? "" : "failed"}">${status[c.status]}</b>
          <small>${c.status === "skipped" ? "—" : (c.http && c.http !== 200 ? "HTTP " + c.http + " · " : "") + (c.first ?? c.ms) + " ms"}</small></div>`).join("")}</div>` : ""}</div>`;
    }).join("") +
    `<p class="hint">${i(ShieldCheck)}仅发送合成测试。首字记录首段可见文本到达时间，多轮回忆使用约 4 KB 样本，不能推断最大上下文长度。结果仅本次启动有效。</p>`;
}

function routing(s: State, t: Tool) {
  const policy = s.policies.find(w => w.tool === t);
  const primary = s.providers.find(p => p.id === s.active[t]);
  const compatible = s.providers.filter(p => s.links[t] || accepts[t].includes(p.protocol));
  const backup = compatible.find(p => p.id === policy?.backup);
  const watching = policy?.status === "watching";
  const labels = { ready: "已列出模型", unlisted: "未列出模型", denied: "鉴权失败", limited: "请求受限",
    network: "连接失败", timeout: "超时", unsupported: "列表不可用", unavailable: "服务异常" };
  const read = (id: string) => s.readings.find(v => v.id === id);
  const rows = compatible.map(p => {
    const r = read(p.id);
    return `<div class="row speed"><span class="avatar tone${p.name.charCodeAt(0) % 5}">${h(p.name[0].toUpperCase())}</span>
      <div class="label"><strong>${h(p.name)}</strong><small>${h(p.model)}</small></div>
      <div class="response ${r?.status === "ready" ? "good" : ""}">${r ? `<strong>${labels[r.status]}</strong><small>${date(r.at)}${r.http ? " · HTTP " + r.http : ""}</small>` : "<small>尚未检测</small>"}</div>
      <div class="timing">${r ? `<strong>${r.ms} <small>ms</small></strong>` : "—"}</div>
      ${button("measure", "测速", Activity, "swap", p.id)}</div>`;
  }).join("");
  const status = policy ? { watching: "监测中", paused: "已暂停", switched: "已切换" }[policy.status] : "未启用";
  return picker(s, t) + `<div class="sheet route">
    <div class="routeHeading"><h2>自动故障切换</h2><span class="chip ${watching ? "" : "idle"}">${status}</span>
    <div class="spacer"></div>${watching && s.demo ? button("outage", "模拟故障") : ""}
    ${watching ? button("stop-watch", "停止监测") : primary ? button("watch", "设置备用", ShieldCheck) : button("nav", "配置供应商", Plus, "", "providers")}</div>
    <div class="pair"><div><small>当前配置</small><b>${h(primary?.name || "未关联")}</b><code>${h(primary?.model ?? "—")}</code></div>
      ${i(ArrowRight)}<div><small>备用配置</small><b>${watching ? h(backup?.name) : "未指定"}</b><code>${watching ? h(backup?.model) : "—"}</code></div></div>
    <p>${policy ? h(policy.detail) : "每分钟检查一次。主用连续失败 3 次且备用模型可用时，自动备份并切换一次。"}${watching ? `<span>探测连续失败 ${policy!.failures} 次${s.links[t] ? " · 请求连续失败 " + policy!.requestFailures + " 次" : ""}</span>` : ""}</p>
    </div><div class="sectionTitle"><h2>模型列表响应时间</h2></div>
    <div class="sheet">${rows || blank(Gauge, "尚无可测速的供应商", "请先导入兼容配置。", button("nav", "前往供应商", ArrowRight, "", "providers"))}</div>
    <p class="hint">${i(ShieldCheck)}读取模型目录，不发送聊天内容。这里的耗时不能代表首字延迟或生成速度。</p>` + diagnostics(s);
}

function resources(page: "mcp" | "skill" | "prompt", s: State) {
  const list = s.resources.filter(v => v.kind === page);
  const detail = { mcp: "管理本机命令或 HTTP 服务。仅向你选中的工具写入连接设置。", skill: "将同一份 SKILL.md 分发到工具各自的技能目录。", prompt: "仅维护全局指令文件中由 Argus 标识的段落。" };
  return `<p class="lead">${detail[page]}</p><div class="sheet">${list.map(v =>
    `<div class="row"><span class="avatar">${i(pages[page][1])}</span><div class="label"><strong>${h(v.name)}</strong>
      <small>${v.targets.map(t => names[t]).join(" · ") || "仅保存在本机"}</small></div>
      <div class="end">${button("edit", "编辑", Pencil, "quiet", v.name)}${button("remove", "移除", Trash2, "icon quiet danger", v.name)}</div></div>`
  ).join("") || blank(pages[page][1], "创建第一项共享资源", "可先保存内容，再选择要启用的工具。", button("new", "新建", Plus))}</div>`;
}

function history(s: State) {
  return `<p class="lead">按操作顺序逐次回滚。保留最近 15 次变更，检测到外部修改时会停止恢复。</p>
    <div class="sheet">${s.history.map((row, idx) => `<div class="row"><span class="avatar">${i(FolderSync)}</span>
      <div class="label"><strong>${h(row.label)}</strong><small>${date(row.when)} · ${row.count} 个文件</small></div>
      ${idx === 0 ? button("restore", "回滚", RotateCcw, "", row.id) : i(LockKeyhole)}</div>`).join("") ||
      blank(History, "暂无备份", "首次切换或同步资源时将自动备份。")}</div>`;
}

export function devices(data: Machine[]) {
  return data.map(d => `<div class="row device"><span class="avatar">${i(Monitor)}</span>
    <div class="label"><strong>${h(d.name)}</strong><small>${d.reason || "已就绪"} · ${d.load} 个活跃会话</small></div>
    <div class="quota"><strong>${d.remaining === null ? "额度未知" : d.remaining + "% 可用"}</strong>
    <small>${d.source === "budget" ? "API 预算" : d.source === "api-key" ? "API Key" : "Codex"}${d.capturedAt ? " · " + date(d.capturedAt) : ""}</small></div>
    ${d.remaining !== null ? `<progress value="${d.remaining}" max="100"></progress>` : i(CircleAlert)}</div>`).join("");
}
function fleet(s: State) {
  return s.fleet ? `<p class="lead">每 30 秒更新。按可用额度、活跃会话数选择同名项目所在的执行端。</p>
    <div class="sheet" id="machines">${blank(Activity, "读取设备状态", "正在连接已配置的执行端…")}</div>
    <div class="sectionTitle"><h2>任务交接</h2></div><div class="sheet"><div class="row">${i(FolderSync)}
    <div class="label"><strong>迁移工作区</strong><small>将未提交的变更发送到另一台设备的隔离工作区</small></div>${button("handoff", "选择文件", ArrowUpRight)}</div>
    <div id="job"></div></div>` :
    `<div class="sheet">${blank(Server, s.fleetError ? "设备配置无法读取" : "还没有执行设备",
      "在启动前设置 ARGUS_COLLAB_DEVICES，或使用现有 Argus 网关的设备清单。")}</div>`;
}

export function layout(page: Page, s: State, t: Tool, all: boolean, dimension: Dimension = "bucket") {
  const section = pages[page][0];
  const actions = page === "providers" ? `<div class="actions">${button("migrate", "从 CC Switch 导入", ArrowDownToLine)}${button("add", "添加供应商", Plus, "primary")}</div>` :
    page === "routing" ? button("measure-all", "批量测速", Activity, "primary") :
    page === "gateway" ? button("nav", "设置自动切换", Gauge, "", "routing") :
    page === "scopes" ? button("scope-create", "新建独立路由", Plus, "primary") :
    page === "usage" ? button("budget", "全局预算", SlidersHorizontal, "primary", "all") :
    page === "history" ? "" : page === "fleet" ? s.fleet ? button("dispatch", "派发任务", ArrowUpRight, "primary") : "" :
    button("new", "新建" + section, Plus, "primary");
  return navigation(page, s) + `<main><div class="top">${i(HardDrive)}本机工作台${i(ChevronRight)}<b>${section}</b>
    <div class="spacer"></div>${s.demo ? '<span class="demo">演示模式 · 请勿输入真实密钥</span>' : ""}
    ${button("refresh", "刷新", RefreshCw, "icon quiet")}</div>
    <div class="content"><div class="title"><h1>${section}</h1>${actions}</div>
    ${page === "providers" ? providers(s, t, all) : page === "history" ? history(s) : page === "usage" ? usage(s, dimension) :
      page === "gateway" ? gateway(s, t) : page === "scopes" ? scopes(s, t) : page === "routing" ? routing(s, t) : page === "fleet" ? fleet(s) : resources(page, s)}</div></main>`;
}
