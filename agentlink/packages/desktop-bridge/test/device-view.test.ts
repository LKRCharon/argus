import { afterEach, expect, test } from "bun:test";
import { AppViewDeviceAdapter } from "../src/device-view";
import { randomUUID } from "node:crypto";
import { DeviceChannel, DeviceJournal, type DeviceContext } from "../src/device-channel";
import { capabilityFor, type DeviceCapability, type DeviceOperation, type DeviceReply } from "@agentlink/wire";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

// A synthetic 1x1 JPEG; all HTTP is injected, no listener or native App is used.
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwC2AAB//9k=", "base64");

function appViewFixture() {
  const status = { unifiedProtocol: 1, selectedWindowId: 10 as number | null, windowGeneration: 2 };
  const calls: { path: string; method: string; headers: Headers; body?: any }[] = [];
  let onFrame: (() => void | Promise<void>) | undefined, onStatus: (() => void | Promise<void>) | undefined;
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url));
    expect(parsed.origin).toBe("http://127.0.0.1:18942");
    const call = { path: parsed.pathname, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    if (call.path === "/api/status") { await onStatus?.(); return Response.json(status); }
    if (call.path === "/frame.jpg") {
      await onFrame?.();
      if (call.headers.get("X-Argus-Window") !== String(status.selectedWindowId) || call.headers.get("X-Argus-Generation") !== String(status.windowGeneration)) return new Response("window changed", { status: 409 });
      return new Response(jpeg, { headers: { "Content-Type": "image/jpeg" } });
    }
    if (call.path === "/api/session") return Response.json({ token: "fixture-only" });
    if (call.path === "/api/select") { status.selectedWindowId = call.body.windowId; status.windowGeneration++; return Response.json({ ok: true }); }
    if (["/api/input", "/api/release"].includes(call.path)) {
      expect(call.body.expectedWindowId).toBe(status.selectedWindowId);
      expect(call.body.expectedGeneration).toBe(status.windowGeneration);
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fixture request: ${call.path}`);
  }) as typeof fetch;
  const adapter = new AppViewDeviceAdapter(request);
  const journal = new DeviceJournal(":memory:"); cleanup.push(() => journal.close());
  let now = Date.now();
  const connect = async (grants: DeviceCapability[] = ["view.read"]) => {
    const peer = randomUUID();
    const channel = new DeviceChannel("fixture-host", peer, () => grants, adapter, journal, () => now);
    cleanup.push(() => channel.close());
    const hello = () => channel.handle({ kind: "device-hello", v: 1, nonce: randomUUID(), requester: peer, target: "fixture-host" }) as Promise<{ session: string }>;
    let session = (await hello()).session;
    const call = (operation: DeviceOperation, params: any = {}, patch: Record<string, unknown> = {}) => channel.handle({ kind: "device-request", v: 1, requestId: randomUUID(), requester: peer, target: "fixture-host", session, deadlineAt: now + 5000, capability: capabilityFor(operation), operation, params, ...patch }) as Promise<DeviceReply>;
    return { channel, grants, call, reconnect: async () => { session = (await hello()).session; } };
  };
  return { adapter, status, calls, connect, advance: (ms: number) => { now += ms; }, onFrame: (callback: typeof onFrame) => { onFrame = callback; }, onStatus: (callback: typeof onStatus) => { onStatus = callback; } };
}

test("DeviceChannel + AppView: view.read observes one JPEG using fixed GETs and denies selection, input and control release", async () => {
  const f = appViewFixture(), reader = await f.connect();
  const observed = await reader.call("view.observe");
  expect(observed.error).toBeUndefined();
  const binding = observed.result as any;
  expect(binding).toMatchObject({ windowId: 10, generation: 2 });
  const params = { lease: binding.lease, windowId: binding.windowId };
  const frame = await reader.call("view.frame", params);
  expect(frame.error).toBeUndefined();
  expect(frame.result).toEqual({ mime: "image/jpeg", data: jpeg.toString("base64"), windowId: 10, generation: 2 });
  const frameCall = f.calls.find(call => call.path === "/frame.jpg")!;
  expect(frameCall.headers.get("X-Argus-Frame-Budget")).toBe("140000");
  const count = f.calls.length;
  for (const [op, p] of [["view.windows", {}], ["view.acquire", { windowId: 20 }], ["view.input", { ...params, input: { kind: "text", text: "denied" } }], ["view.release", params]] as const) {
    expect((await reader.call(op, p)).error).toContain("Capability denied");
    expect((await reader.call(op, p, { capability: "view.read" })).error).toContain("Capability denied");
  }
  expect((await reader.call("view.observe", { windowId: 20 })).error).toBeString();
  expect(f.calls).toHaveLength(count);
  expect((await reader.call("view.unobserve", params)).result).toEqual({ ok: true });
  expect((await reader.call("view.frame", params)).error).toContain("lease");
  await reader.channel.disconnect();
  expect(f.calls.every(call => call.method === "GET" && ["/api/status", "/frame.jpg"].includes(call.path))).toBe(true);
});

test("observers coexist with controller; observation IDs never authorize control, even after a control grant", async () => {
  const f = appViewFixture(), controller = await f.connect(["view.read", "view.control"]);
  const control = (await controller.call("view.acquire", { windowId: 12 })).result as any;
  const cp = { lease: control.lease, windowId: control.windowId };
  const a = await f.connect(), b = await f.connect();
  const observation = (await a.call("view.observe")).result as any;
  const ap = { lease: observation.lease, windowId: observation.windowId };
  const bp = (await b.call("view.observe")).result as any;
  expect((await a.call("view.frame", ap)).error).toBeUndefined();
  expect((await b.call("view.frame", ap)).error).toContain("lease");
  expect((await a.call("view.frame", cp)).error).toContain("lease");
  a.grants.push("view.control");
  expect((await a.call("view.acquire", { windowId: 20 })).error).toContain("leased");
  expect((await a.call("view.input", { ...ap, input: { kind: "text", text: "denied" } })).error).toContain("lease");
  expect((await a.call("view.release", ap)).error).toContain("lease");
  await a.channel.disconnect();
  await b.call("view.unobserve", { lease: bp.lease, windowId: bp.windowId });
  await b.channel.close();
  expect(f.calls.filter(call => call.path === "/api/release")).toHaveLength(0);
  expect(f.calls.filter(call => call.path === "/api/select")).toHaveLength(1);
  expect((await controller.call("view.frame", cp)).result).toMatchObject({ data: jpeg.toString("base64") });
  expect((await controller.call("view.input", { ...cp, input: { kind: "text", text: "controller" } })).result).toEqual({ ok: true });
  expect((await controller.call("view.release", cp)).result).toEqual({ ok: true });
  expect(f.calls.filter(call => call.path === "/api/release")).toHaveLength(1);
  expect((await controller.call("view.acquire", { windowId: 20 })).error).toBeUndefined();
});

test("observing does not reserve window selection and generation changes require a new observation", async () => {
  const f = appViewFixture(), reader = await f.connect();
  const old = (await reader.call("view.observe")).result as any;
  const p = { lease: old.lease, windowId: old.windowId };
  expect((await reader.call("view.frame", { ...p, windowId: 99 })).error).toContain("lease");
  const controller = await f.connect(["view.read", "view.control"]);
  expect((await controller.call("view.acquire", { windowId: 20 })).error).toBeUndefined();
  expect((await reader.call("view.frame", p)).error).toContain("generation changed");
  expect(f.calls.filter(call => call.path === "/frame.jpg")).toHaveLength(0);
  const next = (await reader.call("view.observe")).result as any;
  expect(next).toMatchObject({ windowId: 20, generation: 3 });
  expect((await reader.call("view.frame", p)).error).toContain("lease");
  f.status.windowGeneration++; // Same window ID must not revive the old capture.
  expect((await reader.call("view.frame", { lease: next.lease, windowId: 20 })).error).toContain("generation changed");
});

test("observation rejects missing selection/old native protocol and in-flight grant, deadline or session changes", async () => {
  const f = appViewFixture(), reader = await f.connect();
  f.status.selectedWindowId = null;
  expect((await reader.call("view.observe")).error).toContain("No selected window");
  f.status.selectedWindowId = 10; f.status.unifiedProtocol = 0;
  expect((await reader.call("view.observe")).error).toContain("unified protocol");
  f.status.unifiedProtocol = 1;
  const observe = async () => { const r = (await reader.call("view.observe")).result as any; return { lease: r.lease, windowId: r.windowId }; };
  let p = await observe();
  f.onFrame(() => { reader.grants.splice(0); });
  expect((await reader.call("view.frame", p)).error).toContain("revoked");
  reader.grants.push("view.read"); f.onFrame(undefined);
  await reader.reconnect();
  expect((await reader.call("view.frame", p)).error).toContain("lease");
  p = await observe(); f.onFrame(() => reader.channel.disconnect());
  expect((await reader.call("view.frame", p)).error).toContain("expired");
  await reader.reconnect(); f.onFrame(undefined);
  p = await observe(); f.onFrame(() => { f.advance(6000); });
  expect((await reader.call("view.frame", p)).error).toContain("expired");
  f.onFrame(undefined); f.onStatus(() => reader.channel.disconnect());
  expect((await reader.call("view.observe")).error).toContain("expired");
  expect(f.calls.every(call => call.method === "GET")).toBe(true);
});

test("frame cannot escape an observation released while the response is in flight", async () => {
  const f = appViewFixture(), reader = await f.connect();
  const r = (await reader.call("view.observe")).result as any, p = { lease: r.lease, windowId: r.windowId };
  f.onFrame(async () => { expect((await reader.call("view.unobserve", p)).error).toBeUndefined(); });
  expect((await reader.call("view.frame", p)).error).toContain("lease expired");
  expect(f.calls.every(call => call.method === "GET")).toBe(true);
});

test("frame GET and post-read checks reject selection changes and an expired connection", async () => {
  const f = appViewFixture(), reader = await f.connect();
  const r = (await reader.call("view.observe")).result as any, p = { lease: r.lease, windowId: r.windowId };
  f.onFrame(() => { f.status.windowGeneration++; });
  expect((await reader.call("view.frame", p)).error).toContain("Frame unavailable");
  f.onFrame(undefined); f.status.windowGeneration = 2;
  let statuses = 0;
  f.onStatus(() => { if (++statuses === 2) f.status.windowGeneration++; });
  expect((await reader.call("view.frame", p)).error).toContain("generation changed");
  f.onStatus(undefined); f.advance(15001);
  expect((await reader.call("view.frame", p)).error).toContain("Connection generation expired");
  expect(f.calls.every(call => call.method === "GET")).toBe(true);
});

test("window lease rejects other session and release emits key cleanup", async () => {
  const writes: { path: string; body: any }[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (init?.body) writes.push({ path, body: JSON.parse(String(init.body)) });
    return Response.json(path === "/api/session" ? { token: "fixture" } : path === "/api/status" ? { unifiedProtocol: 1, selectedWindowId: 10, windowGeneration: 2 } : { ok: true });
  }) as typeof fetch;
  const view = new AppViewDeviceAdapter(request);
  const context: DeviceContext = { peer: "peer", session: randomUUID(), requestId: randomUUID(), deadlineAt: Date.now() + 5000, check() {} };
  const lease = await view.execute("view.acquire", { windowId: 10 }, context) as any;
  await expect(view.execute("view.acquire", { windowId: 11 }, context)).rejects.toThrow("leased");
  const p = { lease: lease.lease, windowId: 10, input: { kind: "text", text: "fixture" } };
  await expect(view.execute("view.input", p, { ...context, session: randomUUID() })).rejects.toThrow("lease");
  await view.execute("view.input", p, context);
  expect(writes.at(-1)?.body.expectedGeneration).toBe(2);
  await view.release(context.session);
  expect(writes.at(-1)?.path).toBe("/api/release");
  await expect(view.execute("view.input", p, context)).rejects.toThrow("lease");
});
