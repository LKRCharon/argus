import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { capabilityFor, DeviceRequestSchema, deviceOperations, stableStringify, type DeviceCapability, type DeviceEvent, type DeviceOperation, type DeviceReply } from "@agentlink/wire";

export interface DeviceContext {
  peer: string;
  session: string;
  requestId: string;
  deadlineAt: number;
  check: () => void;
  emit?: (capability: DeviceCapability, event: Record<string, unknown>) => void;
}
export interface DeviceAdapter {
  execute(operation: DeviceOperation, params: any, context: DeviceContext): Promise<unknown>;
  release(session: string): Promise<void>;
}
const mutations = new Set<DeviceOperation>(["desktop.create", "desktop.input", "desktop.interrupt", "desktop.approval", "desktop.alert.action", "desktop.select", "agents.start", "agents.input", "agents.interrupt", "view.acquire", "view.input", "view.release"]);

/** Durable at-most-once dispatch. Unknown means query/check the original App,
 * never execute again. Entries are intentionally not evicted while IDs may replay. */
export class DeviceJournal {
  private db: Database;
  constructor(path: string) {
    this.db = new Database(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS device_requests(peer TEXT,id TEXT,hash TEXT,state TEXT,result TEXT,PRIMARY KEY(peer,id))");
    this.db.exec("UPDATE device_requests SET state='unknown' WHERE state='dispatching'");
  }
  claim(peer: string, id: string, operation: string, params: unknown) {
    const hash = createHash("sha256").update(stableStringify({ operation, params })).digest("hex");
    const fresh = this.db.query("INSERT OR IGNORE INTO device_requests VALUES (?,?,?,'dispatching',NULL)").run(peer, id, hash).changes === 1;
    const row = this.db.query("SELECT hash,state,result FROM device_requests WHERE peer=? AND id=?").get(peer, id) as { hash: string; state: string; result: string | null };
    if (row.hash !== hash) throw new Error("Request ID payload conflict");
    return { fresh, result: row.result ? JSON.parse(row.result) : { state: row.state } };
  }
  finish(peer: string, id: string, result: unknown, unknown = false) {
    this.db.query("UPDATE device_requests SET state=?,result=? WHERE peer=? AND id=?").run(unknown ? "unknown" : "done", JSON.stringify(result ?? null), peer, id);
  }
  close() { this.db.close(); }
}

/** One instance per paired device channel, sharing the local adapter and journal. */
export class DeviceChannel {
  private session = "";
  private closed = false;
  get connected(): boolean { return !!this.session && !this.closed && this.now() < this.expires; }
  private expires = 0;
  private active = 0;
  private timer: ReturnType<typeof setInterval>;
  private eventSink?: (event: DeviceEvent) => void;
  constructor(readonly target: string, readonly peer: string, private grants: () => readonly DeviceCapability[], private adapter: DeviceAdapter, private journal: DeviceJournal, private now = Date.now) {
    this.timer = setInterval(() => { if (this.session && this.now() >= this.expires) void this.disconnect(); }, 1000);
    this.timer.unref();
  }
  setEventSink(sink?: (event: DeviceEvent) => void) { this.eventSink = sink; }
  emitEvent(session: string, capability: DeviceCapability, event: Record<string, unknown>) {
    if (!this.eventSink || !session || session !== this.session) return;
    if (this.now() >= this.expires) { void this.disconnect(); return; }
    if (!this.grants().includes(capability)) { void this.adapter.release(session); return; }
    this.eventSink({ kind: "device-event", eventId: randomUUID(), session, event });
  }
  async disconnect() {
    const old = this.session; this.session = ""; this.expires = 0;
    if (old) await this.adapter.release(old);
  }
  async close() { this.closed = true; clearInterval(this.timer); this.eventSink = undefined; await this.disconnect(); }
  async handle(raw: any): Promise<unknown> {
    if (this.closed) throw new Error("Device channel closed");
    if (raw?.kind === "device-hello") {
      if (raw.v !== 1 || raw.requester !== this.peer || raw.target !== this.target || typeof raw.nonce !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/.test(raw.nonce)) throw new Error("Invalid device hello");
      await this.disconnect();
      const capabilities = this.grants();
      if (this.closed || !capabilities.length) throw new Error("Device capabilities not granted");
      this.session = randomUUID(); this.expires = this.now() + 15000;
      return { kind: "device-ready", v: 1, nonce: raw.nonce, requester: this.peer, target: this.target, session: this.session, capabilities };
    }
    const request = DeviceRequestSchema.parse(raw);
    const reply: DeviceReply = { kind: "device-reply", requestId: request.requestId, session: request.session };
    let claimed = false;
    try {
      const check = () => {
        const now = this.now();
        if (request.requester !== this.peer || request.target !== this.target) throw new Error("Device binding mismatch");
        if (!this.session || request.session !== this.session || now >= this.expires) throw new Error("Connection generation expired");
        if (request.deadlineAt <= now || request.deadlineAt > now + 30000) throw new Error("Command expired or invalid deadline");
        if ((request.operation !== "device.ping" && request.capability !== capabilityFor(request.operation)) || !this.grants().includes(request.capability)) throw new Error("Capability denied or revoked");
      };
      check();
      const params = deviceOperations[request.operation].parse(request.params);
      if (this.active >= 8) throw new Error("Device busy; no command queued");
      this.expires = this.now() + 15000;
      if (mutations.has(request.operation)) {
        const claim = this.journal.claim(this.peer, request.requestId, request.operation, params);
        if (!claim.fresh) { reply.result = claim.result; return reply; }
        claimed = true;
      }
      this.active++;
      const currentSession = this.session;
      try {
        reply.result = request.operation === "device.ping" ? { ok: true } : await this.adapter.execute(request.operation, params, {
          peer: this.peer,
          session: currentSession,
          requestId: request.requestId,
          deadlineAt: request.deadlineAt,
          check,
          emit: (capability, event) => this.emitEvent(currentSession, capability, event),
        });
        if (claimed) this.journal.finish(this.peer, request.requestId, reply.result);
      } finally { this.active--; }
    } catch (error) {
      reply.error = error instanceof Error ? error.message : "Device operation failed";
      if (claimed) this.journal.finish(this.peer, request.requestId, { state: "unknown", error: reply.error }, true);
    }
    return reply;
  }
}
