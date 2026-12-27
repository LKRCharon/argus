import { randomUUID } from "node:crypto";
import type { DeviceOperation } from "@agentlink/wire";
import type { DeviceAdapter, DeviceContext } from "./device-channel";

type WindowLease = { id: string; session: string; windowId: number; generation: number };

/** Fixed local AppView capability adapter, never an HTTP proxy. One controller
 * owns window selection. Observers bind only the already-selected window and
 * never call a native mutation. Reads have at most one frame in flight. */
export class AppViewDeviceAdapter implements DeviceAdapter {
  private lease?: WindowLease;
  private observers = new Map<string, WindowLease>();
  private busy = false;
  private frameBusy = false;
  private readonly base = "http://127.0.0.1:18942";
  constructor(private request: typeof fetch = fetch) {}
  private async json(path: string, body?: unknown, deadlineAt = Date.now() + 3000): Promise<any> {
    const remaining = () => { const ms = deadlineAt - Date.now(); if (ms <= 0) throw new Error("AppView deadline expired"); return Math.min(ms, 3000); };
    let token = "";
    if (body) {
      const session = await this.request(this.base + "/api/session", { redirect: "error", signal: AbortSignal.timeout(remaining()) });
      if (!session.ok) throw new Error("AppView unavailable");
      token = (await session.json() as any).token;
    }
    const response = await this.request(this.base + path, { redirect: "error", signal: AbortSignal.timeout(remaining()), ...(body ? { method: "POST", headers: { Origin: this.base, "Content-Type": "application/json", "X-Argus-Token": token }, body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw new Error(`AppView ${response.status}; check local permissions/window`);
    return response.json();
  }
  async release(session: string) {
    this.observers.delete(session);
    if (this.lease?.session !== session) return;
    const lease = this.lease; this.lease = undefined;
    await this.json("/api/release", { expectedWindowId: lease.windowId, expectedGeneration: lease.generation, deadlineAt: Date.now() + 2000 }).catch(() => {});
  }
  async execute(op: DeviceOperation, p: any, context: DeviceContext): Promise<unknown> {
    context.check();
    if (op === "view.status") return this.json("/api/status");
    if (op === "view.windows") return this.json("/api/windows");
    if (op === "view.observe") {
      const status = await this.json("/api/status", undefined, context.deadlineAt);
      context.check();
      if (status.unifiedProtocol !== 1) throw new Error("AppView requires unified protocol build");
      if (!Number.isInteger(status.selectedWindowId) || status.selectedWindowId < 0 || !Number.isInteger(status.windowGeneration) || status.windowGeneration < 0) throw new Error("No selected window to observe");
      const observer = { id: randomUUID(), session: context.session, windowId: status.selectedWindowId, generation: status.windowGeneration };
      this.observers.set(context.session, observer);
      return { lease: observer.id, windowId: observer.windowId, generation: observer.generation };
    }
    if (op === "view.unobserve") {
      const observer = this.observers.get(context.session);
      if (!observer || observer.id !== p.lease || observer.windowId !== p.windowId) throw new Error("Window observation lease mismatch");
      this.observers.delete(context.session);
      return { ok: true };
    }
    if (op === "view.acquire") {
      if (this.busy || this.lease) throw new Error("Window control already leased");
      this.busy = true;
      try {
        const status = await this.json("/api/status");
        if (status.unifiedProtocol !== 1) throw new Error("AppView requires unified protocol build");
        context.check();
        await this.json("/api/select", { windowId: p.windowId, deadlineAt: context.deadlineAt }, context.deadlineAt);
        const selected = await this.json("/api/status");
        context.check();
        if (selected.selectedWindowId !== p.windowId || !Number.isInteger(selected.windowGeneration)) throw new Error("Window changed during acquire");
        this.lease = { id: randomUUID(), session: context.session, windowId: p.windowId, generation: selected.windowGeneration };
        return { lease: this.lease.id, windowId: p.windowId, generation: selected.windowGeneration };
      } finally { this.busy = false; }
    }
    const observer = this.observers.get(context.session);
    const lease = op === "view.frame" && observer?.id === p.lease ? observer : this.lease;
    if (!lease || lease.session !== context.session || lease.id !== p.lease || lease.windowId !== p.windowId) throw new Error("Window lease mismatch");
    if (op === "view.release") { await this.release(context.session); return { ok: true }; }
    if (op === "view.frame") {
      if (this.frameBusy) throw new Error("Frame already in flight");
      this.frameBusy = true;
      try {
        const checkLease = async () => {
          const status = await this.json("/api/status", undefined, context.deadlineAt);
          context.check();
          if (lease !== this.lease && lease !== this.observers.get(context.session)) throw new Error("Window lease expired");
          if (status.selectedWindowId !== lease.windowId || status.windowGeneration !== lease.generation) throw new Error("Window generation changed; observe or acquire again");
        };
        await checkLease();
        const response = await this.request(this.base + "/frame.jpg", { headers: { "X-Argus-Window": String(lease.windowId), "X-Argus-Generation": String(lease.generation), "X-Argus-Frame-Budget": "140000" }, redirect: "error", signal: AbortSignal.timeout(Math.max(1, Math.min(2000, context.deadlineAt - Date.now()))) });
        if (!response.ok) throw new Error("Frame unavailable");
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length > 140000) throw new Error("Frame exceeds device channel budget");
        await checkLease();
        return { mime: "image/jpeg", data: Buffer.from(bytes).toString("base64"), windowId: lease.windowId, generation: lease.generation };
      } finally { this.frameBusy = false; }
    }
    if (op !== "view.input") throw new Error("Unsupported view capability");
    if (this.busy) throw new Error("View input busy; not queued");
    this.busy = true;
    try {
      context.check();
      return await this.json("/api/input", { ...p.input, expectedWindowId: lease.windowId, expectedGeneration: lease.generation, deadlineAt: context.deadlineAt }, context.deadlineAt);
    } finally { this.busy = false; }
  }
}
