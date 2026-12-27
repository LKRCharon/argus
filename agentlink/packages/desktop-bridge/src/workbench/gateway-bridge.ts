import { randomUUID } from "node:crypto";
import type { Profile, Binding } from "./schema";
import { decodeConversation, encodeConversation, object, parseJson, reject, type Call, type ObjectMap,
  type Wire } from "./gateway-conversation";
import type { UsageReader } from "./gateway-usage";
import { Reply } from "./gateway-reply";
import { Rejection } from "./gateway-wire";

export type Translation = {
  path: string; body: string; stream: boolean; client: Wire; alias: string;
  custom: Set<string>; tools: Set<string>; required: boolean; serial: boolean;
};

// Validate the incoming operation against the *client* contract. The
// destination path is generated from scratch, never copied from the client.
export async function translateRequest(link: Binding, provider: Profile, req: Request, path: string): Promise<Translation> {
  const client = link.protocol;
  const route = path.replace(/^\/v1(?=\/)/, "");
  const google = /^\/v1(?:beta)?\/models\/[^/?#]+:(streamGenerateContent|generateContent)$/.exec(path);
  const allowed = client === "genai" ? !!google : route === {
    responses: "/responses", anthropic: "/messages", chat: "/chat/completions",
  }[client];
  if (!allowed) throw new Rejection(422, "unsupported_cross_protocol_operation");
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
    !["", "identity"].includes(req.headers.get("content-encoding") ?? ""))
    throw new Rejection(415, "expected_uncompressed_json");
  let raw: string;
  try { raw = new TextDecoder("utf-8", { fatal: true }).decode(await req.arrayBuffer()); }
  catch { throw new Rejection(400, "invalid_json"); }
  const b = object(parseJson(raw));
  if (b.stream != null && typeof b.stream !== "boolean") reject("invalid_stream");
  const stream = client === "genai" ? google?.[1] === "streamGenerateContent" : b.stream === true;
  const d = decodeConversation(client, b);
  const target = { responses: "/responses", anthropic: "/messages", chat: "/chat/completions",
    genai: "/v1beta/models/alias:" + (stream ? "streamGenerateContent" : "generateContent") }[provider.protocol];
  return { path: target, body: JSON.stringify(encodeConversation(provider, d, stream)), stream, client,
    alias: link.model, custom: d.custom, tools: new Set(d.tools.map(fn => fn.name)),
    required: d.choice === "required" || typeof d.choice === "object", serial: d.serial };
}

const encode = (value: string) => new TextEncoder().encode(value);
const data = (v: ObjectMap) => "data: " + JSON.stringify(v) + "\n\n";
const event = (type: string, v: ObjectMap) => "event: " + type + "\n" + data({ type, ...v });

// One encoder and one decoder per HTTP request. Text is flushed as soon as
// it arrives. Only complete, validated function calls can reach the client.
export class Bridge {
  private readonly reply: Reply;
  private readonly uid = randomUUID().replaceAll("-", "");
  private readonly created = Math.floor(Date.now() / 1000);
  private started = false;
  private hasText = false;
  private sequence = 0;
  private readonly model: string;

  constructor(private readonly plan: Translation, source: Wire, sse: boolean, usage: UsageReader) {
    this.reply = new Reply(source, sse, usage);
    this.model = plan.alias;
  }

  private response(status: string, output: ObjectMap[], usage?: ObjectMap) {
    return { id: "resp_" + this.uid, object: "response", model: this.model, created_at: this.created, status,
      output, usage, error: null, incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null };
  }
  private message(blocks: ObjectMap[], stop: string | null, usage?: ObjectMap) {
    return { id: "msg_" + this.uid, type: "message", model: this.model, role: "assistant", content: blocks,
      stop_reason: stop, stop_sequence: null, usage };
  }
  private chat(delta: ObjectMap, reason: string | null = null, usage?: ObjectMap) {
    return { id: "chatcmpl-" + this.uid, object: this.plan.stream ? "chat.completion.chunk" : "chat.completion",
      created: this.created, model: this.model, choices: [{ index: 0,
        [this.plan.stream ? "delta" : "message"]: delta, finish_reason: reason }], usage };
  }
  private gemini(parts: ObjectMap[], finishReason?: string, usageMetadata?: ObjectMap) {
    return { responseId: this.uid, modelVersion: this.model, candidates: [
      { index: 0, content: { role: "model", parts }, finishReason }], usageMetadata };
  }
  private send(type: string, v: ObjectMap) {
    return event("response." + type, { sequence_number: this.sequence++, ...v });
  }
  private start() {
    if (this.started) return "";
    this.started = true;
    switch (this.plan.client) {
      case "responses": return this.send("created", { response: this.response("in_progress", []) });
      case "anthropic": return event("message_start", { message: this.message([], null, { input_tokens: 0, output_tokens: 0 }) });
      case "chat": return data(this.chat({ role: "assistant" }));
      case "genai": return "";
    }
  }
  private text(delta: string) {
    if (!delta) return "";
    const first = !this.hasText;
    this.hasText = true;
    switch (this.plan.client) {
      case "responses": {
        const id = "msg_" + this.uid;
        const pos = { output_index: 0, content_index: 0, item_id: id };
        const begin = first ? this.send("output_item.added", { output_index: 0,
          item: { id, role: "assistant", type: "message", status: "in_progress", content: [] } }) +
          this.send("content_part.added", { ...pos, part: { type: "output_text", text: "", annotations: [] } }) : "";
        return begin + this.send("output_text.delta", { ...pos, delta });
      }
      case "anthropic": return (first ? event("content_block_start",
        { index: 0, content_block: { type: "text", text: "" } }) : "") +
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: delta } });
      case "chat": return data(this.chat({ content: delta }));
      case "genai": return data(this.gemini([{ text: delta }]));
    }
  }
  push(bytes: Uint8Array) {
    const delta = this.reply.push(bytes);
    if (this.plan.stream) return encode(this.start() + this.text(delta));
  }

  private responses(calls: Call[], usage?: ObjectMap) {
    const { text, limited } = this.reply, output: ObjectMap[] = [];
    let frames = "";
    if (text) {
      const id = "msg_" + this.uid;
      const part = { type: "output_text", text, annotations: [] };
      const item = { type: "message", id, role: "assistant", status: limited ? "incomplete" : "completed", content: [part] };
      output.push(item);
      if (this.plan.stream) {
        const pos = { item_id: id, output_index: 0, content_index: 0 };
        frames += this.send("output_text.done", { ...pos, text }) + this.send("content_part.done", { ...pos, part }) +
          this.send("output_item.done", { output_index: 0, item });
      }
    }
    for (const c of calls) {
      const custom = this.plan.custom.has(c.name), field = custom ? "input" : "arguments";
      const value = custom ? object(parseJson(c.args)).input : c.args;
      if (typeof value !== "string") throw new Rejection(502, "invalid_custom_input");
      const index = output.length, id = (custom ? "ctc_" : "fc_") + this.uid + "_" + index;
      const item = { id, call_id: c.id, type: custom ? "custom_tool_call" : "function_call",
        name: c.name, [field]: value, status: "completed" };
      output.push(item);
      if (this.plan.stream) {
        const pos = { item_id: id, output_index: index };
        const prefix = custom ? "custom_tool_call_input" : "function_call_arguments";
        frames += this.send("output_item.added", { output_index: index, item: { ...item, [field]: "", status: "in_progress" } }) +
          this.send(prefix + ".delta", { ...pos, delta: value }) + this.send(prefix + ".done", { ...pos, name: c.name, [field]: value }) +
          this.send("output_item.done", { output_index: index, item });
      }
    }
    const status = limited ? "incomplete" : "completed";
    const response = this.response(status, output, usage);
    return this.plan.stream ? frames + this.send(status, { response }) : JSON.stringify(response);
  }

  finish() {
    const { calls, tail } = this.reply.finish(this.plan.tools);
    if ((this.plan.required && !calls.length) || (this.plan.serial && calls.length > 1))
      throw new Rejection(502, "unexpected_tool_count");
    const { text, limited } = this.reply, stream = this.plan.stream;
    const counted = this.reply.usage.finish();
    const tokens = counted && { input_tokens: counted.input, output_tokens: counted.output };
    const total = counted && counted.input + counted.output;
    let frames = stream ? this.start() + this.text(tail) : "";
    switch (this.plan.client) {
      case "responses":
        return encode(frames + this.responses(calls, tokens && { ...tokens, total_tokens: total }));
      case "anthropic": {
        const reason = limited ? "max_tokens" : calls.length ? "tool_use" : "end_turn";
        const content: ObjectMap[] = text ? [{ type: "text", text }] : [];
        if (stream && text) frames += event("content_block_stop", { index: 0 });
        for (const c of calls) {
          const index = content.length;
          const block = { type: "tool_use", id: c.id, name: c.name, input: parseJson(c.args) };
          content.push(block);
          if (stream) frames += event("content_block_start", { index, content_block: { ...block, input: {} } }) +
            event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: c.args } }) +
            event("content_block_stop", { index });
        }
        if (!stream) return encode(JSON.stringify(this.message(content, reason, tokens)));
        return encode(frames + event("message_delta", { delta: { stop_reason: reason, stop_sequence: null },
          usage: tokens ?? { output_tokens: 0 } }) + event("message_stop", {}));
      }
      case "chat": {
        const reason = limited ? "length" : calls.length ? "tool_calls" : "stop";
        const usage = counted && { prompt_tokens: counted.input, completion_tokens: counted.output, total_tokens: total };
        const tool_calls = calls.map((c, index) => ({ ...(stream && { index }), id: c.id, type: "function",
          function: { name: c.name, arguments: c.args } }));
        if (!stream) return encode(JSON.stringify(this.chat({ role: "assistant", content: text || null,
          ...(calls.length && { tool_calls }) }, reason, usage)));
        if (calls.length) frames += data(this.chat({ tool_calls }));
        return encode(frames + data(this.chat({}, reason, usage)) + "data: [DONE]\n\n");
      }
      case "genai": {
        const parts: ObjectMap[] = !stream && text ? [{ text }] : [];
        for (const c of calls) parts.push({ functionCall: { name: c.name, id: c.id, args: parseJson(c.args) } });
        const reply = this.gemini(parts, limited ? "MAX_TOKENS" : "STOP", counted && {
          promptTokenCount: counted.input, candidatesTokenCount: counted.output, totalTokenCount: total });
        return encode(stream ? frames + data(reply) : JSON.stringify(reply));
      }
    }
  }

  failure() {
    const error = { type: "api_error", code: "upstream_interrupted", message: "Argus: upstream_interrupted" };
    switch (this.plan.client) {
      case "responses": return encode(this.send("failed", { response: { ...this.response("failed", []), error } }));
      case "anthropic": return encode(event("error", { error }));
      case "chat": case "genai": return encode(data({ error }));
    }
  }
}
