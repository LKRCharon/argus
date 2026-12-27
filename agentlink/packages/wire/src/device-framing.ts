// Each chunk is independently authenticated. Bounded assembly prevents a peer
// from turning a large history reply into unbounded browser memory growth.
export const DEVICE_REPLY_LIMIT = 8 * 1024 * 1024;
// Worst case JSON escaping expands one UTF-16 unit to six ASCII bytes.
const CHUNK = 16000;
export function frameDeviceReply(payload: unknown): unknown[] {
  const text = JSON.stringify(payload);
  if (new TextEncoder().encode(text).length > DEVICE_REPLY_LIMIT) throw new Error("Device reply exceeds 8 MiB; narrow history query");
  if (text.length <= CHUNK) return [payload];
  const envelope = payload as { requestId?: string; eventId?: string; session?: string };
  const id = envelope.requestId ?? envelope.eventId;
  if (!id || !envelope.session) throw new Error("Unbound large reply");
  const total = Math.ceil(text.length / CHUNK);
  return Array.from({ length: total }, (_, index) => ({ kind: "device-chunk", requestId: id, session: envelope.session, index, total, text: text.slice(index * CHUNK, (index + 1) * CHUNK) }));
}
export class DeviceReplyAssembler {
  private entries = new Map<string, { at: number; parts: string[]; next: number; bytes: number }>();
  clear() { this.entries.clear(); }
  accept(frame: any): any | undefined {
    const now = Date.now();
    for (const [key, value] of this.entries) if (now - value.at > 10000) this.entries.delete(key);
    if (typeof frame.requestId !== "string" || typeof frame.session !== "string" || !Number.isInteger(frame.total) || frame.total < 1 || frame.total > 525 || !Number.isInteger(frame.index) || frame.index < 0 || frame.index >= frame.total || typeof frame.text !== "string" || frame.text.length > CHUNK) throw new Error("Invalid reply chunk");
    const key = frame.session + ":" + frame.requestId;
    if (frame.index === 0) {
      if (this.entries.size >= 8 || this.entries.has(key)) throw new Error("Chunk assembly busy");
      this.entries.set(key, { at: now, parts: new Array(frame.total), next: 0, bytes: 0 });
    }
    const entry = this.entries.get(key);
    if (!entry || entry.next !== frame.index || entry.parts.length !== frame.total) { this.entries.delete(key); throw new Error("Reply chunk order mismatch"); }
    entry.bytes += new TextEncoder().encode(frame.text).length;
    if (entry.bytes > DEVICE_REPLY_LIMIT) { this.entries.delete(key); throw new Error("Reply too large"); }
    entry.parts[entry.next++] = frame.text;
    if (entry.next !== frame.total) return;
    this.entries.delete(key);
    const result = JSON.parse(entry.parts.join(""));
    const isReply = result.kind === "device-reply" && result.requestId === frame.requestId;
    const isEvent = result.kind === "device-event" && result.eventId === frame.requestId;
    if ((!isReply && !isEvent) || result.session !== frame.session) throw new Error("Reply binding mismatch");
    return result;
  }
}
