import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollaborationClient, type CollaborationFetch } from "../src/collaboration-client";
import { createCollaborationMcpServer } from "../src/collaboration-mcp";
import { CollaborationStore } from "../src/collaboration-store";

const projectId = "11111111-1111-4111-8111-111111111111";
const threadId = "22222222-2222-4222-8222-222222222222";
const turnId = "33333333-3333-4333-8333-333333333333";
const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });

/** Bun 1.3.14 can keep server.stop(true) pending after a server-initiated WS close. */
function stopBounded(server: { stop(closeActiveConnections?: boolean): Promise<void> | void }) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, 250);
    Promise.resolve(server.stop(true)).finally(() => { clearTimeout(timer); resolve(); });
  });
}

function setup(storePath = ":memory:", lostResponse: "creation" | "input" | null = null) {
  const creations = new Map<string, Record<string, any>>(), deliveries = new Map<string, Record<string, any>>();
  const calls = { create: 0, input: 0, interrupt: 0 };
  let lastInputId = "";
  let liveState: string | null | undefined;
  const device = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, server) {
      const url = new URL(request.url), path = url.pathname;
      if (path === "/api/events") {
        if (request.headers.get("origin") !== url.origin) return new Response(null, { status: 403 });
        return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
      }
      if (request.method === "POST" && (request.headers.get("origin") !== url.origin || request.headers.get("x-argus-token") !== "fixture-token")) return Response.json({ error: "rejected" }, { status: 403 });
      if (path === "/api/session") return Response.json({ token: "fixture-token" });
      if (path === "/api/status") return Response.json({ desktopConnected: true, platform: "win32" });
      if (path === "/api/projects") return Response.json({ projects: [{ id: projectId, name: "Example", roots: ["C:/example"] }] });
      if (path === "/api/threads") return Response.json({ threads: [{ id: threadId, title: "Example task" }], nextCursor: null });
      if (path.startsWith("/api/creation/")) {
        const creation = creations.get(decodeURIComponent(path.slice("/api/creation/".length)));
        return creation ? Response.json({ creation }) : Response.json({}, { status: 404 });
      }
      if (path.startsWith("/api/delivery/")) {
        const delivery = deliveries.get(decodeURIComponent(path.slice("/api/delivery/".length)));
        return delivery ? Response.json({ delivery }) : Response.json({}, { status: 404 });
      }
      if (path === "/api/history") return Response.json({ turns: lastInputId ? [{ id: turnId, status: deliveries.get(lastInputId)?.state === "started" ? "inProgress" : deliveries.get(lastInputId)?.state, messages: [{ type: "user", clientId: lastInputId, text: "fixture task" }, { type: "assistant", text: "fixture result" }] }] : [], nextCursor: null });
      const body = await request.json() as Record<string, any>;
      if (path === "/api/new") {
        if (!creations.has(body.clientCreationId)) { calls.create++; creations.set(body.clientCreationId, { state: "created", threadId }); }
        return Response.json({ creation: creations.get(body.clientCreationId) });
      }
      if (path === "/api/select") return Response.json({ ok: true });
      if (path === "/api/input") {
        if (!deliveries.has(body.clientMessageId)) { calls.input++; deliveries.set(body.clientMessageId, { state: "started", turnId, updatedAt: Date.now() }); }
        lastInputId = body.clientMessageId;
        return Response.json({ delivery: deliveries.get(body.clientMessageId) });
      }
      if (path === "/api/interrupt") {
        if (body.threadId !== threadId || body.turnId !== turnId) return Response.json({}, { status: 409 });
        calls.interrupt++; return Response.json({ ok: true });
      }
      return Response.json({}, { status: 404 });
    },
    websocket: {
      message(socket, raw) {
        const message = JSON.parse(String(raw));
        if (message.token !== "fixture-token" || !lastInputId || liveState === null) { socket.close(); return; }
        const status = liveState ?? (deliveries.get(lastInputId)?.state === "started" ? "inProgress" : deliveries.get(lastInputId)?.state);
        socket.send(JSON.stringify({ type: "snapshot", threadId, view: { turns: [{ id: turnId, status, messages: [{ type: "user", clientId: lastInputId }, { type: "assistant", text: "fixture result" }] }] } }));
      },
    },
  });
  const upstream = `http://127.0.0.1:${device.port}`;
  let drop = lostResponse;
  const fetchImpl: CollaborationFetch = async (input, init) => {
    const response = await fetch(input, init);
    const lostPath = drop === "creation" ? "/api/new" : "/api/input";
    if (drop && new URL(String(input)).pathname === lostPath && init?.method === "POST") { drop = null; throw new Error("simulated lost response"); }
    return response;
  };
  const store = new CollaborationStore(storePath);
  const client = new CollaborationClient([{ id: "pc", name: "PC", upstream }], store, fetchImpl);
  cleanup.push(() => stopBounded(device), () => store.close());
  return { client, store, calls, creations, deliveries, upstream, setLiveState: (state: string | null | undefined) => { liveState = state; } };
}

test("collaboration accepts only configured loopback devices", () => {
  const store = new CollaborationStore(":memory:");
  cleanup.push(() => store.close());
  expect(() => new CollaborationClient([{ id: "pc", name: "PC", upstream: "https://example.com" }], store)).toThrow();
  expect(() => new CollaborationClient([{ id: "pc", name: "PC", upstream: "http://user:pass@127.0.0.1:1234" }], store)).toThrow();
});

test("collaboration rejects oversized device responses", async () => {
  const store = new CollaborationStore(":memory:");
  cleanup.push(() => store.close());
  const client = new CollaborationClient([{ id: "pc", name: "PC", upstream: "http://127.0.0.1:1234" }], store, async () => new Response("x".repeat(4 * 1024 * 1024 + 1)));
  await expect(client.listProjects("pc")).rejects.toThrow("响应超出大小限制");
});

test("delegated tasks are bound to one request and are not sent twice", async () => {
  const { client, calls } = setup();
  const input = { requestId: "task-example-001", deviceId: "pc", projectId, prompt: "fixture task" };
  expect(await client.listDevices()).toEqual([{ id: "pc", name: "PC", connected: true, platform: "win32" }]);
  expect((await client.listProjects("pc")).projects[0].id).toBe(projectId);
  expect(await client.startTask(input)).toMatchObject({ id: input.requestId, state: "started", threadId, turnId });
  expect(await client.startTask(input)).toMatchObject({ id: input.requestId, state: "started", result: "fixture result" });
  expect(calls).toEqual({ create: 1, input: 1, interrupt: 0 });
  await expect(client.startTask({ ...input, prompt: "different task" })).rejects.toThrow("任务编号已用于不同");
});

test("a lost response is recovered from the target after restart without resending", async () => {
  const root = mkdtempSync(join(tmpdir(), "argus-collaboration-test-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "jobs.sqlite"), { client, store, calls, upstream } = setup(path, "input");
  const input = { requestId: "task-recovery-001", deviceId: "pc", projectId, prompt: "fixture task" };
  expect(await client.startTask(input)).toMatchObject({ state: "unknown" });
  expect(calls.input).toBe(1);
  const reopened = new CollaborationStore(path);
  cleanup.push(() => reopened.close());
  const recovered = new CollaborationClient([{ id: "pc", name: "PC", upstream }], reopened);
  expect(await recovered.taskStatus(input.requestId)).toMatchObject({ state: "started", threadId, turnId, result: "fixture result" });
  expect(await recovered.startTask(input)).toMatchObject({ state: "started" });
  expect(calls.input).toBe(1);
  expect(store.get(input.requestId)?.promptHash).toBeTruthy();
});

test("a lost creation response recovers the thread without sending an unconfirmed task", async () => {
  const { client, calls } = setup(":memory:", "creation");
  const input = { requestId: "task-creation-loss-001", deviceId: "pc", projectId, prompt: "fixture task" };
  expect(await client.startTask(input)).toMatchObject({ state: "unknown" });
  expect(await client.taskStatus(input.requestId)).toMatchObject({ state: "unknown", threadId });
  expect(await client.startTask(input)).toMatchObject({ state: "unknown", threadId });
  expect(calls).toEqual({ create: 1, input: 0, interrupt: 0 });
});

test("concurrent requests with the same identifier start only one target task", async () => {
  const { client, calls } = setup();
  const input = { requestId: "task-concurrent-001", deviceId: "pc", projectId, prompt: "fixture task" };
  await Promise.all([client.startTask(input), client.startTask(input)]);
  expect(calls.create).toBe(1);
  expect(calls.input).toBe(1);
});

test("stopping a delegated task uses the observed target turn", async () => {
  const { client, calls, deliveries } = setup();
  const input = { requestId: "task-stop-001", deviceId: "pc", projectId, prompt: "fixture task" };
  await client.startTask(input);
  expect(await client.interruptTask(input.requestId)).toMatchObject({ state: "interrupt_requested", threadId, turnId });
  expect(calls.interrupt).toBe(1);
  deliveries.get(`m_${input.requestId}`)!.state = "completed";
  deliveries.get(`m_${input.requestId}`)!.updatedAt++;
  await expect(client.interruptTask(input.requestId)).rejects.toThrow("没有可确认的运行中回合");
  expect(calls.interrupt).toBe(1);
});

test("newer target corrections replace terminal states while older responses cannot", () => {
  const store = new CollaborationStore(":memory:");
  cleanup.push(() => store.close());
  store.claim("task-terminal-001", "pc", projectId, "fixture task");
  store.observe("task-terminal-001", "interrupted", 100, { threadId, turnId });
  expect(store.observe("task-terminal-001", "completed", 200, { threadId, turnId }).state).toBe("completed");
  expect(store.observe("task-terminal-001", "interrupted", 100, { threadId, turnId }).state).toBe("completed");
  expect(store.update("task-terminal-001", "started", { threadId, turnId }).state).toBe("completed");
});

test("task status reflects a later correction from interrupted to completed", async () => {
  const { client, deliveries } = setup();
  const input = { requestId: "task-correction-001", deviceId: "pc", projectId, prompt: "fixture task" };
  await client.startTask(input);
  const delivery = deliveries.get(`m_${input.requestId}`)!;
  delivery.state = "interrupted"; delivery.updatedAt++;
  expect(await client.taskStatus(input.requestId)).toMatchObject({ state: "interrupted" });
  delivery.state = "completed"; delivery.updatedAt++;
  expect(await client.taskStatus(input.requestId)).toMatchObject({ state: "completed", result: "fixture result" });
});

test("live desktop status overrides a stale interrupted history, and an unavailable stream is uncertain", async () => {
  const { client, deliveries, setLiveState } = setup();
  const input = { requestId: "task-live-status-001", deviceId: "pc", projectId, prompt: "fixture task" };
  await client.startTask(input);
  const delivery = deliveries.get(`m_${input.requestId}`)!;
  delivery.state = "interrupted"; delivery.updatedAt++;
  setLiveState("inProgress");
  expect(await client.taskStatus(input.requestId)).toMatchObject({ state: "started", turnStatus: "inProgress", statusSource: "desktop-live" });
  setLiveState("completed");
  expect(await client.taskStatus(input.requestId)).toMatchObject({ state: "completed", turnStatus: "completed", statusSource: "desktop-live" });
  setLiveState(null);
  expect(await client.taskStatus(input.requestId)).toMatchObject({ state: "unknown", turnStatus: null, statusSource: "unconfirmed" });
});

test("an existing collaboration journal is migrated without losing tasks", () => {
  const root = mkdtempSync(join(tmpdir(), "argus-collaboration-migration-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "jobs.sqlite"), old = new Database(path);
  old.exec("CREATE TABLE collaboration_jobs (id TEXT PRIMARY KEY, deviceId TEXT NOT NULL, projectId TEXT NOT NULL, promptHash TEXT NOT NULL, state TEXT NOT NULL, threadId TEXT, turnId TEXT, note TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL)");
  old.query("INSERT INTO collaboration_jobs VALUES (?,?,?,?,?,?,?,?,?,?)").run("task-old-001", "pc", projectId, "hash", "interrupted", threadId, turnId, null, 1, 1);
  old.close();
  const store = new CollaborationStore(path);
  cleanup.push(() => store.close());
  expect(store.observe("task-old-001", "completed", 200, { threadId, turnId })).toMatchObject({ state: "completed", observedAt: 200 });
});

test("MCP exposes the collaboration tools without exposing bridge tokens", async () => {
  const { client } = setup();
  const server = createCollaborationMcpServer(client);
  const mcp = new Client({ name: "collaboration-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  cleanup.push(() => server.close(), () => mcp.close());
  const tools = await mcp.listTools();
  expect(tools.tools.map(tool => tool.name)).toContain("argus_start_task");
  const result = await mcp.callTool({ name: "argus_devices", arguments: {} });
  expect(JSON.stringify(result)).toContain("PC");
  expect(JSON.stringify(result)).not.toContain("fixture-token");
});

test("the bundled stdio server starts with a private gateway config", async () => {
  const root = mkdtempSync(join(tmpdir(), "argus-collaboration-stdio-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const { upstream } = setup();
  writeFileSync(join(root, "config.json"), JSON.stringify({ devices: [{ id: "pc", name: "PC", upstream }] }), { mode: 0o600 });
  const build = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/collaboration-mcp.ts")], outdir: root, target: "bun", naming: "collaboration-mcp.js" });
  expect(build.success).toBe(true);
  const childEnv: Record<string, string> = { PATH: process.env.PATH ?? "", ARGUS_GATEWAY_HOME: root };
  for (const key of ["SYSTEMROOT", "SystemRoot", "COMSPEC", "ComSpec", "TEMP", "TMP", "USERPROFILE", "PATHEXT"]) {
    if (process.env[key]) childEnv[key] = process.env[key]!;
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: ["run", join(root, "collaboration-mcp.js")], env: childEnv });
  const mcp = new Client({ name: "collaboration-stdio-test", version: "1" });
  await mcp.connect(transport);
  cleanup.push(() => mcp.close());
  expect((await mcp.listTools()).tools.map(tool => tool.name)).toContain("argus_start_task");
  const result = await mcp.callTool({ name: "argus_devices", arguments: {} });
  expect(JSON.stringify(result)).toContain("PC");
  expect(JSON.stringify(result)).not.toContain("fixture-token");
});
