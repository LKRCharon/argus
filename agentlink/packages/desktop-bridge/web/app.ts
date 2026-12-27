import { marked } from "marked";
import DOMPurify from "dompurify";
import { chooseDevice, type BrowserDevice } from "./device-client";
import { openDeviceView } from "./device-view";
import { FleetPanel } from "./fleet-panel";
import { Activity, ArrowUp, ChevronDown, ChevronRight, createElement, FolderOpen, LogOut, Menu, Monitor, RefreshCw, Search, Square, SquarePen, X } from "lucide";

type Row = Record<string, any>;
const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const icons = { activity: Activity, send: ArrowUp, chevron: ChevronDown, folder: FolderOpen, logout: LogOut, menu: Menu, monitor: Monitor, refresh: RefreshCw, search: Search, stop: Square, compose: SquarePen, close: X } as const;
for (const node of document.querySelectorAll<HTMLElement>("[data-icon]")) {
  const icon = icons[node.dataset.icon as keyof typeof icons];
  if (icon) { const graphic = createElement(icon); graphic.setAttribute("aria-hidden", "true"); node.replaceChildren(graphic); }
}
const input = element<HTMLTextAreaElement>("input");
const form = element<HTMLFormElement>("composer");
let token = "", selected = "", socket: WebSocket | null = null, busy = false, canSend = false, running = false;
let pairedDevice: BrowserDevice | undefined;
const pairedMode = new URL(location.href).searchParams.get("transport") === "paired";
const canControl = () => !pairedMode || !!pairedDevice?.capabilities.includes("desktop.control");
const canApprove = () => !pairedMode || !!pairedDevice?.capabilities.includes("desktop.approve");
let threadCursor: string | null = null, historyCursor: string | null = null, generation = 0;
let threads: Row[] = [], turns = new Map<string, Row>(), activeTurn = "", reconnectTimer: number | undefined;
let liveView: Row | null = null, liveRevision = -1;
let projects: Row[] = [], draftProject = "", desktopReady = false, listGeneration = 0;
const projectSelect = element<HTMLSelectElement>("project");
const nodes = new Map<string, { element: HTMLElement; signature: string }>();
const pendingApprovals = new Set<string>();
let storageKey = "argus-desktop-web:" + (location.pathname === "/" ? "" : location.pathname + ":");
const appBase = new URL("./", location.href);
let deviceName = "目标设备", gateway: Row | null = null;
let requestsSignature = "", renderFrame: number | undefined;
const compactLayout = matchMedia("(max-width: 800px), (max-width: 920px) and (max-height: 480px)");
const currentSlot = () => selected || (draftProject ? "draft:" + draftProject : "");
function resizeInput() { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 180)}px`; }
function stored(key: string): Row | null { try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return null; } }
function saveDraft() { const slot = currentSlot(); if (slot) localStorage.setItem(storageKey + "draft:" + slot, input.value); }
function setSidebar(open: boolean) {
  const visible = compactLayout.matches && open;
  element("sidebar").classList.toggle("collapsed", compactLayout.matches && !visible);
  element("sidebar-scrim").hidden = !visible;
  element("menu").setAttribute("aria-expanded", String(visible));
}

function notice(text = "") { element("notice").textContent = text; element("notice").hidden = !text; }
async function api(path: string, body?: Row, retry = true): Promise<Row> {
  if (pairedDevice) return pairedDevice.api(path, body);
  const response = await fetch(new URL(path.replace(/^\//, ""), appBase), body ? { method: "POST", headers: { "Content-Type": "application/json", "X-Argus-Token": token }, body: JSON.stringify(body) } : { cache: "no-store" });
  if (response.status === 403 && body && retry) { token = (await api("/api/session")).token; return api(path, body, false); }
  const result = await response.json();
  if (response.status === 401 && (gateway || result.login === "/login")) { location.assign("/login"); throw new Error("请重新登录"); }
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
  return result;
}
function connection(ready: boolean, text?: string) {
  desktopReady = ready;
  element("connection").textContent = text ?? (ready ? "已连接 " + deviceName : "正在重新连接");
  element("dot").classList.toggle("ready", ready);
  if (selected || draftProject) { canSend = ready && canControl(); controls(); }
}
function controls() {
  input.disabled = !canSend;
  resizeInput();
  const send = element<HTMLButtonElement>("send");
  send.disabled = busy || !canSend || !input.value.trim();
  send.title = running ? "追加指令" : "发送";
  send.setAttribute("aria-label", send.title);
  element("stop").hidden = !canControl() || !running || !activeTurn;
}
function pathLabel(path: string) { return path?.split(/[\\/]/).filter(Boolean).slice(-2).join(" / ") ?? ""; }
function threadGroup(updatedAt: unknown): string {
  const value = typeof updatedAt === "number" && updatedAt < 1e12 ? updatedAt * 1000 : updatedAt;
  const date = new Date(value as string | number);
  if (Number.isNaN(date.getTime())) return "最近";
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const age = today.getTime() - date.getTime();
  if (age <= 0) return "今天";
  if (age < 86400000) return "昨天";
  if (age < 7 * 86400000) return "最近 7 天";
  return "更早";
}
function renderThreads() {
  const query = element<HTMLInputElement>("search").value.toLowerCase();
  const list = element("threads"); list.replaceChildren();
  const matching = threads.filter(thread => `${thread.title} ${thread.cwd}`.toLowerCase().includes(query));
  let previousGroup = "";
  for (const thread of matching) {
    const group = threadGroup(thread.updatedAt);
    if (group !== previousGroup) {
      const heading = document.createElement("div"); heading.className = "thread-group-label"; heading.textContent = group;
      list.append(heading); previousGroup = group;
    }
    const button = document.createElement("button"); button.className = "thread"; button.classList.toggle("selected", thread.id === selected);
    button.type = "button"; button.title = [thread.title, thread.cwd].filter(Boolean).join("\n");
    const title = document.createElement("span"); title.textContent = thread.title;
    button.append(title);
    button.onclick = () => { void select(thread.id); setSidebar(false); };
    list.append(button);
  }
  if (!matching.length) { const empty = document.createElement("div"); empty.className = "list-empty"; empty.textContent = query ? "没有匹配的会话" : "暂无会话"; list.append(empty); }
  element("more-threads").hidden = !threadCursor;
}
async function loadThreads(more = false) {
  const requestGeneration = ++listGeneration;
  const params = new URLSearchParams();
  if (more && threadCursor) params.set("cursor", threadCursor);
  if (projectSelect.value) params.set("projectId", projectSelect.value);
  const result = await api(`/api/threads?${params}`);
  if (requestGeneration !== listGeneration) return;
  const byId = new Map((more ? threads : []).map(thread => [thread.id, thread]));
  for (const thread of result.threads) byId.set(thread.id, thread);
  threads = [...byId.values()]; threadCursor = result.nextCursor; renderThreads();
  const current = threads.find(thread => thread.id === selected);
  if (current) { element("title").textContent = current.title; element("workspace").textContent = pathLabel(current.cwd); element("workspace").title = current.cwd ?? ""; }
}
async function loadProjects() {
  const result = await api("/api/projects"); projects = result.projects;
  const previous = projectSelect.value || localStorage.getItem(storageKey + "project") || "";
  projectSelect.replaceChildren(new Option("全部项目", ""), ...projects.map(project => new Option(project.name, project.id)));
  if (projects.some(project => project.id === previous)) projectSelect.value = previous;
}
let subscribedPairedThread = "";
function newChat(projectId = projectSelect.value) {
  if (!canControl()) return;
  const project = projects.find(project => project.id === projectId);
  if (!project) { notice("请先选择一个项目，再新建对话。"); projectSelect.focus(); return; }
  saveDraft(); generation++;
  if (pairedDevice && subscribedPairedThread) {
    const prev = subscribedPairedThread; subscribedPairedThread = "";
    pairedDevice.onEvent = undefined;
    void pairedDevice.unsubscribe(prev);
  }
  selected = ""; draftProject = projectId;
  if (socket) { socket.onclose = null; socket.close(); socket = null; }
  clearTimeout(reconnectTimer);
  running = false; activeTurn = ""; turns = new Map(); liveView = null; nodes.clear(); historyCursor = null; requestsSignature = "";
  element("messages").replaceChildren(); element("requests").hidden = true; element("older").hidden = true;
  element("title").textContent = "新对话"; element("workspace").textContent = project.name;
  element("workspace").title = project.roots.join(" · ");
  element("runtime").textContent = "草稿"; element("runtime").classList.remove("active"); element("empty").hidden = false;
  element("model").textContent = "项目默认模型";
  element("permissions").textContent = pairedMode ? "沿用原 App 权限" : "完全访问";
  element("permissions").title = pairedMode ? "不自动修改原 App 权限" : "发送默认：完全访问；审批由原 App 处理";
  element("empty-title").textContent = "在 " + project.name + " 开始工作";
  element("empty-text").textContent = "执行设备：" + deviceName;
  input.value = localStorage.getItem(storageKey + "draft:" + currentSlot()) ?? "";
  localStorage.setItem(storageKey + "selected", currentSlot()); canSend = desktopReady; renderThreads(); controls(); notice(); input.focus();
}
function renderMessage(message: Row): HTMLElement {
  if (message.type === "activity" || message.type === "reasoning") {
    const details = document.createElement("details"); details.className = "activity";
    const summary = document.createElement("summary");
    const icon = createElement(ChevronRight); icon.setAttribute("aria-hidden", "true");
    const label = document.createElement("span"); label.textContent = message.title ?? "思考过程";
    summary.append(icon, label);
    const text = document.createElement("pre"); text.textContent = [message.text, message.detail].filter(Boolean).join("\n"); details.append(summary, text); return details;
  }
  const div = document.createElement("div"); div.className = `message ${message.type}`;
  if (message.type === "user") div.textContent = message.text;
  else {
    div.innerHTML = DOMPurify.sanitize(marked.parse(message.text ?? "", { async: false }) as string, { FORBID_TAGS: ["img", "style", "form", "input", "button", "iframe"], FORBID_ATTR: ["style"] });
    for (const link of div.querySelectorAll("a")) { link.target = "_blank"; link.rel = "noopener noreferrer"; }
  }
  return div;
}
function renderTurns() {
  const scroll = element("conversation"), atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 110;
  const list = element("messages");
  for (const turn of turns.values()) {
    if (!turn.id) continue;
    const signature = JSON.stringify(turn); const old = nodes.get(turn.id);
    if (old?.signature === signature) continue;
    const section = old?.element ?? document.createElement("article"); section.className = "turn";
    section.replaceChildren(...turn.messages.map(renderMessage));
    const status = document.createElement("div"); status.className = "turn-status";
    status.textContent = turn.error || ({ inProgress: "正在执行…", interrupted: "已停止", failed: "执行失败" } as Row)[turn.status] || "";
    if (status.textContent) section.append(status);
    nodes.set(turn.id, { element: section, signature });
    if (!old) list.append(section);
  }
  // Reorder existing nodes when an older history page is prepended.
  const order = [...turns.keys()]; let cursor = list.firstElementChild;
  for (const id of order) {
    const node = nodes.get(id)?.element;
    if (!node) continue;
    if (node !== cursor) list.insertBefore(node, cursor);
    cursor = node.nextElementSibling;
  }
  element("empty").hidden = turns.size > 0;
  if (atBottom) scroll.scrollTop = scroll.scrollHeight;
}
function mergeTurns(incoming: Row[], prepend = false) {
  const byClient = new Map<string, string>();
  for (const turn of incoming) for (const message of turn.messages ?? []) if (message.clientId) byClient.set(message.clientId, turn.id);
  for (const [id, turn] of turns) {
    if (turn.messages?.some((message: Row) => message.clientId && byClient.has(message.clientId) && byClient.get(message.clientId) !== id)) {
      turns.delete(id); nodes.get(id)?.element.remove(); nodes.delete(id);
    }
  }
  if (prepend) turns = new Map([...incoming.map(turn => [turn.id, turn] as [string, Row]), ...turns]);
  else for (const turn of incoming) turns.set(turn.id, turn);
  renderTurns();
}
function renderRequests(requests: Row[]) {
  const signature = JSON.stringify([selected, requests, [...pendingApprovals]]);
  if (requestsSignature === signature) return;
  requestsSignature = signature;
  const root = element("requests"); root.replaceChildren(); root.hidden = requests.length === 0;
  const threadId = selected;
  const activeKeys = new Set(requests.map(request => JSON.stringify([threadId, request.method, request.id])));
  for (const key of pendingApprovals) if (JSON.parse(key)[0] === threadId && !activeKeys.has(key)) pendingApprovals.delete(key);
  for (const request of requests) {
    const section = document.createElement("div"); section.className = "request";
    const title = document.createElement("strong"); title.textContent = deviceName + (request.kind === "command" ? " 请求运行命令" : request.kind === "file" ? " 请求修改文件" : " 上的任务需要处理");
    section.append(title);
    if (request.reason) { const reason = document.createElement("p"); reason.textContent = String(request.reason); section.append(reason); }
    if (request.command) { const command = document.createElement("pre"); command.className = "request-command"; command.textContent = typeof request.command === "string" ? request.command : JSON.stringify(request.command, null, 2); section.append(command); }
    if (request.cwd) { const cwd = document.createElement("p"); cwd.className = "request-cwd"; cwd.textContent = "工作目录：" + request.cwd; section.append(cwd); }
    const details = document.createElement("details"), summary = document.createElement("summary"), data = document.createElement("pre");
    summary.textContent = "完整请求详情"; data.textContent = JSON.stringify(request.details ?? {}, null, 2); details.append(summary, data); section.append(details);
    const key = JSON.stringify([threadId, request.method, request.id]);
    if (canApprove() && request.actions?.length) {
      for (const action of request.actions) {
        const button = document.createElement("button"); button.textContent = action.label; button.disabled = pendingApprovals.has(key);
        button.onclick = () => {
          pendingApprovals.add(key);
          for (const control of section.querySelectorAll("button")) control.disabled = true;
          void api("/api/approval", { threadId, requestId: request.id, method: request.method, decision: action.value })
            .then(() => { if (selected === threadId && liveView) renderRequests(liveView.requests ?? []); })
            .catch(error => { pendingApprovals.delete(key); notice(error.message); if (selected === threadId && liveView) renderRequests(liveView.requests ?? []); });
        };
        section.append(button);
      }
    } else {
      const text = document.createElement("p"); text.textContent = "请在目标设备的原 App 窗口处理此请求。"; section.append(text);
    }
    root.append(section);
  }
}
function renderLiveView() {
  if (!liveView) return;
  const view = liveView;
  connection(true);
  element("model").textContent = [view.model, view.effort].filter(Boolean).join(" · ");
  running = view.status === "active" || view.turns.some((turn: Row) => turn.status === "inProgress");
  const permissions = running ? view.currentPermissions : view.nextPermissions;
  const current = permissions?.fullAccess ? "完全访问" : permissions?.profile === ":workspace" || permissions?.sandbox === "workspaceWrite" ? "工作区权限" : permissions?.profile === ":read-only" || permissions?.sandbox === "readOnly" ? "只读" : "等待同步";
  const differs = running && current !== "完全访问";
  element("permissions").textContent = pairedMode ? current : differs ? `当前 ${current} · 发送 完全访问` : "完全访问";
  document.querySelector(".composer-settings")?.classList.toggle("permissions-expanded", differs);
  element("permissions").title = `${running ? "当前回合" : "当前设置"}：${current}；${pairedMode ? "沿用原 App 权限" : "发送默认：完全访问"}`;
  activeTurn = view.turns.filter((turn: Row) => turn.status === "inProgress").at(-1)?.id ?? "";
  element("runtime").textContent = running ? deviceName + " 正在执行" : "已同步";
  element("runtime").classList.toggle("active", running);
  mergeTurns(view.turns); renderRequests(view.requests ?? []); controls();
}
function scheduleRender() {
  if (renderFrame !== undefined) return;
  renderFrame = requestAnimationFrame(() => { renderFrame = undefined; renderLiveView(); });
}
function applyViewPatch(patch: Row) {
  if (!liveView || !Array.isArray(patch.path) || patch.path.some((key: unknown) => ["__proto__", "prototype", "constructor"].includes(String(key)))) throw new Error("Invalid view patch");
  if (!patch.path.length) { liveView = patch.value; return; }
  let target: any = liveView;
  for (const key of patch.path.slice(0, -1)) target = target[key];
  const key = patch.path.at(-1);
  if (patch.op === "append") target[key] += patch.value;
  else if (patch.op === "remove") { if (Array.isArray(target)) target.splice(Number(key), 1); else delete target[key]; }
  else target[key] = patch.value;
}
function handleStreamMessage(message: Row, onRevisionMismatch: () => void) {
  if (message.type === "connection") connection(message.connected);
  if (message.type === "error") notice(message.error);
  if (message.type === "alert" || message.type === "alert-resolved") fleetPanel.onAlertEvent();
  if (message.type === "snapshot" && message.threadId === selected) {
    liveView = message.view; liveRevision = message.revision; scheduleRender();
  }
  if (message.type === "patches" && message.threadId === selected) {
    try {
      if (!liveView || liveRevision !== message.baseRevision) throw new Error("Stream revision changed");
      for (const patch of message.patches) applyViewPatch(patch);
      liveRevision = message.revision; scheduleRender();
    } catch { onRevisionMismatch(); }
  }
  if (message.type === "resync") void loadHistory(false).catch(error => notice(error.message));
}
function connectStream(id: string, currentGeneration: number) {
  if (socket) { socket.onclose = null; socket.close(); }
  clearTimeout(reconnectTimer);
  if (pairedDevice) {
    socket = null;
    if (subscribedPairedThread && subscribedPairedThread !== id) {
      void pairedDevice.unsubscribe(subscribedPairedThread);
    }
    subscribedPairedThread = id;
    let resyncInFlight = false;
    const resyncSnapshot = () => {
      if (resyncInFlight || generation !== currentGeneration) return;
      resyncInFlight = true;
      void pairedDevice!.call("desktop.snapshot", { threadId: id })
        .then(message => {
          if (generation !== currentGeneration) return;
          if (message?.type === "snapshot") { liveView = message.view; liveRevision = message.revision; scheduleRender(); }
          connection(true);
        })
        .catch(error => { if (generation === currentGeneration) { connection(false); notice((error as Error).message); } })
        .finally(() => { resyncInFlight = false; });
    };
    pairedDevice.onEvent = event => {
      if (generation !== currentGeneration) return;
      handleStreamMessage(event, resyncSnapshot);
    };
    const fallbackPoll = async () => {
      if (generation !== currentGeneration) return;
      try {
        const message = await pairedDevice!.call("desktop.snapshot", { threadId: id });
        if (generation !== currentGeneration) return;
        if (message?.type === "snapshot") { liveView = message.view; liveRevision = message.revision; scheduleRender(); }
        connection(true);
      } catch (error) { connection(false); notice((error as Error).message); }
      if (generation === currentGeneration) reconnectTimer = window.setTimeout(fallbackPoll, 1000);
    };
    void pairedDevice.subscribe(id)
      .then(result => {
        if (generation !== currentGeneration) return;
        if (result?.snapshot?.type === "snapshot") {
          liveView = result.snapshot.view; liveRevision = result.snapshot.revision; scheduleRender();
        }
        connection(true);
      })
      .catch(error => {
        if (generation !== currentGeneration) return;
        const msg = (error as Error).message ?? "";
        // Graceful fallback only if connecting to a legacy paired host without desktop.subscribe
        if (/Invalid enum|Unsupported|unknown/i.test(msg)) {
          void fallbackPoll();
        } else {
          connection(false); notice(msg);
          reconnectTimer = window.setTimeout(() => { if (generation === currentGeneration) connectStream(id, currentGeneration); }, 2500);
        }
      });
    return;
  }
  const eventsUrl = new URL("api/events", appBase); eventsUrl.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(eventsUrl); socket = ws;
  ws.onopen = () => ws.send(JSON.stringify({ type: "subscribe", threadId: id, token }));
  ws.onmessage = event => {
    if (generation !== currentGeneration) return;
    handleStreamMessage(JSON.parse(event.data), () => ws.close());
  };
  ws.onclose = () => {
    if (generation !== currentGeneration) return;
    connection(false);
    reconnectTimer = window.setTimeout(async () => {
      try { token = (await api("/api/session")).token; connectStream(id, currentGeneration); await loadHistory(false); }
      catch { if (generation === currentGeneration) connectStream(id, currentGeneration); }
    }, 2500);
  };
}
async function loadHistory(older: boolean) {
  const id = selected, currentGeneration = generation;
  const result = await api(`/api/history?threadId=${encodeURIComponent(id)}${older && historyCursor ? `&cursor=${encodeURIComponent(historyCursor)}` : ""}`);
  if (selected !== id || generation !== currentGeneration) return;
  const scroll = element("conversation"), oldHeight = scroll.scrollHeight, oldTop = scroll.scrollTop;
  if (older || !historyCursor) historyCursor = result.nextCursor;
  mergeTurns(result.turns, older); element("older").hidden = !historyCursor;
  if (older) scroll.scrollTop = oldTop + scroll.scrollHeight - oldHeight;
  else scroll.scrollTop = scroll.scrollHeight;
}
async function select(id: string) {
  saveDraft();
  const currentGeneration = ++generation; selected = id; draftProject = ""; canSend = false; running = false; activeTurn = ""; historyCursor = null; turns = new Map(); liveView = null; liveRevision = -1; nodes.clear(); requestsSignature = "";
  element("messages").replaceChildren(); element("requests").hidden = true; element("empty").hidden = false; input.value = localStorage.getItem(storageKey + "draft:" + id) ?? "";
  element("runtime").textContent = "连接中"; element("runtime").classList.remove("active");
  localStorage.setItem(storageKey + "selected", id);
  const thread = threads.find(thread => thread.id === id); element("title").textContent = thread?.title ?? "设备会话"; element("workspace").textContent = pathLabel(thread?.cwd ?? ""); element("workspace").title = thread?.cwd ?? "";
  renderThreads(); controls(); notice("正在加载并连接 " + deviceName + " 上的会话…");
  element("empty-title").textContent = "继续 " + deviceName + " 上的工作"; element("empty-text").textContent = "正在读取会话…";
  try {
    // Viewers may follow a conversation without bringing it to the front on the host.
    if (canControl()) await api("/api/select", { threadId: id });
    if (generation !== currentGeneration) return;
    canSend = canControl(); notice(); connectStream(id, currentGeneration); controls();
    await loadHistory(false).catch(error => { if (generation === currentGeneration) notice("历史暂未就绪：" + error.message); });
    if (!canControl() || generation !== currentGeneration) return;
    const settings = (await api(`/api/settings?threadId=${id}`)).settings;
    if (generation === currentGeneration && settings) element("model").textContent = [settings.model, settings.reasoningEffort].filter(Boolean).join(" · ");
  } catch (error) { if (generation === currentGeneration) notice((error as Error).message); }
}

form.onsubmit = async event => {
  event.preventDefault(); if (busy || !canSend || !input.value.trim()) return;
  let id = selected;
  const slot = currentSlot(), projectId = draftProject, text = input.value;
  const prior = stored(storageKey + "pending:" + slot);
  const mode = prior?.text === text ? prior.mode : running ? "steer" : "send";
  const messageId = prior?.text === text ? prior.id : crypto.randomUUID();
  const creationId = projectId ? prior?.creationId ?? crypto.randomUUID() : undefined;
  localStorage.setItem(storageKey + "pending:" + slot, JSON.stringify({ id: messageId, text, mode, creationId })); saveDraft();
  busy = true; controls(); notice("正在提交到 " + deviceName + "…");
  try {
    if (projectId) {
      const { creation } = await api("/api/new", { projectId, clientCreationId: creationId, title: text });
      if (!creation.threadId) throw new Error(`新建状态：${creation.state}。${creation.note ?? ""} 创建编号 ${creationId} 已保存；不会自动重复创建。`);
      id = creation.threadId;
      localStorage.setItem(storageKey + "draft:" + id, text);
      localStorage.setItem(storageKey + "pending:" + id, JSON.stringify({ id: messageId, text, mode }));
      await loadThreads();
      if (!threads.some(thread => thread.id === id)) {
        const project = projects.find(project => project.id === projectId);
        threads.unshift({id, title: text.split("\n")[0].slice(0,60), cwd: project?.roots[0] ?? "", projectId});
      }
      await select(id);
      if (!canSend || selected !== id) throw new Error("对话已创建，原 App 尚未就绪；请刷新后继续。草稿和编号已保留。");
    }
    const { delivery } = await api("/api/input", { threadId: id, text, mode, clientMessageId: messageId });
    if (["started", "completed"].includes(delivery.state)) {
      if (selected === id && input.value === text) input.value = "";
      for (const key of new Set([slot, id])) {
        if (localStorage.getItem(storageKey + "draft:" + key) === text) localStorage.removeItem(storageKey + "draft:" + key);
        if (stored(storageKey + "pending:" + key)?.id === messageId) localStorage.removeItem(storageKey + "pending:" + key);
      }
      notice(); void loadThreads().catch(() => {});
    } else notice(`投递状态：${delivery.state}。${delivery.note ?? ""} 消息编号 ${messageId} 已保存，再次提交同一消息不会重复执行。`);
  } catch (error) { notice(`连接中断，暂不能确定执行结果。消息编号 ${messageId} 已保存；请先检查回复。${(error as Error).message}`); }
  finally { busy = false; controls(); }
};
input.oninput = () => { saveDraft(); controls(); };
input.onkeydown = event => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !matchMedia("(pointer: coarse)").matches) { event.preventDefault(); form.requestSubmit(); } };
element("stop").onclick = () => { void api("/api/interrupt", { threadId: selected, turnId: activeTurn }).catch(error => notice(error.message)); };
element<HTMLInputElement>("search").oninput = renderThreads;
element("refresh").onclick = () => { void loadProjects().then(() => loadThreads()).catch(error => notice(error.message)); };
projectSelect.onchange = () => { localStorage.setItem(storageKey + "project", projectSelect.value); void loadThreads().catch(error => notice(error.message)); };
element("new-chat").onclick = () => {
  if (!projectSelect.value && projects.length === 1) projectSelect.value = projects[0].id;
  if (projectSelect.value) { newChat(); setSidebar(false); }
  else { notice("先选择要使用的项目"); projectSelect.focus(); }
};
element("more-threads").onclick = () => { void loadThreads(true).catch(error => notice(error.message)); };
element("older").onclick = () => { void loadHistory(true).catch(error => notice(error.message)); };
element("menu").onclick = () => setSidebar(element("sidebar").classList.contains("collapsed"));
element("close-sidebar").onclick = () => { setSidebar(false); element("menu").focus(); };
element("sidebar-scrim").onclick = () => setSidebar(false);
document.addEventListener("keydown", event => { if (event.key === "Escape" && compactLayout.matches) setSidebar(false); });
compactLayout.addEventListener("change", () => setSidebar(false));
setSidebar(false);
setInterval(() => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ping" })); }, 20000);
const fleetPanel = new FleetPanel({
  canApprove,
  api: (path, body) => api(path, body),
  getGateway: () => gateway,
  getDeviceName: () => deviceName,
  onNotice: text => notice(text),
  onNavigateDevice: url => { saveDraft(); location.assign(url); },
});
setInterval(() => {
  if (pairedMode && !pairedDevice?.capabilities.includes("desktop.read")) return;
  if (!selected) void api("/api/status").then(status => connection(status.desktopConnected)).catch(() => connection(false));
  void fleetPanel.syncBadge();
}, 5000);
async function start() {
  try {
    const session = await api("/api/session"); token = session.token; gateway = session.gateway ?? null;
    deviceName = session.platform === "win32" ? "Windows" : "Mac";
    if (gateway) {
      const switcher = element("device-switcher"); switcher.replaceChildren();
      for (const device of gateway.devices) {
        const button = document.createElement("button"); button.type = "button"; button.className = "device-option";
        button.classList.toggle("selected", device.id === gateway.deviceId);
        button.setAttribute("aria-pressed", String(device.id === gateway.deviceId)); button.title = device.name;
        const icon = createElement(Monitor); icon.setAttribute("aria-hidden", "true");
        const label = document.createElement("span"); label.textContent = device.name;
        button.append(icon, label);
        button.onclick = () => { if (device.id !== gateway!.deviceId) { saveDraft(); location.assign(device.url); } };
        switcher.append(button);
      }
      deviceName = gateway.devices.find((device: Row) => device.id === gateway!.deviceId)?.name ?? deviceName;
      element("device-controls").hidden = false;
      element("logout").hidden = false;
      element("logout").onclick = () => { saveDraft(); void fetch(gateway!.logoutUrl, { method: "POST", headers: { "X-Argus-Session-Csrf": gateway!.csrf } }).then(response => { if (response.ok) location.assign("/login"); else notice("退出失败，请重试"); }).catch(() => notice("退出失败，请重试")); };
    }
    element("window-link").hidden = pairedDevice ? !pairedDevice.capabilities.includes("view.read") : Boolean(gateway) || session.platform !== "darwin";
    if (pairedDevice) {
      deviceName = pairedDevice.name;
      if (!canControl()) {
        element("new-chat").hidden = true;
        form.hidden = true;
        const label = canApprove() ? "可查看会话并处理审批" : "只读模式";
        element("read-only").textContent = label;
        element("read-only").hidden = !pairedDevice.capabilities.includes("desktop.read");
        element("empty-text").textContent = "选择会话以查看历史和实时更新。";
      }
      const canView = pairedDevice.capabilities.includes("view.read"), canControlView = pairedDevice.capabilities.includes("view.control");
      element("window-link").textContent = canControlView ? "观看与控制窗口" : "只读观看当前窗口";
      element("permissions").textContent = pairedDevice.capabilities.includes("desktop.control") ? "会话控制：沿用原 App 权限" : canView ? (canControlView ? "窗口观看与控制" : "窗口只读观看") : "未授予窗口观看权限";
      element("window-link").onclick = event => { event.preventDefault(); void openDeviceView(pairedDevice!).catch(error => notice(error.message)); };
      if (!pairedDevice.capabilities.includes("desktop.read")) {
        for (const id of ["new-chat", "refresh", "search", "project"]) element<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>(id).disabled = true;
        canSend = false; controls();
        connection(true, deviceName + " · 已配对连接");
        element("empty-title").textContent = canView ? (canControlView ? "观看与控制窗口" : "只读观看当前窗口") : "未授予观看权限";
        const hint = canView ? (canControlView ? "使用窗口入口观看或取得窗口控制权。" : "使用只读观看入口查看设备当前选中的窗口；无法切换窗口或输入。") : "此设备未授予会话读取或窗口观看权限。";
        element("empty-text").textContent = hint; notice(hint); return;
      }
    }
    input.placeholder = "发送消息";
    await loadProjects(); await loadThreads(); void fleetPanel.syncBadge();
    const status = await api("/api/status"); desktopReady = status.desktopConnected;
    const previous = localStorage.getItem(storageKey + "selected");
    if (canControl() && previous?.startsWith("draft:")) newChat(previous.slice(6));
    else if (previous && threads.some(thread => thread.id === previous)) await select(previous);
    else connection(desktopReady, desktopReady ? deviceName + " 已连接 · 选择会话" : "等待 " + deviceName + " App");
  } catch (error) { connection(false); notice((error as Error).message); setTimeout(start, 5000); }
}
if (pairedMode) {
  void chooseDevice().then(device => { pairedDevice = device; storageKey += device.fingerprint + ":"; device.onDisconnect = () => { connection(false); notice("设备已断开；刷新重新连接，未知结果请先查询记录。"); }; return start(); });
} else void start();
