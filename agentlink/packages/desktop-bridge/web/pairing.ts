import { encode } from "uqr";
import { Copy, Globe, Laptop, QrCode, RefreshCw, ShieldCheck, Smartphone, Timer, createElement } from "lucide";
import type { PairingAction, PairingRole, PairingState } from "../src/tailscale-pairing";

const icons = { host: Laptop, phone: Smartphone, web: Globe, copy: Copy, timer: Timer, refresh: RefreshCw, shield: ShieldCheck, qr: QrCode };
for (const node of document.querySelectorAll<HTMLElement>("[data-icon]")) {
  const icon = createElement(icons[node.dataset.icon as keyof typeof icons]);
  icon.setAttribute("aria-hidden", "true");
  node.replaceWith(icon);
}

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
let state: PairingState | undefined;
let target: "web" | "android" = "web";
let lastLink = "", lastDevices = "";
let request: AbortController | undefined;
let submitting = false;
let copyTimer: number;

function describe(role: PairingRole, appView: boolean): string {
  if (role === "viewer") return appView ? "只读，可查看会话和当前选中的窗口。" : "只读，可查看会话、设备状态和告警。";
  return appView ? "可控制会话、处理审批并操作窗口。仅限可信设备。" : "可发送指令、停止任务并处理审批。仅限可信设备。";
}

function chooseRole() {
  const role = document.querySelector<HTMLInputElement>('input[name="role"]:checked')!.value as PairingRole;
  get("role-hint").textContent = describe(role, !!state?.appView);
  return role;
}
for (const input of document.querySelectorAll<HTMLInputElement>('input[name="role"]')) input.onchange = chooseRole;

function draw(link: string) {
  if (lastLink === link) return;
  lastLink = link;
  get<HTMLInputElement>("manual").value = "";
  get("manual").hidden = true;
  get("copy-text").textContent = "复制配对链接";
  const canvas = get<HTMLCanvasElement>("qr");
  canvas.width = canvas.height = 0;
  if (!link) return;
  const { data, size } = encode(link, { ecc: "M", border: 4 });
  const scale = 8;
  canvas.width = canvas.height = size * scale;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#101817";
  data.forEach((row, y) => row.forEach((black, x) => {
    if (black) context.fillRect(x * scale, y * scale, scale, scale);
  }));
}

function showInvitation() {
  const invite = state?.invitation;
  const seconds = invite ? Math.ceil((invite.expiresAt - Date.now()) / 1000) : 0;
  if (!invite?.code || seconds <= 0) {
    get("active").hidden = true;
    get("code").textContent = "";
    draw("");
    return;
  }
  get("active").hidden = false;
  get("web").setAttribute("aria-pressed", String(target === "web"));
  get("android").setAttribute("aria-pressed", String(target === "android"));
  get("instruction").textContent = target === "web" ? "用手机相机扫码，在浏览器中连接" : "打开 Argus 应用，点击扫码配对";
  get("access").textContent = describe(invite.role, !!state?.appView);
  get("code").textContent = invite.code;
  get("time").textContent = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  draw(invite[target] ?? "");
}

function showDevices(devices: PairingState["devices"]) {
  const signature = JSON.stringify(devices);
  if (signature === lastDevices) return;
  lastDevices = signature;
  const list = get("devices");
  list.replaceChildren();
  get("total").textContent = String(devices.length);
  if (!devices.length) {
    const empty = document.createElement("p");
    empty.textContent = "配对成功后，设备会显示在这里。";
    list.append(empty);
  }
  for (const item of devices) {
    const row = document.createElement("div");
    row.className = "device";
    const name = document.createElement("div");
    name.className = "name";
    const title = document.createElement("strong");
    title.dir = "auto";
    title.textContent = item.name;
    const id = document.createElement("code");
    id.textContent = item.peerId;
    name.append(title, id);
    const caps = item.caps;
    const rights = [
      caps.includes("desktop.read") && "查看", caps.includes("desktop.control") && "控制",
      caps.includes("desktop.approve") && "审批",
      caps.includes("view.control") ? "窗口控制" : caps.includes("view.read") && "窗口只读",
    ].filter(Boolean).join("、");
    const summary = document.createElement("p");
    if (item.connected) summary.className = "online";
    summary.textContent = (item.connected ? "已连接" : "未连接") + " · " + rights;
    const revoke = document.createElement("button");
    revoke.className = "quiet";
    revoke.textContent = "撤销授权";
    revoke.setAttribute("aria-label", "撤销 " + item.name + " 的授权");
    revoke.onclick = () => {
      if (confirm("撤销此设备的配对访问权限？\n" + item.peerId + "\n已开始的任务会继续运行。")) {
        void update({ op: "revoke", peerId: item.peerId, pairedAt: item.pairedAt });
      }
    };
    row.append(createElement(/android|ios/i.test(item.platform) ? Smartphone : Laptop), name, summary, revoke);
    list.append(row);
  }
}

function render(next: PairingState) {
  if (state?.invitation && !next.invitation) {
    document.querySelector<HTMLInputElement>('input[value="viewer"]')!.checked = true;
  }
  state = next;
  get("host").textContent = next.host;
  get("content").hidden = false;
  get("message").hidden = true;
  showInvitation();
  get("idle").hidden = !get("active").hidden;
  const disabled = next.noPair || !!next.invitation;
  for (const id of ["choices", "role-hint", "invite"]) get(id).hidden = disabled;
  get("control-option").hidden = next.maxRole === "viewer";
  get("next-title").textContent = next.noPair ? "已关闭新设备配对" : next.invitation ? "正在准备配对码…" : "添加设备";
  get("outcome").textContent = next.noPair ? "本次启动使用了 --no-pair，仍可撤销已有授权。" : next.outcome ? {
    paired: "配对成功。要继续添加设备，请选择权限并生成新配对码。",
    failed: "配对未完成。请确认两台设备在同一网络中，再生成新配对码。",
    expired: "上一个配对码已过期，请重新生成。",
    cancelled: "已取消本次配对，原配对码已失效。",
  }[next.outcome] : "";
  chooseRole();
  showDevices(next.devices);
}

async function update(command: PairingAction = { op: "status" }) {
  if (submitting || (request && command.op === "status")) return;
  submitting = command.op !== "status";
  request?.abort();
  const pending = request = new AbortController();
  try {
    const response = await fetch("./action", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Argus-Pairing": token },
      body: JSON.stringify(command), cache: "no-store", redirect: "error",
      signal: AbortSignal.any([pending.signal, AbortSignal.timeout(5000)]),
    });
    const data = await response.json();
    if (request !== pending) return;
    if (!response.ok) throw new Error(data.error);
    render(data);
  } catch (error) {
    if (request !== pending) return;
    state = undefined;
    showInvitation();
    get("content").hidden = true;
    get("message").hidden = false;
    get("message").textContent = "无法同步配对状态，请确认本机服务仍在运行。" + (error as Error).message;
  } finally {
    if (request === pending) { request = undefined; submitting = false; }
  }
}

get("web").onclick = () => { target = "web"; showInvitation(); };
get("android").onclick = () => { target = "android"; showInvitation(); };
get("refresh").onclick = () => void update();
get("invite").onclick = () => void update({ op: "invite", role: chooseRole() });
get("cancel").onclick = () => {
  if (state?.invitation) void update({ op: "cancel", id: state.invitation.id });
};
get("copy").onclick = async () => {
  showInvitation();
  if (!lastLink) return;
  const link = lastLink;
  try {
    await navigator.clipboard.writeText(link);
    if (lastLink !== link) return;
    get("copy-text").textContent = "已复制";
    clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => { get("copy-text").textContent = "复制配对链接"; }, 1800);
  } catch {
    if (lastLink !== link) return;
    const input = get<HTMLInputElement>("manual");
    input.value = link; input.hidden = false; input.select();
  }
};

if (/^[a-f0-9]{64}$/.test(token)) {
  void update();
  setInterval(() => { if (!document.hidden) void update(); }, 2000);
  setInterval(() => { if (state?.invitation) showInvitation(); }, 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) void update(); });
} else {
  get("message").textContent = "请从本机启动终端重新打开完整的配对管理链接。";
}
