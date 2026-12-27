import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { DesktopBridge } from "./bridge";
import { Deliveries } from "./delivery";
import { responseHeaders, sameOrigin, validLocalHost, validToken } from "./security";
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

const port = Number(process.env.ARGUS_WEB_PORT ?? 18943);
const version = "0.4.1";
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid ARGUS_WEB_PORT");
const dataRoot = process.env.ARGUS_WEB_DATA ?? desktopDataRoot();
mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
const bridge = new DesktopBridge(new Deliveries(join(dataRoot, "delivery.sqlite")), process.env.ARGUS_DESKTOP_SOCKET);
const handoffs = new WorkspaceHandoffStore(join(dataRoot, "handoffs"));
let telegramBridge: TelegramInteractiveBridge | null = null;
if (process.env.ARGUS_TELEGRAM_BOT_TOKEN && process.env.ARGUS_TELEGRAM_CHAT_ID) {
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
const token = randomBytes(32).toString("hex");
interface Client { threadId?: string; release?: () => void; generation: number; closed: boolean }
const clients = new Set<ServerWebSocket<Client>>();
const webRoot = process.env.ARGUS_WEB_ASSETS ?? join(import.meta.dir, "../web");
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let release: Record<string, unknown> | null = null;
try { release = JSON.parse(readFileSync(join(import.meta.dir, "../../../release.json"), "utf8")); } catch { /* A source checkout has no installation manifest. */ }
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

async function resolveProjectRoot(projectId: string): Promise<string> {
  const id = threadId(projectId);
  const { projects } = await bridge.projects();
  const project = (projects as Array<{ id: string; roots?: string[] }>).find(item => item.id === id);
  const root = project?.roots?.[0];
  if (!root) throw new Error("Project root not found");
  return root;
}

const server = Bun.serve<Client>({
  hostname: "127.0.0.1", port, maxRequestBodySize: MAX_HANDOFF_REQUEST_BYTES + 1024 * 1024,
  async fetch(request, server) {
    if (!validLocalHost(request.headers.get("host"), port)) return json({ error: "Loopback host required" }, 403);
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === "/api/events") {
        if (!sameOrigin(request)) return json({ error: "Same origin required" }, 403);
        if (server.upgrade(request, { data: { generation: 0, closed: false } })) return undefined;
        return json({ error: "WebSocket upgrade required" }, 400);
      }
      if (request.method === "POST") {
        if (!sameOrigin(request) || !validToken(request.headers.get("x-argus-token"), token)) return json({ error: "Request verification failed" }, 403);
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
      const assets: Record<string, string> = { "/": "index.html", "/app.js": "app.js", "/style.css": "style.css" };
      if (assets[path]) {
        const file = Bun.file(join(webRoot, assets[path]));
        if (await file.exists()) return new Response(file, { headers: path === "/" && url.searchParams.get("transport") === "paired" ? { ...responseHeaders, "Content-Security-Policy": responseHeaders["Content-Security-Policy"].replace("connect-src 'self'", "connect-src 'self' wss: ws://127.0.0.1:* ws://localhost:*") } : responseHeaders });
        return json({ error: "Run bun run desktop:build first" }, 503);
      }
      return json({ error: "Not found" }, 404);
    } catch (error) { return json({ error: error instanceof Error ? error.message : String(error) }, 409); }
  },
  websocket: {
    open(socket) { clients.add(socket); socket.send(JSON.stringify({ type: "connection", connected: bridge.ipc.connected })); },
    async message(socket, raw) {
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
    close(socket) { clients.delete(socket); socket.data.closed = true; socket.data.release?.(); socket.data.release = undefined; },
    idleTimeout: 65, sendPings: true, maxPayloadLength: 4096,
  },
});

bridge.on("event", event => {
  const message = JSON.stringify(event);
  for (const client of clients) {
    if (event.threadId && client.data.threadId !== event.threadId) continue;
    if (client.getBufferedAmount() > 2 * 1024 * 1024) { client.close(1013, "Reconnect to refresh thread"); continue; }
    client.send(message);
  }
});
void bridge.ipc.ready().catch(() => {});
console.log(`Argus Desktop Web listening on http://127.0.0.1:${server.port}`);
let closing = false;
async function close() {
  if (closing) return; closing = true;
  telegramBridge?.close();
  for (const client of clients) client.close();
  server.stop(true); await bridge.close(); process.exit(0);
}
process.once("SIGINT", close); process.once("SIGTERM", close);
