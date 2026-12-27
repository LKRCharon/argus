import { randomUUID } from "node:crypto";
import { Rejection } from "./gateway-wire";
import type { Profile } from "./schema";

export type Wire = Profile["protocol"];
export type ObjectMap = Record<string, any>;
export type Call = { kind: "call"; id: string; name: string; args: string };
type Part = Call | { kind: "text"; text: string } |
  { kind: "result"; id: string; name: string; text: string; error: boolean };
type Turn = { role: "user" | "assistant"; parts: Part[] };
type ToolSpec = { name: string; description: string; schema: ObjectMap };
export type Dialogue = {
  system: string[]; turns: Turn[]; tools: ToolSpec[]; custom: Set<string>;
  choice: "auto" | "none" | "required" | { name: string }; serial: boolean; limit: number;
};

export function reject(code: string): never { throw new Rejection(422, code); }
export const identifier = () => "call_" + randomUUID().replaceAll("-", "");
const list = (value: any): any[] => Array.isArray(value) ? value : reject("expected_list");
const str = (value: any): string => typeof value === "string" ? value : reject("expected_text");
const nameOf = (value: any): string => /^[a-zA-Z0-9_-]{1,64}$/.test(str(value)) ? value : reject("unsupported_function_name");
export function object(value: any): ObjectMap {
  return value && typeof value === "object" && !Array.isArray(value) ? value : reject("expected_object");
}

// Never silently round tool arguments in an object-to-string conversion.
export function parseJson(text: string): any {
  try {
    return JSON.parse(text, (_, v) => {
      if (typeof v === "number" && (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))))
        reject("unsafe_number");
      return v;
    });
  } catch (e) {
    if (e instanceof Rejection) throw e;
    throw new Rejection(400, "invalid_json");
  }
}

function textOf(content: any): string {
  if (typeof content === "string") return content;
  return list(content).map(v => {
    const b = object(v);
    if (b.thought) return "";
    if (b.type && !["input_text", "output_text", "text"].includes(b.type)) reject("unsupported_content");
    return str(b.text);
  }).join("\n");
}

function schemaFor(spec: any, google: boolean): ObjectMap {
  const schema = object(spec ?? { type: "object", properties: {} });
  if (!google) return schema;
  // Gemini's OpenAPI Schema enum values are uppercase. Keys in properties
  // are user-defined and must not be rewritten.
  const normalize = (s: ObjectMap): ObjectMap => {
    const out = { ...s };
    if (typeof s.type === "string") out.type = s.type.toLowerCase();
    if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, normalize(object(v))]));
    if (s.items) out.items = normalize(object(s.items));
    if (s.anyOf) out.anyOf = list(s.anyOf).map(item => normalize(object(item)));
    return out;
  };
  return normalize(schema);
}

function definitions(b: ObjectMap, from: Wire, d: Dialogue) {
  const defs = list(b.tools ?? []).flatMap(entry => {
    const v = object(entry);
    return from === "genai" ? list(v.functionDeclarations ?? []) : [v];
  });
  const names = new Set<string>();
  for (const raw of defs) {
    const v = object(raw);
    if (from === "responses" && v.type !== "function" && v.type !== "custom") continue;
    if (from === "anthropic" && !v.input_schema) continue;
    const fn = from === "chat" ? object(v.function) : v;
    const name = nameOf(fn.name);
    if (names.has(name)) reject("duplicate_function");
    names.add(name);
    const custom = from === "responses" && v.type === "custom";
    if (custom) d.custom.add(name);
    d.tools.push({ name, description: str(fn.description ?? ""),
      schema: custom ? { type: "object", properties: { input: { type: "string" } }, required: ["input"], additionalProperties: false }
        : schemaFor(fn.input_schema ?? fn.parametersJsonSchema ?? fn.parameters, from === "genai") });
  }
  const g = b.toolConfig?.functionCallingConfig;
  const raw = b.tool_choice ?? (g?.mode != null ? str(g.mode).toLowerCase() : "auto");
  const kind = typeof raw === "string" ? raw : raw.type;
  if (kind === "function" || kind === "tool" || kind === "custom") {
    d.choice = { name: nameOf(raw.name ?? raw.function?.name) };
  } else if (kind === "any" || kind === "required") {
    const subset = g?.allowedFunctionNames;
    if (subset?.length) d.tools = d.tools.filter(fn => list(subset).includes(fn.name));
    d.choice = "required";
  } else if (kind === "auto" || kind === "none") d.choice = kind;
  else reject("unsupported_tool_choice");
  if (typeof d.choice === "object") {
    const required = d.choice.name;
    if (!names.has(required)) reject("unknown_required_function");
    // Limit both the declaration and the return allowlist. A vendor may
    // ignore tool_choice or lack a corresponding enforcement option.
    d.tools = d.tools.filter(fn => fn.name === required);
  }
  if (d.choice === "required" && !d.tools.length) reject("missing_required_function");
  if (d.choice === "none") d.tools = [];
}

export function decodeConversation(from: Wire, b: ObjectMap): Dialogue {
  if (b.previous_response_id || b.conversation || b.background || b.store === true && from === "responses")
    reject("requires_local_history");
  if ((b.n ?? b.generationConfig?.candidateCount ?? 1) !== 1 ||
    (b.text?.format?.type && b.text.format.type !== "text") ||
    (b.response_format?.type && b.response_format.type !== "text") || b.output_config?.format ||
    b.generationConfig?.responseSchema || b.generationConfig?.responseJsonSchema ||
    (b.generationConfig?.responseMimeType && b.generationConfig.responseMimeType !== "text/plain"))
    reject("unsupported_response_format");
  const limit = b.max_output_tokens ?? b.max_completion_tokens ?? b.max_tokens ?? b.generationConfig?.maxOutputTokens ?? 8192;
  if (!Number.isSafeInteger(limit) || limit <= 0) reject("invalid_output_limit");
  const serial = b.parallel_tool_calls === false || b.tool_choice?.disable_parallel_tool_use === true;
  const d: Dialogue = { system: [], turns: [], tools: [], custom: new Set(), choice: "auto", serial, limit: Math.min(limit, 8192) };
  definitions(b, from, d);
  const system = from === "genai" ? b.systemInstruction?.parts : from === "anthropic" ? b.system : b.instructions;
  if (system) d.system.push(textOf(system));
  const pending = new Map<string, string>();
  function add(role: Turn["role"], part: Part) {
    if (part.kind === "text" && !part.text) return;
    const last = d.turns.at(-1);
    if (last?.role === role) last.parts.push(part);
    else d.turns.push({ role, parts: [part] });
  }
  function call(id: string, name: string, args: string) {
    if (!id || pending.has(id)) reject("duplicate_call_id");
    object(parseJson(args));
    pending.set(id, nameOf(name));
    add("assistant", { kind: "call", id, name, args });
  }
  function result(id: string, text: string, error = false) {
    const name = pending.get(id);
    if (!name) reject("unmatched_tool_result");
    pending.delete(id);
    add("user", { kind: "result", id, name, text, error });
  }
  const items = from === "responses" ? (typeof b.input === "string" ? [{ role: "user", content: b.input }] : b.input)
    : from === "genai" ? b.contents : b.messages;
  for (const row of list(items)) {
    const m = object(row);
    if (from === "responses" && m.type && m.type !== "message") {
      switch (m.type) {
        case "reasoning": continue; // Private state never crosses providers.
        case "function_call": call(str(m.call_id), m.name, str(m.arguments)); continue;
        case "custom_tool_call": call(str(m.call_id), m.name, JSON.stringify({ input: str(m.input) })); continue;
        case "function_call_output":
        case "custom_tool_call_output": result(str(m.call_id), textOf(m.output)); continue;
        default: reject("unsupported_history_item");
      }
    }
    if (m.role === "system" || m.role === "developer") {
      d.system.push(textOf(m.content));
      continue;
    }
    if (m.role === "tool" && from === "chat") {
      result(str(m.tool_call_id), textOf(m.content));
      continue;
    }
    const role = from === "genai" && m.role === "model" ? "assistant" : m.role;
    if (role !== "assistant" && role !== "user") reject("invalid_message_role");
    const parts = from === "genai" ? m.parts : m.content ?? (m.tool_calls ? [] : undefined);
    if (typeof parts === "string") add(role, { kind: "text", text: parts });
    else for (const raw of list(parts)) {
      const v = object(raw);
      if (from === "anthropic" && ["thinking", "redacted_thinking"].includes(v.type)) continue;
      if (from === "genai" && v.thought) continue;
      if (from === "anthropic" && v.type === "tool_use" && role === "assistant") {
        call(str(v.id), v.name, JSON.stringify(object(v.input)));
      } else if (from === "anthropic" && v.type === "tool_result" && role === "user") {
        result(str(v.tool_use_id), textOf(v.content), !!v.is_error);
      } else if (from === "genai" && v.functionCall && role === "assistant") {
        const fn = v.functionCall;
        call(str(fn.id ?? identifier()), fn.name, JSON.stringify(object(fn.args ?? {})));
      } else if (from === "genai" && v.functionResponse && role === "user") {
        const fn = v.functionResponse;
        const id = fn.id ?? [...pending].find(([, name]) => name === fn.name)?.[0];
        if (!id || pending.get(id) !== fn.name) reject("unmatched_tool_result");
        result(id, JSON.stringify(object(fn.response)));
      } else add(role, { kind: "text", text: textOf([v]) });
    }
    if (from === "chat" && m.tool_calls) {
      if (role !== "assistant") reject("invalid_message_role");
      for (const c of list(m.tool_calls)) {
        const fn = object(object(c).function);
        call(str(c.id), fn.name, str(fn.arguments));
      }
    }
  }
  if (!d.turns.length || pending.size) reject("incomplete_history");
  return d;
}

function encodeTools(wire: Wire, d: Dialogue): ObjectMap {
  const { tools, choice } = d;
  if (!tools.length) return {};
  const named = typeof choice === "object" ? choice.name : undefined;
  const fn = (v: ToolSpec) => ({ name: v.name, description: v.description, parameters: v.schema });
  if (wire === "responses") return {
    ...(d.serial && { parallel_tool_calls: false }),
    tools: tools.map(v => ({ type: "function", ...fn(v), strict: false })),
    tool_choice: named ? { type: "function", name: named } : choice,
  };
  if (wire === "chat") return {
    ...(d.serial && { parallel_tool_calls: false }),
    tools: tools.map(v => ({ type: "function", function: fn(v) })),
    tool_choice: named ? { type: "function", function: { name: named } } : choice,
  };
  if (wire === "anthropic") return {
    tools: tools.map(v => ({ name: v.name, description: v.description, input_schema: v.schema })),
    tool_choice: { ...(named ? { type: "tool", name: named } : { type: choice === "required" ? "any" : "auto" }),
      ...(d.serial && { disable_parallel_tool_use: true }) },
  };
  return { tools: [{ functionDeclarations: tools.map(v => ({
    name: v.name, description: v.description, parametersJsonSchema: v.schema,
  })) }], toolConfig: { functionCallingConfig: named ? { mode: "ANY", allowedFunctionNames: [named] } :
    { mode: choice === "required" ? "ANY" : "AUTO" } } };
}

export function encodeConversation(p: Profile, d: Dialogue, stream: boolean): ObjectMap {
  const wire = p.protocol;
  const system = d.system.filter(Boolean).join("\n\n");
  const base = { ...encodeTools(wire, d), model: p.model, stream };
  if (wire === "anthropic") {
    const messages = d.turns.map(({ role, parts }) => ({ role, content: parts.map(v =>
      v.kind === "text" ? { type: "text", text: v.text } : v.kind === "call" ?
        { type: "tool_use", id: v.id, name: v.name, input: parseJson(v.args) } :
        { type: "tool_result", tool_use_id: v.id, content: v.text, is_error: v.error }) }));
    return { ...base, max_tokens: d.limit, ...(system && { system }), messages };
  }
  if (wire === "genai") {
    const contents = d.turns.map(turn => ({ role: turn.role === "assistant" ? "model" : "user", parts: turn.parts.map(v =>
      v.kind === "text" ? { text: v.text } : v.kind === "call" ?
        { functionCall: { id: v.id, name: v.name, args: parseJson(v.args) } } :
        { functionResponse: { id: v.id, name: v.name, response: { [v.error ? "error" : "output"]: v.text } } }) }));
    return { ...encodeTools(wire, d), generationConfig: { maxOutputTokens: d.limit },
      ...(system && { systemInstruction: { parts: [{ text: system }] } }), contents };
  }
  const output = (v: Extract<Part, { kind: "result" }>) => v.error ? "Tool error: " + v.text : v.text;
  if (wire === "responses") {
    const input: ObjectMap[] = [];
    for (const { role, parts } of d.turns) for (const v of parts) {
      if (v.kind === "text") input.push({ role, content: v.text });
      if (v.kind === "call") input.push({ type: "function_call", name: v.name, call_id: v.id, arguments: v.args });
      if (v.kind === "result") input.push({ type: "function_call_output", call_id: v.id, output: output(v) });
    }
    return { ...base, input, ...(system && { instructions: system }), max_output_tokens: d.limit, store: false };
  }
  const messages: ObjectMap[] = system ? [{ role: "system", content: system }] : [];
  for (const { role, parts } of d.turns) {
    const calls = parts.filter(v => v.kind === "call");
    const text = parts.filter(v => v.kind === "text").map(v => v.text).join("\n");
    for (const v of parts) if (v.kind === "result") messages.push({ role: "tool", tool_call_id: v.id, content: output(v) });
    if (text || calls.length) messages.push({ role, content: text || null, ...(calls.length && { tool_calls:
      calls.map(v => ({ id: v.id, type: "function", function: { name: v.name, arguments: v.args } })) }) });
  }
  // DeepSeek thinking mode may require provider-private reasoning on tool turns.
  const deepseek = new URL(p.url).hostname === "api.deepseek.com";
  return { ...base, messages, max_tokens: d.limit, ...(deepseek && { thinking: { type: "disabled" } }),
    ...(stream && { stream_options: { include_usage: true } }) };
}
