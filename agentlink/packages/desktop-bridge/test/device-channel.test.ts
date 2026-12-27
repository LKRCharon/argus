import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DeviceChannel, DeviceJournal, type DeviceAdapter } from "../src/device-channel";
import { capabilityFor, type DeviceCapability, type DeviceOperation } from "@agentlink/wire";
import { DesktopIpc } from "../src/ipc";
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture(adapter?: DeviceAdapter) {
  let now = Date.now(), calls = 0;
  const grants: DeviceCapability[] = ["desktop.read", "desktop.control", "desktop.approve", "view.control", "view.read"];
  const journal = new DeviceJournal(":memory:"); cleanup.push(() => journal.close());
  const channel = new DeviceChannel("host", "peer", () => grants, adapter ?? { async execute() { calls++; return { ok: true }; }, async release() {} }, journal, () => now);
  cleanup.push(() => channel.close());
  const hello = () => channel.handle({ kind: "device-hello", v: 1, nonce: randomUUID(), requester: "peer", target: "host" }) as Promise<any>;
  const ready = await hello();
  const request = (operation: DeviceOperation = "desktop.input", params: any = { threadId: randomUUID(), clientMessageId: "message_123", text: "fixture", mode: "send" }) => ({ kind: "device-request", v: 1, requestId: randomUUID(), requester: "peer", target: "host", session: ready.session, capability: capabilityFor(operation), operation, params, deadlineAt: now + 5000 });
  return { channel, hello, request, grants, calls: () => calls, advance: (ms: number) => { now += ms; } };
}
test("first-arrival expiry and binding reject without dispatch", async () => {
  const f = await fixture(), request = f.request();
  for (const patch of [{ requester: "other" }, { target: "other" }, { session: randomUUID() }, { capability: "desktop.read" }, { deadlineAt: 1 }, { deadlineAt: Date.now() + 90000 }]) {
    expect((await f.channel.handle({ ...request, ...patch }) as any).error).toBeString();
  }
  f.advance(5001);
  expect((await f.channel.handle(request) as any).error).toContain("expired");
  expect(f.calls()).toBe(0);
});
test("duplicate mutations dispatch once, payload reuse rejected, grants revoked live", async () => {
  const f = await fixture(), request = f.request();
  const responses = await Promise.all([f.channel.handle(request), f.channel.handle(request)]);
  expect(f.calls()).toBe(1); expect(responses).toHaveLength(2);
  expect((await f.channel.handle({ ...request, params: { ...request.params, text: "different" } }) as any).error).toContain("conflict");
  f.grants.splice(0);
  expect((await f.channel.handle(f.request()) as any).error).toContain("revoked");
});
test("reconnect invalidates buffered commands and releases old session", async () => {
  const released: string[] = [];
  const f = await fixture({ async execute() { throw new Error("must not dispatch"); }, async release(session) { released.push(session); } });
  const request = f.request(); await f.hello();
  expect(released).toContain(request.session);
  expect((await f.channel.handle(request) as any).error).toContain("generation");
});
test("deadline is checked again after asynchronous preflight", async () => {
  let sideEffects = 0, advance: () => void = () => {};
  const f = await fixture({ async execute(_op, _p, context) { advance(); context.check(); sideEffects++; }, async release() {} });
  advance = () => f.advance(6000);
  expect((await f.channel.handle(f.request()) as any).error).toContain("expired");
  expect(sideEffects).toBe(0);
});
test("crash journal persists unknown; restart never claims a second dispatch", () => {
  const dir = mkdtempSync(join(tmpdir(), "argus-journal-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "requests.sqlite");
  let journal = new DeviceJournal(path);
  expect(journal.claim("peer", "request", "desktop.input", { text: "hello" }).fresh).toBe(true);
  journal.close(); journal = new DeviceJournal(path); cleanup.push(() => journal.close());
  expect(journal.claim("peer", "request", "desktop.input", { text: "hello" })).toEqual({ fresh: false, result: { state: "unknown" } });
  expect(journal.claim("another-peer", "request", "desktop.input", { text: "hello" }).fresh).toBe(true);
});
test("unknown operations and arbitrary HTTP fields fail closed", async () => {
  const f = await fixture();
  await expect(f.channel.handle({ ...f.request(), operation: "http.proxy" })).rejects.toThrow();
  expect((await f.channel.handle({ ...f.request(), params: { url: "http://private/" } }) as any).error).toBeString();
  expect(f.calls()).toBe(0);
});

test("IPC rechecks authorization after awaiting readiness, before write", async () => {
  const ipc = new DesktopIpc("/nonexistent-fixture");
  let allowed = true, writes = 0;
  (ipc as any).ready = async () => { await Promise.resolve(); allowed = false; };
  (ipc as any).sendRequest = () => { writes++; return Promise.resolve({}); };
  await expect(ipc.request("thread-follower-interrupt-turn", {}, { beforeSend() { if (!allowed) throw new Error("revoked during ready"); } })).rejects.toThrow("revoked");
  expect(writes).toBe(0);
});

test("view-only capability can renew session without desktop.read", async () => {
  const f = await fixture(); f.grants.splice(0, f.grants.length, "view.read");
  const request = { ...f.request("device.ping", {}), capability: "view.read" };
  expect((await f.channel.handle(request) as any).result).toEqual({ ok: true });
  expect(f.calls()).toBe(0);
});
