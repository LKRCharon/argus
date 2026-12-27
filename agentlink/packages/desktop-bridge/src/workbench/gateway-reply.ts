import { identifier, object, parseJson, type Call, type ObjectMap, type Wire } from "./gateway-conversation";
import type { UsageReader } from "./gateway-usage";
import { Rejection } from "./gateway-wire";

const invalid = (): never => { throw new Rejection(502, "invalid_upstream_reply"); };
const string = (v: unknown): string => typeof v === "string" ? v : invalid();
type Pending = { id: string; name: string; args: string; initial?: ObjectMap };

// Only visible deltas are released early. Never let a truncated function
// call become executable, even when several calls are interleaved.
export class Reply {
  text = "";
  limited = false;
  private readonly calls = new Map<number, Pending>();
  private complete = false;
  private stop?: string;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private buffer = "";
  private data: string[] = [];
  private size = 0;
  private delta = "";

  constructor(private readonly wire: Wire, private readonly sse: boolean, readonly usage: UsageReader) {}

  private append(value: unknown) {
    const s = string(value);
    this.text += s;
    this.delta += s;
  }
  private set(index: number, call: Pending) {
    if (!Number.isSafeInteger(index) || index < 0 || index > 1024) invalid();
    this.calls.set(index, call);
  }
  private done(reason: string) {
    if (["max_tokens", "length", "MAX_TOKENS", "max_output_tokens", "model_context_window_exceeded"].includes(reason))
      this.limited = true;
    else if (!["stop", "end_turn", "stop_sequence", "tool_use", "tool_calls", "STOP", "completed"].includes(reason)) invalid();
    this.complete = true;
  }
  private chat(v: ObjectMap) {
    const c = v.choices?.[0];
    if (!c && v.usage) return;
    if (!c || v.choices.length !== 1 || (c.index ?? 0) !== 0) invalid();
    const d = object(c.delta ?? c.message ?? {});
    if (d.content != null) this.append(d.content);
    if (d.refusal) this.append(d.refusal);
    for (const [n, t] of (d.tool_calls ?? []).entries()) {
      const idx = t.index ?? n;
      const prev = this.calls.get(idx) ?? { id: "", name: "", args: "" };
      if (t.id && prev.id && t.id !== prev.id) invalid();
      this.set(idx, { id: string(t.id ?? prev.id), name: prev.name + string(t.function?.name ?? ""),
        args: prev.args + string(t.function?.arguments ?? "") });
    }
    if (c.finish_reason) this.done(c.finish_reason);
  }
  private claude(v: ObjectMap) {
    const block = (b: ObjectMap, i: number) => {
      if (b.type === "text") this.append(b.text);
      else if (b.type === "tool_use") this.set(i, { id: string(b.id), name: string(b.name), args: "", initial: object(b.input) });
      else if (b.type !== "thinking" && b.type !== "redacted_thinking") invalid();
    };
    if (v.type === "message" || (!this.sse && v.content)) {
      v.content.forEach(block);
      this.done(v.stop_reason);
    } else if (v.type === "content_block_start") block(v.content_block, v.index);
    else if (v.type === "content_block_delta") {
      if (v.delta.type === "text_delta") this.append(v.delta.text);
      if (v.delta.type === "input_json_delta") {
        const call = this.calls.get(v.index) ?? invalid();
        call.args += string(v.delta.partial_json);
      }
    } else if (v.type === "message_delta" && v.delta.stop_reason) this.stop = v.delta.stop_reason;
    else if (v.type === "message_stop") this.done(this.stop ?? invalid());
  }
  private responses(v: ObjectMap) {
    if (v.type === "response.output_text.delta" || v.type === "response.refusal.delta") this.append(v.delta);
    const item = (o: ObjectMap, index: number) => {
      if (o.type === "function_call")
        this.set(index, { id: string(o.call_id), name: string(o.name), args: string(o.arguments) });
      else if (o.type !== "message" && o.type !== "reasoning") invalid();
    };
    if (v.type === "response.output_item.done") item(v.item, v.output_index);
    if (v.type !== "response.completed" && v.type !== "response.incomplete" && this.sse) return;
    const r = object(this.sse ? v.response : v);
    let final = "";
    for (const [idx, o] of (r.output ?? []).entries()) {
      item(o, idx);
      if (o.type === "message") for (const part of o.content)
        final += string(part.type === "refusal" ? part.refusal : part.text);
    }
    if (final && !final.startsWith(this.text)) invalid();
    if (final) this.append(final.slice(this.text.length));
    this.done(r.status === "incomplete" ? r.incomplete_details?.reason : r.status);
  }
  private google(v: ObjectMap) {
    const candidate = v.candidates?.[0];
    if (!candidate && v.usageMetadata && !v.promptFeedback?.blockReason) return;
    if (!candidate || v.candidates.length !== 1) invalid();
    for (const p of candidate.content?.parts ?? []) {
      if (p.thought) continue;
      if (p.text != null) this.append(p.text);
      else if (p.functionCall) {
        const fn = p.functionCall;
        this.set(this.calls.size, { id: string(fn.id ?? identifier()), name: string(fn.name), args: JSON.stringify(object(fn.args ?? {})) });
      } else invalid();
    }
    if (candidate.finishReason) this.done(candidate.finishReason);
  }
  private parse(raw: string) {
    if (!raw.trim() || raw.trim() === "[DONE]") return;
    const v = object(parseJson(raw));
    this.usage.observe(v);
    if (this.usage.failed) invalid();
    switch (this.wire) {
      case "responses": return this.responses(v);
      case "anthropic": return this.claude(v);
      case "chat": return this.chat(v);
      case "genai": return this.google(v);
    }
  }
  private line(s: string) {
    if (s === "" && this.data.length) {
      this.parse(this.data.join("\n"));
      this.data = [];
    } else if (s.startsWith("data:")) this.data.push(s.slice(5).replace(/^ /, ""));
  }
  push(chunk: Uint8Array) {
    this.size += chunk.byteLength;
    if (this.size > 32 * 1024 * 1024) throw new Rejection(502, "translated_reply_too_large");
    this.buffer += this.decoder.decode(chunk, { stream: true });
    this.delta = "";
    if (this.sse) {
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop()!;
      for (const s of lines) this.line(s.replace(/\r$/, ""));
    }
    return this.delta;
  }
  finish(tools: Set<string>): { calls: Call[]; tail: string } {
    this.delta = "";
    this.buffer += this.decoder.decode();
    if (this.sse) {
      this.line(this.buffer.replace(/\r$/, ""));
      this.line("");
    } else this.parse(this.buffer);
    if (!this.complete || (!this.text && !this.calls.size) || (this.limited && this.calls.size)) invalid();
    const used = new Set<string>();
    const calls: Call[] = [];
    for (const [, v] of [...this.calls].sort(([a], [b]) => a - b)) {
      if (!tools.has(v.name) || !v.id || used.has(v.id)) invalid();
      used.add(v.id);
      const args = v.args || (v.initial ? JSON.stringify(v.initial) : invalid());
      object(parseJson(args));
      calls.push({ kind: "call", name: v.name, id: v.id, args });
    }
    return { calls, tail: this.delta };
  }
}
