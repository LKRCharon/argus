import { join } from "node:path";
import type { ServerWebSocket } from "bun";

const assets = join(import.meta.dir, "../web");
const loginAssets = join(import.meta.dir, "../gateway-web");
const projectId = "11111111-1111-4111-8111-111111111111";
const threadId = "22222222-2222-4222-8222-222222222222";
const secondThreadId = "33333333-3333-4333-8333-333333333333";
const turnId = "44444444-4444-4444-8444-444444444444";
const devices = [{ id: "mac", name: "Mac", url: "/mac/" }, { id: "windows", name: "Windows", url: "/windows/" }];
const threads = [
  { id: threadId, title: "整理项目的测试和部署流程", cwd: "/workspace/example-project", projectId },
  { id: secondThreadId, title: "检查后台任务状态", cwd: "/workspace/example-project", projectId },
];
const turns = [{ id: turnId, status: "inProgress", messages: [
  { type: "user", text: "检查项目当前状态，并整理接下来的工作。" },
  { type: "assistant", text: "已检查项目结构。正在运行测试，并整理需要关注的结果。" },
  { type: "activity", title: "运行测试", text: "测试正在执行" },
] }];
interface Client { deviceId: string }

const server = Bun.serve<Client>({
  hostname: "127.0.0.1",
  port: Number(process.env.ARGUS_FIXTURE_PORT ?? 4173),
  async fetch(request, server) {
    const url = new URL(request.url);
    const loginFiles: Record<string, string> = { "/login": "login.html", "/login.js": "login.js", "/login.css": "login.css" };
    if (request.method === "GET" && loginFiles[url.pathname]) return new Response(Bun.file(join(loginAssets, loginFiles[url.pathname])));
    const match = url.pathname.match(/^\/(mac|windows|expired)\/(.*)$/);
    if (!match) return Response.redirect(new URL("/mac/", url));
    const [, deviceId, path] = match;
    if (deviceId === "expired" && path === "api/session") return Response.json({ error: "请先登录", login: "/login" }, { status: 401 });
    if (path === "api/events" && server.upgrade(request, { data: { deviceId } })) return;
    if (path === "api/session") return Response.json({ token: "fixture-token", platform: deviceId === "mac" ? "darwin" : "win32", gateway: { deviceId, devices, logoutUrl: "/logout", csrf: "fixture-csrf" } });
    if (path === "api/status") return Response.json({ desktopConnected: true });
    if (path === "api/projects") return Response.json({ projects: [{ id: projectId, name: "Example Project", roots: ["/workspace/example-project"] }] });
    if (path === "api/threads") return Response.json({ threads, nextCursor: null });
    if (path === "api/history") return Response.json({ turns, nextCursor: null });
    if (path === "api/settings") return Response.json({ settings: { model: "Codex", reasoningEffort: "high" } });
    if (path === "api/select" || path === "api/interrupt" || path === "api/approval") return Response.json({ ok: true });
    if (path === "api/new") return Response.json({ creation: { state: "created", threadId } });
    if (path === "api/input") return Response.json({ delivery: { state: "started", turnId } });
    const files: Record<string, string> = { "": "index.html", "app.js": "app.js", "style.css": "style.css" };
    if (files[path]) return new Response(Bun.file(join(assets, files[path])));
    return new Response("Not found", { status: 404 });
  },
  websocket: {
    open(socket: ServerWebSocket<Client>) { socket.send(JSON.stringify({ type: "connection", connected: true })); },
    message(socket: ServerWebSocket<Client>, raw) {
      const message = JSON.parse(String(raw));
      if (message.type === "ping") { socket.send(JSON.stringify({ type: "pong" })); return; }
      if (message.type !== "subscribe") return;
      socket.send(JSON.stringify({ type: "snapshot", threadId: message.threadId, revision: 1, view: {
        status: "active", model: "Codex", effort: "high", turns, requests: [], currentPermissions: { fullAccess: true }, nextPermissions: { fullAccess: true },
      } }));
    },
  },
});
console.log(`Argus UI fixture: http://127.0.0.1:${server.port}/mac/`);
