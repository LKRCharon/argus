import { capabilityFor, type DeviceCapability, type DeviceOperation } from "@agentlink/wire";
import { RelayClient } from "../../app/src/lib/relay-client";
import { loadIdentity, loadPeers, getFingerprint, type StoredPeer } from "../../app/src/lib/identity";

/** Browser is the cryptographic endpoint. No session key is sent to HTTP APIs. */
export class BrowserDevice {
  private client: RelayClient;
  private session = "";
  private peer?: StoredPeer;
  private requester = getFingerprint(loadIdentity());
  private pending = new Map<string, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private disconnectSignal = new AbortController();
  get disconnected(): AbortSignal { return this.disconnectSignal.signal; }
  capabilities: DeviceCapability[] = [];
  onDisconnect?: () => void;
  onEvent?: (event: any) => void;
  constructor(relay: string) {
    const url = new URL(relay);
    if (url.protocol !== "wss:" && !(url.protocol === "ws:" && ["127.0.0.1", "localhost"].includes(url.hostname))) throw new Error("Relay requires WSS (loopback WS allowed for tests)");
    this.client = new RelayClient(relay);
    this.client.onConnectionChange = status => { if (status === "disconnected") this.lost(); };
    this.client.onDevicePayload = payload => {
      if (payload.kind === "device-ready") {
        if (payload.target !== this.peer?.fingerprint || payload.requester !== this.requester) return;
        this.pending.get(payload.nonce)?.resolve(payload);
      } else if (payload.kind === "device-event") {
        if (payload.session === this.session && payload.event) this.onEvent?.(payload.event);
      } else if (payload.session === this.session) {
        const pending = this.pending.get(payload.requestId);
        if (payload.error) pending?.reject(new Error(payload.error)); else pending?.resolve(payload.result);
      }
    };
  }
  private lost() {
    this.session = ""; clearInterval(this.heartbeat);
    this.disconnectSignal.abort();
    for (const item of this.pending.values()) item.reject(new Error("Device disconnected; query delivery before resending"));
    this.pending.clear(); this.onDisconnect?.();
  }
  private wait(id: string, ms: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const done = (callback: typeof resolve | typeof reject, value: any) => { const item = this.pending.get(id); if (!item) return; clearTimeout(item.timer); this.pending.delete(id); callback(value); };
      const timer = setTimeout(() => done(reject, new Error("Device timeout; delivery may be unknown, do not resend")), ms);
      this.pending.set(id, { resolve: value => done(resolve, value), reject: error => done(reject, error), timer });
    });
  }
  async connect(peer: StoredPeer) { this.peer = peer; await this.client.connectChannel(peer.longTermKey); await this.hello(); }
  async pair(code: string) {
    const result = await this.client.pair(code, loadIdentity(), { name: "Argus Browser", platform: "web" });
    this.peer = loadPeers()[result.peerFingerprint];
    await this.hello();
  }
  private async hello() {
    const nonce = crypto.randomUUID();
    const ready = this.wait(nonce, 10000);
    void this.client.sendDevicePayload({ kind: "device-hello", v: 1, nonce, requester: this.requester, target: this.peer!.fingerprint }).catch(error => this.pending.get(nonce)?.reject(error));
    const response = await ready;
    this.session = response.session; this.capabilities = response.capabilities;
    this.heartbeat = setInterval(() => { void this.call("device.ping", {}).catch(() => this.close()); }, 5000);
  }
  async call(operation: DeviceOperation, params: unknown, requestId = crypto.randomUUID()): Promise<any> {
    if (!this.session || !this.peer) throw new Error("Reconnect the paired device first");
    const reply = this.wait(requestId, 10000);
    void this.client.sendDevicePayload({ kind: "device-request", v: 1, requestId, requester: this.requester, target: this.peer.fingerprint, session: this.session, capability: operation === "device.ping" ? this.capabilities[0] : capabilityFor(operation), operation, params, deadlineAt: Date.now() + 9000 }).catch(error => this.pending.get(requestId)?.reject(error));
    return reply;
  }
  async subscribe(threadId: string): Promise<any> { return this.call("desktop.subscribe", { threadId }); }
  async unsubscribe(threadId: string): Promise<void> { await this.call("desktop.unsubscribe", { threadId }).catch(() => {}); }
  close() { this.client.disconnect(); this.lost(); }
  get name() { return this.peer?.deviceName ?? "配对设备"; }
  get fingerprint() { return this.peer?.fingerprint ?? ""; }
  async api(path: string, body?: Record<string, any>): Promise<any> {
    const url = new URL(path, "http://device.invalid");
    const p = url.searchParams;
    const routes: Record<string, [DeviceOperation, any]> = {
      "/api/status": ["desktop.status", {}], "/api/probe": ["desktop.probe", {}], "/api/telemetry": ["desktop.telemetry", {}], "/api/projects": ["desktop.projects", {}],
      "/api/alerts": ["desktop.alerts", { ...(p.get("unresolved") === "1" ? { unresolvedOnly: true } : {}), ...(p.get("limit") ? { limit: Number(p.get("limit")) } : {}) }],
      "/api/alerts/action": ["desktop.alert.action", body],
      "/api/threads": ["desktop.threads", { cursor: p.get("cursor"), projectId: p.get("projectId") }],
      "/api/history": ["desktop.history", { threadId: p.get("threadId"), cursor: p.get("cursor") }],
      "/api/settings": ["desktop.settings", { threadId: p.get("threadId") }],
      "/api/select": ["desktop.select", body], "/api/new": ["desktop.create", body],
      "/api/input": ["desktop.input", body], "/api/interrupt": ["desktop.interrupt", body], "/api/approval": ["desktop.approval", body],
      "/api/agents": ["agents.list", {}],
      "/api/agents/sessions": ["agents.sessions", { ...(p.get("agent") ? { agent: p.get("agent") } : {}), ...(p.get("limit") ? { limit: Number(p.get("limit")) } : {}) }],
      "/api/agents/read": ["agents.read", { agent: p.get("agent"), sessionId: p.get("sessionId"), ...(p.get("limit") ? { limit: Number(p.get("limit")) } : {}) }],
      "/api/agents/start": ["agents.start", body],
      "/api/agents/input": ["agents.input", body],
      "/api/agents/interrupt": ["agents.interrupt", body],
    };
    if (url.pathname === "/api/session") return { token: "", platform: "paired", transport: "paired-e2ee" };
    const route = routes[url.pathname];
    if (route) return this.call(...route);
    for (const [prefix, operation] of [["/api/delivery/", "desktop.delivery"], ["/api/creation/", "desktop.creation"]] as const) {
      if (url.pathname.startsWith(prefix)) return this.call(operation, { id: decodeURIComponent(url.pathname.slice(prefix.length)) });
    }
    throw new Error("Unsupported typed device operation");
  }
}

function defaultRelayUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const queryRelay = params.get("relay")?.trim();
  if (queryRelay) {
    try {
      const parsed = new URL(queryRelay);
      if (parsed.protocol === "wss:" || (parsed.protocol === "ws:" && ["127.0.0.1", "localhost"].includes(parsed.hostname))) {
        return parsed.href;
      }
    } catch {}
  }
  const stored = localStorage.getItem("argus:relay");
  if (stored) return stored;
  if (window.location.protocol === "https:") {
    return `wss://${window.location.host}/ws`;
  }
  if (window.location.protocol === "http:" && ["127.0.0.1", "localhost"].includes(window.location.hostname)) {
    return `ws://${window.location.host}/ws`;
  }
  return "";
}

export async function chooseDevice(): Promise<BrowserDevice> {
  const url = new URL(window.location.href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const queryCode = (fragment.get("code") ?? url.searchParams.get("code") ?? "").trim();
  if (fragment.has("code") || url.searchParams.has("code")) {
    url.searchParams.delete("code");
    if (fragment.has("code")) {
      fragment.delete("code");
      url.hash = fragment.toString();
    }
    window.history.replaceState(null, "", url);
  }
  const dialog = document.createElement("dialog");
  const form = document.createElement("form"); form.method = "dialog";
  const heading = document.createElement("h2"); heading.textContent = "连接 Argus 配对设备";
  const info = document.createElement("p"); info.textContent = "密钥保存在此浏览器本地。中继无法读取业务明文，但仍须信任此网页及其代码分发方。设备端需明确授予控制能力。";
  const relay = document.createElement("input"); relay.type = "url"; relay.required = true; relay.placeholder = "wss://my-mac.tailnet.ts.net/ws"; relay.setAttribute("aria-label", "中继地址"); relay.value = defaultRelayUrl();
  const peers = document.createElement("select"); peers.setAttribute("aria-label", "配对设备");
  peers.add(new Option("输入配对码连接新设备", ""));
  const saved = loadPeers();
  const savedList = Object.values(saved).sort((a, b) => (b.pairedAt ?? 0) - (a.pairedAt ?? 0));
  for (const peer of savedList) peers.add(new Option(peer.deviceName + " · " + peer.fingerprint, peer.fingerprint));
  if (!queryCode && savedList.length > 0) peers.value = savedList[0]!.fingerprint;
  const code = document.createElement("input"); code.placeholder = "1234-ABCDEF"; code.setAttribute("aria-label", "配对码"); code.value = queryCode;
  const button = document.createElement("button"); button.textContent = "连接"; button.type = "submit";
  const error = document.createElement("p"); error.setAttribute("role", "status");
  form.append(heading, info, relay, peers, code, button, error); dialog.append(form); document.body.append(dialog); dialog.showModal();
  return new Promise(resolve => {
    dialog.addEventListener("cancel", event => event.preventDefault());
    form.onsubmit = async event => {
      event.preventDefault(); button.disabled = true;
      let device: BrowserDevice | undefined;
      try {
        device = new BrowserDevice(relay.value);
        localStorage.setItem("argus:relay", relay.value);
        if (peers.value) await device.connect(saved[peers.value]); else await device.pair(code.value);
        dialog.close(); dialog.remove(); resolve(device);
      } catch (e) { device?.close(); error.textContent = (e as Error).message; button.disabled = false; }
    };
  });
}
