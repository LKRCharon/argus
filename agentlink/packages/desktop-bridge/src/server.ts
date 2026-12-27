import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { DEFAULT_OPTIONS, RelayCore, type Client as RelayClient } from "../../relay/src/relay";
import { DesktopBridge } from "./bridge";
import { Deliveries } from "./delivery";
import {
  isTrustedTailscaleHost,
  normalizeTailscaleHost,
  responseHeaders,
  sameOrigin,
  validLocalHost,
  validToken,
  verifiedTailscaleOwner,
} from "./security";
import { sendingDefaults } from "./permissions";
import { desktopDataRoot } from "./platform";
import {
  MAX_HANDOFF_REQUEST_BYTES,
  WorkspaceHandoffStore,
  applyHandoffResult,
  captureDirtyWorkspace,
} from "./workspace-handoff";
import { TelegramInteractiveBridge } from "./alert-hub";
import { collectHostTelemetry } from "./telemetry";
import type { TailscalePairing } from "./tailscale-pairing";

export interface DesktopServerOptions {
  port?: number;
  dataRoot?: string;
  webRoot?: string;
  socketPath?: string;
  bridge?: DesktopBridge;
  /** Trusted Tailscale MagicDNS host (e.g. `my-mac.tail1234.ts.net` or `...:8443`). */
  tailscaleHost?: string | null;
  /** Allow direct owner-authenticated HTTP API on the Tailscale host (requires tailscaleOwnerLogin). */
  tailscaleDirectWeb?: boolean;
  /** Expected `Tailscale-User-Login` injected by `tailscale serve` for direct Tailnet HTTP API access. */
  tailscaleOwnerLogin?: string | null;
  /** Mount embedded AgentLink E2EE Relay at `/ws` on the same loopback server (zero-VPS mode). */
  embedRelay?: boolean;
  /** Available only in the Tailscale launcher, never over its shared origin. */
  localPairing?: () => TailscalePairing;
  /** Disable Telegram polling auto-start (e.g. in isolated tests). */
  disableTelegram?: boolean;
}

export interface RunningDesktopServer {
  server: Server<SocketData>;
  port: number;
  token: string;
  bridge: DesktopBridge;
  relayCore: RelayCore | null;
  close: () => Promise<void>;
}

type EventsClient = { kind: "events"; threadId?: string; release?: () => void; generation: number; closed: boolean };
type RelaySocketData = { kind: "relay"; relayClient: RelayClient };
type SocketData = EventsClient | RelaySocketData;

const version = "0.4.1";
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: responseHeaders });

function threadId(value: unknown): string {
  if (typeof value !== "string" || !idPattern.test(value)) throw new Error("Invalid thread ID");
  return value;
}

async function readJsonBody(request: Request, maxBytes: number): Promise<Record<string, any>> {
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader && Number(lengthHeader) > maxBytes) throw new Error("Request body exceeds size limit");
  if (!request.body) throw new Error("Empty request body");
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new Error("Request body exceeds size limit"); }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  } finally { reader.releaseLock(); }
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON object required");
  return parsed as Record<string, any>;
}

export function startDesktopServer(options: DesktopServerOptions = {}): RunningDesktopServer {
  const port = options.port ?? Number(process.env.ARGUS_WEB_PORT ?? 18943);
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) {
    throw new Error("Invalid ARGUS_WEB_PORT");
  }
  const rawTailscaleHost = options.tailscaleHost !== undefined ? options.tailscaleHost : process.env.ARGUS_TAILSCALE_HOST;
  const trustedTailscaleHost = rawTailscaleHost ? normalizeTailscaleHost(rawTailscaleHost) : null;
  if (rawTailscaleHost && !trustedTailscaleHost) {
    throw new Error("Invalid ARGUS_TAILSCALE_HOST: expected <machine>.<tailnet>.ts.net[:port]");
  }
  const tailscaleDirectWeb = options.tailscaleDirectWeb ?? (process.env.ARGUS_TAILSCALE_DIRECT_WEB === "1");
  const tailscaleOwnerLogin = options.tailscaleOwnerLogin !== undefined
    ? options.tailscaleOwnerLogin
    : (process.env.ARGUS_TAILSCALE_OWNER_LOGIN ?? null);
  if (tailscaleDirectWeb && trustedTailscaleHost && !tailscaleOwnerLogin?.trim()) {
    throw new Error("tailscaleDirectWeb requires tailscaleOwnerLogin (fail-closed)");
  }
  const embedRelay = options.embedRelay ?? (process.env.ARGUS_EMBED_RELAY === "1" || Boolean(trustedTailscaleHost));

  const dataRoot = options.dataRoot ?? process.env.ARGUS_WEB_DATA ?? desktopDataRoot();
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const ownsBridge = !options.bridge;
  const bridge = options.bridge ?? new DesktopBridge(new Deliveries(join(dataRoot, "delivery.sqlite")), options.socketPath ?? process.env.ARGUS_DESKTOP_SOCKET);
  const handoffs = new WorkspaceHandoffStore(join(dataRoot, "handoffs"));
  let telegramBridge: TelegramInteractiveBridge | null = null;
  if (!options.disableTelegram && process.env.ARGUS_TELEGRAM_BOT_TOKEN && process.env.ARGUS_TELEGRAM_CHAT_ID) {
    telegramBridge = new TelegramInteractiveBridge({
      botToken: process.env.ARGUS_TELEGRAM_BOT_TOKEN,
      chatId: process.env.ARGUS_TELEGRAM_CHAT_ID,
      deviceName: process.env.ARGUS_DEVICE_NAME || process.platform,
      hub: bridge.alerts,
      executor: {
        approve: (tid, reqId, method, decision) => bridge.approval(tid, reqId, method, decision),
        interrupt: (tid, turnId) => bridge.interrupt(tid, turnId),
      },
    });
    telegramBridge.startPolling();
  }

  const relayCore = embedRelay ? new RelayCore(options.localPairing ? { ...DEFAULT_OPTIONS, hostWaitMs: 5000 } : undefined) : null;
  let nextRelayClientId = 1;
  const relaySweepTimer = relayCore ? setInterval(() => relayCore.sweep(), 60_000) : null;
  relaySweepTimer?.unref();

  const token = randomBytes(32).toString("hex");
  const eventClients = new Set<ServerWebSocket<SocketData>>();
  const webRoot = options.webRoot ?? process.env.ARGUS_WEB_ASSETS ?? join(import.meta.dir, "../web");
  let release: Record<string, unknown> | null = null;
  try { release = JSON.parse(readFileSync(join(import.meta.dir, "../../../release.json"), "utf8")); } catch { /* A source checkout has no installation manifest. */ }

  async function resolveProjectRoot(projectId: string): Promise<string> {
    const id = threadId(projectId);
    const { projects } = await bridge.projects();
    const project = (projects as Array<{ id: string; roots?: string[] }>).find(item => item.id === id);
    const root = project?.roots?.[0];
    if (!root) throw new Error("Project root not found");
    return root;
  }

  const server = Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: MAX_HANDOFF_REQUEST_BYTES + 1024 * 1024,
    async fetch(request, srv) {
      const boundPort = srv.port ?? port;
      const host = request.headers.get("host");
      if (!validLocalHost(host, boundPort, trustedTailscaleHost)) {
        return json({ error: "Loopback host required" }, 403);
      }
      const viaTailscale = isTrustedTailscaleHost(host, trustedTailscaleHost);
      const url = new URL(request.url);
      const path = url.pathname;

      try {
        if (path.startsWith("/pairing/")) {
          if (!options.localPairing) return json({ error: "Not found" }, 404);
          if (host !== `127.0.0.1:${boundPort}` ||
              [...request.headers.keys()].some(key => /^(forwarded$|x-forwarded-|tailscale-)/i.test(key))) {
            return json({ error: "Local pairing only" }, 403);
          }
          if (request.method === "GET" && ["/pairing/", "/pairing/pairing.js", "/pairing/pairing.css"].includes(path)) {
            const file = Bun.file(join(webRoot, path === "/pairing/" ? "pairing.html" : path.slice("/pairing/".length)));
            if (!await file.exists()) return json({ error: "Run bun run desktop:build first" }, 503);
            return new Response(file, { headers: responseHeaders });
          }
          if (path !== "/pairing/action" || request.method !== "POST") return json({ error: "Not found" }, 404);
          const pairing = options.localPairing();
          // Even status includes the current one-time invitation. Never accept the Desktop API token here.
          if (!sameOrigin(request) || !validToken(request.headers.get("x-argus-pairing"), pairing.token)) {
            return json({ error: "请从本机终端重新打开配对管理链接" }, 403);
          }
          if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return json({ error: "JSON required" }, 415);
          const body = await readJsonBody(request, 1024);
          return json(pairing.dispatch(body));
        }

        if (path === "/health" && request.method === "GET") {
          return json({
            ok: true,
            service: "argus-desktop-web",
            version,
            tailscaleHost: trustedTailscaleHost,
            directWeb: tailscaleDirectWeb,
            relay: relayCore?.stats() ?? null,
          });
        }

        if (path === "/ws" && relayCore) {
          const relayClient: RelayClient = {
            id: nextRelayClientId++,
            ip: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || srv.requestIP(request)?.address || "unknown",
            send: () => {},
            close: () => {},
          };
          if (srv.upgrade(request, { data: { kind: "relay", relayClient } })) return undefined;
          return json({ error: "WebSocket upgrade required" }, 400);
        }

        // Requests arriving through the Tailscale Serve origin are restricted to
        // static paired-mode assets + /ws unless direct Tailnet Web is explicitly
        // enabled AND Tailscale-User-Login matches the host owner.
        const isApiPath = path.startsWith("/api/");
        if (viaTailscale && isApiPath) {
          if (!tailscaleDirectWeb) {
            return json({ error: "Paired E2EE mode required on Tailscale host; open /?transport=paired" }, 403);
          }
          if (!verifiedTailscaleOwner(request, tailscaleOwnerLogin)) {
            return json({ error: "Tailscale owner identity verification failed" }, 403);
          }
        }

        if (path === "/api/events") {
          if (!sameOrigin(request, trustedTailscaleHost)) return json({ error: "Same origin required" }, 403);
          if (srv.upgrade(request, { data: { kind: "events", generation: 0, closed: false } })) return undefined;
          return json({ error: "WebSocket upgrade required" }, 400);
        }

        if (request.method === "POST") {
          if (!sameOrigin(request, trustedTailscaleHost) || !validToken(request.headers.get("x-argus-token"), token)) {
            return json({ error: "Request verification failed" }, 403);
          }
          if (!request.headers.get("content-type")?.startsWith("application/json")) return json({ error: "JSON required" }, 415);
          const body = await readJsonBody(request, path.startsWith("/api/handoff/") ? MAX_HANDOFF_REQUEST_BYTES : 128 * 1024);
          if (path === "/api/new") {
            if (typeof body.clientCreationId !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(body.clientCreationId)) throw new Error("Invalid creation ID");
            if (typeof body.title !== "string" || body.title.length > 32000) throw new Error("Invalid title");
            return json({ creation: await bridge.create(threadId(body.projectId), body.clientCreationId, body.title) });
          }
          if (path === "/api/select") { await bridge.select(threadId(body.threadId)); return json({ ok: true }); }
          if (path === "/api/input") {
            const id = body.clientMessageId;
            if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(id)) throw new Error("Invalid message ID");
            if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 32000) throw new Error("消息不能为空，最多 32000 字符");
            if (body.mode !== "send" && body.mode !== "steer") throw new Error("Invalid input mode");
            return json({ delivery: await bridge.send(threadId(body.threadId), body.text, id, body.mode) });
          }
          if (path === "/api/interrupt") {
            return json({ result: await bridge.interrupt(threadId(body.threadId), threadId(body.turnId)) });
          }
          if (path === "/api/approval") {
            if (typeof body.method !== "string" || body.method.length > 200 || body.decision == null) throw new Error("Invalid approval decision");
            if (typeof body.requestId !== "number" && typeof body.requestId !== "string") throw new Error("Invalid request ID");
            return json({ result: await bridge.approval(threadId(body.threadId), body.requestId, body.method, body.decision) });
          }
          if (path === "/api/agents/start") {
            if (typeof body.agent !== "string" || typeof body.cwd !== "string" || typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 32000) throw new Error("Invalid agent start request");
            return json(await bridge.agents.startSession(body.agent as any, body.cwd, body.prompt));
          }
          if (path === "/api/agents/input") {
            if (typeof body.agent !== "string" || typeof body.sessionId !== "string" || typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 32000) throw new Error("Invalid agent input request");
            return json(await bridge.agents.sendInput(body.agent as any, body.sessionId, body.prompt, typeof body.cwd === "string" ? body.cwd : undefined));
          }
          if (path === "/api/agents/interrupt") {
            if (typeof body.agent !== "string" || typeof body.sessionId !== "string") throw new Error("Invalid agent interrupt request");
            return json(await bridge.agents.interrupt(body.agent as any, body.sessionId));
          }
          if (path === "/api/handoff/capture") {
            const root = await resolveProjectRoot(body.projectId);
            const paths = Array.isArray(body.paths) ? body.paths.filter((p: unknown): p is string => typeof p === "string") : undefined;
            const captured = captureDirtyWorkspace(root, { paths, strict: body.strict === true });
            return json({ projectId: body.projectId, ...captured });
          }
          if (path === "/api/handoff/stage") {
            if (typeof body.handoffKey !== "string") throw new Error("Invalid handoffKey");
            const targetProjectRoot = typeof body.projectId === "string" ? await resolveProjectRoot(body.projectId) : null;
            const mode = body.mode === "isolated-worktree" || body.mode === "isolated-files" || body.mode === "auto" ? body.mode : "auto";
            const staged = handoffs.stage(body.bundle, { handoffKey: body.handoffKey, targetProjectRoot, mode });
            return json({ staged });
          }
          if (path === "/api/handoff/result") {
            if (typeof body.handoffKey !== "string") throw new Error("Invalid handoffKey");
            return json({ result: handoffs.captureResult(body.handoffKey) });
          }
          if (path === "/api/handoff/apply") {
            const root = await resolveProjectRoot(body.projectId);
            return json(applyHandoffResult(root, body.result, { dryRun: body.dryRun !== false }));
          }
          if (path === "/api/handoff/cleanup") {
            if (typeof body.handoffKey !== "string") throw new Error("Invalid handoffKey");
            return json(handoffs.cleanup(body.handoffKey));
          }
          if (path === "/api/alerts/action") {
            if (body.dismiss === true && typeof body.alertId === "string") {
              return json(bridge.alerts.dismiss(body.alertId));
            }
            if (typeof body.actionId !== "string" || !/^[a-f0-9]{8,64}$/.test(body.actionId)) throw new Error("Invalid alert actionId");
            return json(await bridge.executeAlertAction(body.actionId));
          }
          return json({ error: "Not found" }, 404);
        }
        if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
        if (path === "/api/session") return json({ token, version, transport: "desktop-ipc", platform: process.platform, sendingDefaults });
        if (path === "/api/status") return json({ service: "argus-desktop-web", version, platform: process.platform, desktopConnected: bridge.ipc.connected, observedBroadcastVersion: bridge.ipc.observedBroadcastVersion, release, sendingDefaults });
        if (path === "/api/probe") return json(await bridge.probeCompatibility());
        if (path === "/api/telemetry") return json(await collectHostTelemetry(bridge));
        if (path === "/api/alerts") return json(bridge.alerts.list({ unresolvedOnly: url.searchParams.get("unresolved") === "1", limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined }));
        if (path === "/api/agents") return json({ agents: await bridge.agents.listAgents() });
        if (path === "/api/agents/sessions") return json({ sessions: await bridge.agents.listSessions({ agent: (url.searchParams.get("agent") as any) || undefined, limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined }) });
        if (path === "/api/agents/read") {
          const agent = url.searchParams.get("agent"), sid = url.searchParams.get("sessionId");
          if (!agent || !sid) throw new Error("agent and sessionId required");
          return json(await bridge.agents.readSession(agent as any, sid, url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined));
        }
        if (path === "/api/projects") return json(await bridge.projects());
        if (path === "/api/threads") return json(await bridge.list(url.searchParams.get("cursor"), url.searchParams.has("projectId") ? threadId(url.searchParams.get("projectId")) : null));
        if (path === "/api/history") return json(await bridge.history(threadId(url.searchParams.get("threadId")), url.searchParams.get("cursor")));
        if (path === "/api/settings") return json({ settings: await bridge.settings(threadId(url.searchParams.get("threadId"))) });
        if (path.startsWith("/api/delivery/")) {
          const delivery = bridge.deliveries.get(decodeURIComponent(path.slice("/api/delivery/".length)));
          return delivery ? json({ delivery }) : json({ error: "Message ID not received" }, 404);
        }
        if (path.startsWith("/api/creation/")) {
          const creation = bridge.deliveries.creation(decodeURIComponent(path.slice("/api/creation/".length)));
          return creation ? json({ creation }) : json({ error: "Creation ID not received" }, 404);
        }
        if (path.startsWith("/api/handoff/")) {
          const staged = handoffs.inspect(decodeURIComponent(path.slice("/api/handoff/".length)));
          return staged ? json({ staged }) : json({ error: "Handoff not found" }, 404);
        }
        if (path === "/" && viaTailscale && !tailscaleDirectWeb && url.searchParams.get("transport") !== "paired") {
          const next = new URL(url.href);
          next.searchParams.set("transport", "paired");
          return new Response(null, { status: 302, headers: { ...responseHeaders, Location: `/?${next.searchParams.toString()}` } });
        }
        if (path === "/" && viaTailscale && tailscaleDirectWeb && url.searchParams.get("transport") !== "paired" && !verifiedTailscaleOwner(request, tailscaleOwnerLogin)) {
          return json({ error: "Tailscale owner identity verification failed" }, 403);
        }
        const assets: Record<string, string> = { "/": "index.html", "/app.js": "app.js", "/style.css": "style.css" };
        if (assets[path]) {
          const file = Bun.file(join(webRoot, assets[path]));
          if (await file.exists()) {
            return new Response(file, {
              headers: path === "/" && url.searchParams.get("transport") === "paired"
                ? { ...responseHeaders, "Content-Security-Policy": responseHeaders["Content-Security-Policy"].replace("connect-src 'self'", "connect-src 'self' wss: ws://127.0.0.1:* ws://localhost:*") }
                : responseHeaders,
            });
          }
          return json({ error: "Run bun run desktop:build first" }, 503);
        }
        return json({ error: "Not found" }, 404);
      } catch (error) { return json({ error: error instanceof Error ? error.message : String(error) }, 409); }
    },
    websocket: {
      open(socket) {
        if (socket.data.kind === "relay") {
          const client = socket.data.relayClient;
          client.close = (code = 1000, reason = "") => socket.close(code, reason);
          client.bufferedAmount = () => socket.getBufferedAmount();
          client.send = (data) => {
            try { socket.send(data); } catch { /* closed */ }
          };
          return;
        }
        eventClients.add(socket);
        socket.send(JSON.stringify({ type: "connection", connected: bridge.ipc.connected }));
      },
      async message(socket, raw) {
        if (socket.data.kind === "relay") {
          if (!relayCore) return;
          const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
          if (text.length > 300_000) {
            socket.send(JSON.stringify({ op: "error", code: "too-large", message: "消息过大" }));
            return;
          }
          relayCore.handleMessage(socket.data.relayClient, text);
          return;
        }
        let generation: number | undefined;
        try {
          if (Buffer.byteLength(raw) > 4096) throw new Error("Subscription too large");
          const message = JSON.parse(raw.toString());
          if (message.type === "ping") { socket.send(JSON.stringify({ type: "pong" })); return; }
          if (message.type !== "subscribe" || !validToken(message.token, token)) throw new Error("Invalid subscription");
          const id = threadId(message.threadId);
          if (socket.data.threadId === id && socket.data.release) return;
          generation = ++socket.data.generation;
          socket.data.release?.(); socket.data.release = undefined;
          socket.data.threadId = id;
          const release = await bridge.subscribe(id);
          if (socket.data.closed || socket.data.generation !== generation) { release(); return; }
          socket.data.release = release;
          const snapshot = bridge.snapshot(id);
          if (snapshot) socket.send(JSON.stringify(snapshot));
        } catch (error) {
          if (generation !== undefined && generation === socket.data.generation) socket.data.threadId = undefined;
          if (!socket.data.closed) socket.send(JSON.stringify({ type: "error", error: error instanceof Error ? error.message : String(error) }));
        }
      },
      close(socket) {
        if (socket.data.kind === "relay") {
          socket.data.relayClient.close = undefined;
          relayCore?.handleClose(socket.data.relayClient);
          return;
        }
        eventClients.delete(socket);
        socket.data.closed = true;
        socket.data.release?.();
        socket.data.release = undefined;
      },
      idleTimeout: 0,
      sendPings: true,
      maxPayloadLength: 310_000,
    },
  });

  const onBridgeEvent = (event: any) => {
    const message = JSON.stringify(event);
    for (const client of eventClients) {
      if (client.data.kind !== "events") continue;
      if (event.threadId && client.data.threadId !== event.threadId) continue;
      if (client.getBufferedAmount() > 2 * 1024 * 1024) { client.close(1013, "Reconnect to refresh thread"); continue; }
      client.send(message);
    }
  };
  bridge.on("event", onBridgeEvent);
  void bridge.ipc.ready().catch(() => {});

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    bridge.off("event", onBridgeEvent);
    if (relaySweepTimer) clearInterval(relaySweepTimer);
    telegramBridge?.close();
    for (const client of eventClients) {
      try { client.close(); } catch {}
    }
    eventClients.clear();
    await Promise.race([server.stop(true), new Promise<void>(resolve => setTimeout(resolve, 250))]);
    if (ownsBridge) await bridge.close();
  };

  return { server, port: server.port ?? port, token, bridge, relayCore, close };
}

if (import.meta.main) {
  const running = startDesktopServer();
  console.log(`Argus Desktop Web listening on http://127.0.0.1:${running.port}`);
  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    await running.close();
    process.exit(0);
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
