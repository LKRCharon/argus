import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AlertHub, TelegramInteractiveBridge, type AlertRecord } from "../src/alert-hub";
import { CollaborationClient } from "../src/collaboration-client";
import { createCollaborationMcpServer } from "../src/collaboration-mcp";
import { CollaborationStore } from "../src/collaboration-store";
import { DeviceChannel, DeviceJournal } from "../src/device-channel";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const threadId = "11111111-1111-4111-8111-111111111111";
const turnId = "22222222-2222-4222-8222-222222222222";

test("AlertHub tracks approvals, enforces one-shot tokens, and forbids dismissing pending approvals", async () => {
  let now = 1_000_000;
  const hub = new AlertHub({ now: () => now, checkIntervalMs: 0 });
  cleanup.push(() => hub.close());

  const emitted: AlertRecord[] = [];
  const resolved: AlertRecord[] = [];
  hub.on("alert", a => emitted.push(a));
  hub.on("alert-resolved", a => resolved.push(a));

  hub.observeView(threadId, {
    title: "Refactor gateway",
    requests: [{
      id: 42,
      method: "item/commandExecution/requestApproval",
      reason: "Run test suite",
      command: "bun test",
      cwd: "/repo",
      actions: [
        { label: "允许本次", value: "accept" },
        { label: "拒绝", value: "decline" },
      ],
    }],
    turns: [],
  });

  expect(emitted).toHaveLength(1);
  expect(emitted[0].kind).toBe("approval_requested");
  expect(emitted[0].actions).toHaveLength(2);
  expect(hub.list({ unresolvedOnly: true }).pendingApprovals).toHaveLength(1);
  expect(() => hub.dismiss(emitted[0].id)).toThrow("待处理审批不能直接忽略");

  const calls: Array<unknown[]> = [];
  const acceptActionId = emitted[0].actions[0].actionId;
  const declineActionId = emitted[0].actions[1].actionId;

  const outcome = await hub.executeAction(acceptActionId, {
    approve: async (...args) => { calls.push(args); return { ok: true }; },
    interrupt: async () => ({}),
  });
  expect(outcome.ok).toBe(true);
  expect(outcome.resolution).toBe("允许本次");
  expect(calls).toEqual([[threadId, 42, "item/commandExecution/requestApproval", "accept"]]);
  expect(resolved).toHaveLength(1);

  // One-shot invariant: both the used token AND sibling token are invalidated.
  await expect(hub.executeAction(acceptActionId, { approve: async () => ({}), interrupt: async () => ({}) })).rejects.toThrow("已处理或已过期");
  await expect(hub.executeAction(declineActionId, { approve: async () => ({}), interrupt: async () => ({}) })).rejects.toThrow("已处理或已过期");
});

test("AlertHub detects stalled turns and emits completion/failure alerts", async () => {
  let now = 5_000_000;
  const hub = new AlertHub({ now: () => now, stallThresholdMs: 120_000, checkIntervalMs: 0 });
  cleanup.push(() => hub.close());

  hub.observeView(threadId, {
    title: "Long build",
    requests: [],
    turns: [{ id: turnId, status: "inProgress", messages: [{ type: "user", text: "build" }] }],
  });

  // Not stalled yet
  now += 60_000;
  expect(hub.checkStalls()).toHaveLength(0);

  // Exceeds threshold -> emits stall alert with interrupt action
  now += 70_000;
  const stalled = hub.checkStalls();
  expect(stalled).toHaveLength(1);
  expect(stalled[0].kind).toBe("turn_stalled");
  expect(stalled[0].actions[0].kind).toBe("interrupt");
  expect(hub.list().stalledTurns).toBe(1);

  // Duplicate check does not spam
  expect(hub.checkStalls()).toHaveLength(0);

  // Transition to completed resolves stall alert and records completion
  now += 5_000;
  hub.observeView(threadId, {
    title: "Long build",
    requests: [],
    turns: [{ id: turnId, status: "completed", messages: [{ type: "assistant", text: "Build succeeded!" }] }],
  });
  const list = hub.list({ unresolvedOnly: false });
  expect(list.unresolvedCount).toBe(0);
  expect(list.alerts.some(a => a.kind === "turn_completed" && a.detail.includes("Build succeeded!"))).toBe(true);
});

test("TelegramInteractiveBridge sends inline buttons, rejects unauthorized chats, and edits resolved messages", async () => {
  const hub = new AlertHub({ checkIntervalMs: 0 });
  cleanup.push(() => hub.close());

  const apiCalls: Array<{ method: string; body: any }> = [];
  const fakeFetch = (async (input: any, init?: any) => {
    const url = String(input);
    const method = url.split("/").at(-1)!;
    const body = JSON.parse(String(init?.body ?? "{}"));
    apiCalls.push({ method, body });
    if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: 777 } });
    return Response.json({ ok: true, result: true });
  }) as unknown as typeof fetch;

  const approved: unknown[] = [];
  const bridge = new TelegramInteractiveBridge({
    botToken: "123:test-token",
    chatId: "99999",
    deviceName: "MacStudio",
    hub,
    executor: {
      approve: async (tid, reqId, method, decision) => { approved.push({ tid, reqId, method, decision }); return { ok: true }; },
      interrupt: async () => ({}),
    },
    fetchImpl: fakeFetch,
  });
  cleanup.push(() => bridge.close());

  hub.observeView(threadId, {
    title: "Deploy check",
    requests: [{
      id: "req-9",
      method: "item/fileChange/requestApproval",
      reason: "Edit config",
      actions: [
        { label: "允许本次", value: "accept" },
        { label: "拒绝", value: "decline" },
      ],
    }],
    turns: [],
  });

  // Allow microtask queue to finish sendMessage
  await new Promise(r => setTimeout(r, 15));
  const sendCall = apiCalls.find(c => c.method === "sendMessage");
  expect(sendCall).toBeTruthy();
  expect(sendCall!.body.chat_id).toBe("99999");
  const buttons = sendCall!.body.reply_markup.inline_keyboard[0];
  expect(buttons).toHaveLength(2);
  expect(buttons[0].callback_data.length).toBeLessThanOrEqual(64);
  expect(buttons[0].callback_data).toStartWith("argus:");

  // 1. Unauthorized chat callback is rejected fail-closed!
  const unauth = await bridge.handleUpdate({
    update_id: 1,
    callback_query: {
      id: "cb-evil",
      from: { id: 12345 },
      message: { message_id: 777, chat: { id: 12345 } },
      data: buttons[0].callback_data,
    },
  });
  expect(unauth.authorized).toBe(false);
  expect(approved).toHaveLength(0);

  // 2. Authorized chat callback executes approval and edits message to clear inline keyboard!
  const auth = await bridge.handleUpdate({
    update_id: 2,
    callback_query: {
      id: "cb-good",
      from: { id: 99999 },
      message: { message_id: 777, chat: { id: 99999 } },
      data: buttons[0].callback_data,
    },
  });
  expect(auth).toEqual({ handled: true, authorized: true, resolution: "允许本次" });
  expect(approved).toEqual([{ tid: threadId, reqId: "req-9", method: "item/fileChange/requestApproval", decision: "accept" }]);

  await new Promise(r => setTimeout(r, 15));
  const editCall = apiCalls.find(c => c.method === "editMessageText");
  expect(editCall).toBeTruthy();
  expect(editCall!.body.message_id).toBe(777);
  expect(editCall!.body.text).toContain("✅ 允许本次");
  expect(editCall!.body.reply_markup.inline_keyboard).toEqual([]);
});

test("DeviceChannel enforces desktop.approve on desktop.alert.action and MCP argus_alerts aggregates devices", async () => {
  const journal = new DeviceJournal(":memory:");
  cleanup.push(() => journal.close());
  const channel = new DeviceChannel(
    "host-fp",
    "peer-fp",
    () => ["desktop.read"],
    { execute: async () => ({ ok: true }), release: async () => {} },
    journal,
  );
  cleanup.push(() => channel.close());
  const ready = await channel.handle({ kind: "device-hello", v: 1, nonce: "nonce-12345678", requester: "peer-fp", target: "host-fp" }) as any;

  // Read-only peer can read alerts, but CANNOT trigger desktop.alert.action.
  const okRead = await channel.handle({
    kind: "device-request",
    v: 1,
    requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    requester: "peer-fp",
    target: "host-fp",
    session: ready.session,
    deadlineAt: Date.now() + 5000,
    capability: "desktop.read",
    operation: "desktop.alerts",
    params: {},
  }) as any;
  expect(okRead.error).toBeUndefined();

  const deniedAction = await channel.handle({
    kind: "device-request",
    v: 1,
    requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    requester: "peer-fp",
    target: "host-fp",
    session: ready.session,
    deadlineAt: Date.now() + 5000,
    capability: "desktop.approve",
    operation: "desktop.alert.action",
    params: { actionId: "abcdef0123456789" },
  }) as any;
  expect(deniedAction.error).toContain("Capability");

  // MCP argus_alerts aggregates alerts across configured devices.
  const hub = new AlertHub({ checkIntervalMs: 0 });
  cleanup.push(() => hub.close());
  hub.recordEvent({ kind: "ipc_drift", severity: "critical", title: "IPC drift", detail: "v12 detected" });
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/api/alerts") return Response.json(hub.list({ unresolvedOnly: true }));
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  cleanup.push(() => srv.stop(true));

  const store = new CollaborationStore(":memory:");
  cleanup.push(() => store.close());
  const client = new CollaborationClient([{ id: "mac", name: "Mac", upstream: `http://127.0.0.1:${srv.port}` }], store);
  const server = createCollaborationMcpServer(client);
  const mcp = new Client({ name: "alerts-mcp-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await mcp.connect(ct);
  cleanup.push(() => server.close(), () => mcp.close());

  const res = await mcp.callTool({ name: "argus_alerts", arguments: {} });
  const parsed = JSON.parse((res.content as Array<{ text: string }>)[0].text);
  expect(parsed.devices).toHaveLength(1);
  expect(parsed.devices[0].unresolvedCount).toBe(1);
  expect(parsed.devices[0].alerts[0].kind).toBe("ipc_drift");
});
