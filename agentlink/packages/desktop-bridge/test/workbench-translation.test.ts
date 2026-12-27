import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config, roots } from "../src/workbench/formats";
import { LocalApi } from "../src/workbench/local-api";
import { Routing } from "../src/workbench/routing";
import { scan } from "../src/workbench/providers";
import { Edits } from "../src/workbench/storage";
import { Workbench } from "../src/workbench/workbench";
import type { Profile, Tool } from "../src/workbench/schema";
import type { ObjectMap, Wire } from "../src/workbench/gateway-conversation";

const routes = { responses: "codex", anthropic: "claude", chat: "dsh", genai: "agy" } as const;
const wires = Object.keys(routes) as Wire[];
const path = { responses: "/responses", anthropic: "/v1/messages", chat: "/chat/completions",
  genai: "/v1beta/models/alias:generateContent" };
const name = "lookup", parameters = { type: "object", properties: { city: { type: "string" } }, required: ["city"] };
const fn = { name, description: "Lookup a city", parameters };
const secret = "private-reasoning-not-for-upstream";
const text = "第一轮";
const answer = "回复 A";
const usage = { input_tokens: 11, output_tokens: 5 };
const prompt = { role: "user", content: text };
const tool = { type: "function", ...fn };
const inputs: Record<Wire, ObjectMap> = {
  responses: { instructions: "Be precise", input: [{ type: "reasoning", encrypted_content: secret }, prompt],
    tools: [tool, { type: "web_search" }], metadata: { internal: secret }, include: ["reasoning.encrypted_content"] },
  anthropic: { system: [{ type: "text", text: "Be precise", cache_control: { type: "ephemeral" } }],
    messages: [prompt], tools: [{ name, input_schema: parameters }], max_tokens: 200, metadata: { user_id: secret } },
  chat: { messages: [{ role: "system", content: "Be precise" }, prompt], tools: [{ type: "function", function: fn }],
    user: secret },
  genai: { systemInstruction: { parts: [{ text: "Be precise" }] }, contents: [{ role: "user",
    parts: [{ text, thoughtSignature: secret }] }], tools: [{ functionDeclarations: [fn] }] },
};
const outMessage = { type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] };
const chatUsage = { prompt_tokens: 11, completion_tokens: 5 };
const googleUsage = { promptTokenCount: 11, candidatesTokenCount: 5 };
const replies: Record<Wire, ObjectMap> = {
  responses: { status: "completed", output: [{ type: "reasoning", encrypted_content: secret }, outMessage], usage },
  anthropic: { type: "message", content: [{ type: "thinking", thinking: secret }, { type: "text", text: answer }],
    stop_reason: "end_turn", usage },
  chat: { choices: [{ index: 0, message: { role: "assistant", content: answer, reasoning_content: secret }, finish_reason: "stop" }],
    usage: chatUsage },
  genai: { candidates: [{ content: { role: "model", parts: [{ text: secret, thought: true }, { text: answer }] },
    finishReason: "STOP" }], usageMetadata: googleUsage },
};
const streams: Record<Wire, ObjectMap[]> = {
  responses: [{ type: "response.output_text.delta", delta: answer }, { type: "response.completed", response: replies.responses }],
  anthropic: [{ type: "message_start", message: { usage: { input_tokens: 11 } } },
    { type: "content_block_delta", delta: { type: "thinking_delta", thinking: secret } },
    { type: "content_block_delta", delta: { type: "text_delta", text: answer } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }, { type: "message_stop" }],
  chat: [{ choices: [{ delta: { reasoning_content: secret } }] }, { choices: [{ delta: { content: answer } }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] }, { choices: [], usage: chatUsage }],
  genai: [replies.genai],
};
const sse = { "Content-Type": "text/event-stream; charset=utf-8" };
const event = (v: any) => "data: " + JSON.stringify(v) + "\r\n\r\n";
function stream(items: any[], end = false) {
  const bytes = Buffer.from(": keep-alive\r\n\r\n" + items.map(event).join("") + (end ? "data: [DONE]\r\n\r\n" : ""));
  return new Response(new ReadableStream({
    start(writer) {
      for (let i = 0; i < bytes.length; i += 3) writer.enqueue(bytes.subarray(i, i + 3));
      writer.close();
    },
  }), { headers: sse });
}

type RecordOfCall = { path: string; headers: Headers; wire: Wire; body: ObjectMap; signal: AbortSignal };
let home: string, desk: Workbench, api: LocalApi, sent: RecordOfCall[], ids: Record<Wire, string>;
let respond: (v: RecordOfCall) => Response;
let routing: Routing;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "argus-protocols-")));
  desk = new Workbench(roots(home));
  sent = [];
  respond = ({ body, wire, path }) => body.stream || path.includes(":streamGenerateContent") ?
    stream(streams[wire], wire === "chat") : Response.json(replies[wire]);
  routing = new Routing(desk, async p => ({ id: p.id, status: "ready", at: Date.now(), ms: 1 }));
  api = new LocalApi(desk, {
    invoke: async (url, init, p) => {
      const v = { path: url.pathname + url.search, headers: new Headers(init.headers), wire: p.protocol,
        body: JSON.parse(String(init.body)), signal: init.signal! };
      sent.push(v);
      return respond(v);
    },
    result: (t, id, status) => routing.observe(t, id, status),
  });
  desk.plan({ op: "import", profiles: wires.map(protocol => ({ protocol, name: protocol, model: "model-" + protocol,
    key: "fixture-" + protocol, url: protocol === "chat" ? "https://api.deepseek.com/v1" :
      "https://fixture.invalid" + (protocol === "responses" ? "/v1" : "") })) }).run();
  ids = Object.fromEntries(desk.state().providers.map(p => [p.protocol, p.id])) as Record<Wire, string>;
});
afterEach(() => {
  routing.close();
  api.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});
const bind = (t: Tool, wire: Wire) => {
  desk.plan({ op: "gateway-bind", tool: t, id: ids[wire] }).run();
  return scan(desk.roots, new Edits(), t)[0];
};
const change = (t: Tool, wire: Wire) => {
  const plan = desk.plan({ op: "switch", tool: t, id: ids[wire] });
  expect(plan.paths).toEqual([]);
  plan.run();
};
const undo = () => desk.plan({ op: "restore", id: desk.state().history[0].id }).run();
function post(p: Profile, body: any, streaming = false, suffix?: string) {
  const headers = new Headers({ "content-type": "application/json", "anthropic-beta": secret, "openai-beta": secret,
    cookie: secret, "anthropic-version": secret });
  headers.set(p.protocol === "genai" ? "x-goog-api-key" : p.protocol === "anthropic" ? "x-api-key" : "authorization",
    (p.protocol === "chat" || p.protocol === "responses" ? "Bearer " : "") + p.key);
  const target = suffix ?? (p.protocol === "genai" && streaming ?
    path.genai.replace("generateContent", "streamGenerateContent") : path[p.protocol]);
  return fetch(p.url + target + "?beta=true&key=secret", { headers, method: "POST",
    body: JSON.stringify({ ...body, ...(p.protocol === "genai" ? {} : { model: p.model, stream: streaming }) }) });
}

for (const client of wires) for (const target of wires) {
  if (client === target) continue;
  test(client + " client ↔ " + target + " upstream translates JSON + fragmented SSE, isolates metadata and bills once", async () => {
    const t = routes[client], p = bind(t, client);
    change(t, target);
    expect(desk.state().links[t]?.protocol).toBe(client);
    expect(scan(desk.roots, new Edits(), t)[0]).toEqual(p);
    for (const streaming of [false, true]) {
      const r = await post(p, inputs[client], streaming);
      expect(r.status).toBe(200);
      const out = await r.text();
      expect(out).toContain(answer);
      expect(out).not.toContain(secret);
      expect(out).toContain(p.model);
      expect(out).not.toContain("model-" + target);
      if (streaming) {
        expect(r.headers.get("content-type")).toBe("text/event-stream");
        expect(out).toContain({ responses: "response.completed", anthropic: "message_stop",
          chat: "data: [DONE]", genai: '"finishReason":"STOP"' }[client]);
      } else {
        const v = JSON.parse(out);
        expect({ responses: v.output?.[0]?.content[0].text, anthropic: v.content?.[0]?.text,
          chat: v.choices?.[0]?.message?.content, genai: v.candidates?.[0]?.content?.parts[0]?.text }[client]).toBe(answer);
      }
      const { body, headers, path } = sent.at(-1)!;
      expect(path).toBe({ responses: "/v1/responses", anthropic: "/v1/messages", chat: "/v1/chat/completions",
        genai: "/v1beta/models/model-genai:" + (streaming ? "streamGenerateContent?alt=sse" : "generateContent") }[target]);
      const request = JSON.stringify(body);
      expect(request).toContain("Be precise");
      expect(request).toContain(text);
      expect(request).toContain("lookup");
      expect(request).not.toContain("web_search");
      expect(request).not.toContain(secret);
      expect(JSON.stringify([...headers])).not.toContain(secret);
      expect(JSON.stringify([...headers])).not.toContain(p.key);
      if (target === "chat") expect(body.thinking.type).toBe("disabled");
      if (target === "anthropic") {
        expect(headers.get("x-api-key")).toBe("fixture-anthropic");
        expect(headers.get("anthropic-version")).toBe("2023-06-01");
      } else expect(headers.get("authorization")).toBe("Bearer fixture-" + target);
    }
    expect(sent).toHaveLength(2);
    expect(api.status().totals).toMatchObject([{ profile: ids[target], requests: 2, input: 22, output: 10, errors: 0 }]);
    undo();
    expect(desk.state().active[t]).toBe(ids[client]);
  });
}

test("Codex tool_use from Claude returns through Chat with the same ID, arguments and output", async () => {
  const p = bind("codex", "anthropic");
  expect(p.protocol).toBe("responses");
  const before = readFileSync(config(desk.roots, "codex"), "utf8");
  respond = () => stream([
    { type: "message_start", message: { usage: { input_tokens: 11 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_7", name, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city":' } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"上海"}' } },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }, { type: "message_stop" },
  ]);
  const raw = await (await post(p, inputs.responses, true)).text();
  const frames = raw.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  expect(frames.map(e => e.sequence_number)).toEqual(frames.map((_, i) => i));
  const item = frames.at(-1).response.output[0];
  expect(item).toMatchObject({ call_id: "toolu_7", type: "function_call", name, arguments: '{"city":"上海"}' });
  expect(frames.filter(e => e.type === "response.output_item.done")).toHaveLength(1);
  change("codex", "chat");
  respond = () => Response.json(replies.chat);
  const r = await post(p, { ...inputs.responses, input: [prompt, item,
    { type: "function_call_output", call_id: item.call_id, output: [{ type: "input_text", text: "22 degrees" }] }] });
  expect(r.status).toBe(200);
  expect(sent[1].body.messages.slice(-2)).toEqual([
    { role: "assistant", content: null, tool_calls: [{ type: "function", id: item.call_id, function: { name, arguments: item.arguments } }] },
    { role: "tool", tool_call_id: item.call_id, content: "22 degrees" },
  ]);
  expect(readFileSync(config(desk.roots, "codex"), "utf8")).toBe(before);
  expect(api.status().totals.every(row => row.measured === 1 && row.requests === 1)).toBeTrue();
});

test("multi-call Chat stream reassembles interleaved arguments and handles a custom tool", async () => {
  const p = bind("codex", "chat");
  const delta = (tool_calls: any[]) => ({ choices: [{ delta: { tool_calls } }] });
  respond = () => stream([
    delta([{ index: 0, id: "one", function: { name, arguments: '{"city":' } },
      { index: 1, id: "two", function: { name: "plain", arguments: '{"input":' } }]),
    delta([{ index: 1, function: { arguments: '"result"}' } }]),
    delta([{ index: 0, function: { arguments: '"Pune"}' } }]),
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
  ], true);
  const result = await (await post(p, { input: "go", tools: [tool, { type: "custom", name: "plain" }] })).json() as any;
  expect(result.output).toMatchObject([{ type: "function_call", call_id: "one", arguments: '{"city":"Pune"}' },
    { type: "custom_tool_call", call_id: "two", input: "result" }]);
});

test("unsupported input, wrong endpoint, invalid tool data and opaque state stop before sending or charging", async () => {
  const p = bind("codex", "anthropic");
  for (const body of [
    { input: "hi", previous_response_id: "opaque" },
    { input: "hi", text: { format: { type: "json_schema" } } },
    { input: [{ role: "user", content: [{ type: "input_image", image_url: "private" }] }] },
    { input: [{ type: "function_call_output", call_id: "wrong", output: "private" }] },
    { input: "hi", tools: [{ type: "web_search" }], tool_choice: "required" },
    { input: [{ type: "function_call", call_id: "1", name, arguments: '{"id":9007199254740993}' }] },
  ]) expect((await post(p, body)).status).toBe(422);
  for (const suffix of ["/responses/compact", "/responses/input_tokens", "/messages", "/admin"])
    expect((await post(p, inputs.responses, false, suffix)).status).toBe(422);
  expect(sent).toHaveLength(0);
  expect(api.status().totals).toHaveLength(0);
});

test("enforces the client's named tool, mandatory calls and serial execution despite upstream drift", async () => {
  const p = bind("codex", "anthropic");
  const body = { input: "weather", tools: [tool, { ...tool, name: "other" }],
    tool_choice: { type: "function", name }, parallel_tool_calls: false };
  const call = { type: "tool_use", id: "x", name, input: { city: "Wuhan" } };
  for (const content of [[{ ...call, name: "other" }], [call, { ...call, id: "y" }], [{ type: "text", text: "skipped" }]]) {
    respond = () => Response.json({ type: "message", content, stop_reason: "tool_use" });
    expect((await post(p, body)).status).toBe(502);
  }
  expect(sent[0].body.tool_choice).toEqual({ type: "tool", name, disable_parallel_tool_use: true });
  expect(sent[0].body.tools.map((v: any) => v.name)).toEqual([name]);
  respond = () => Response.json({ type: "message", content: [call], stop_reason: "tool_use" });
  expect((await post(p, body)).status).toBe(200);
  expect((await post(p, { ...body, tool_choice: "none" })).status).toBe(502);
});

test("stream errors and partial function calls cannot emit a completed reply or leak vendor errors", async () => {
  const p = bind("codex", "chat");
  for (const items of [
    [{ error: { message: secret } }],
    [{ choices: [{ delta: { content: "truncated" } }] }],
    [{ choices: [{ delta: { tool_calls: [{ id: "test", function: { name, arguments: "{" } }] }, finish_reason: "tool_calls" }] }],
    [{ choices: [{ delta: { tool_calls: [{ id: "test", function: { name: "unknown", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }],
  ]) {
    respond = () => stream(items);
    const out = await (await post(p, inputs.responses, true)).text();
    expect(out).toContain("response.failed");
    expect(out).not.toContain("response.completed");
    expect(out).not.toContain("output_item.done");
    expect(out).not.toContain(secret);
  }
  respond = () => Response.json({ error: { message: secret } });
  const bad = await post(p, inputs.responses);
  expect(bad.status).toBe(502);
  expect(await bad.text()).not.toContain(secret);
  expect(api.status().totals[0].errors).toBe(5);
});

test("a translated stream emits its first visible delta before a cross-protocol switch", async () => {
  const p = bind("codex", "anthropic");
  let release!: () => void;
  respond = () => new Response(new ReadableStream({
    start(writer) {
      writer.enqueue(Buffer.from(event({ type: "content_block_delta", delta: { type: "text_delta", text: "early" } })));
      release = () => { writer.enqueue(Buffer.from(event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage }) +
        event({ type: "message_stop" }))); writer.close(); };
    },
  }), { headers: sse });
  const reader = (await post(p, inputs.responses, true)).body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("early");
  change("codex", "chat");
  respond = () => Response.json(replies.chat);
  expect(await (await post(p, inputs.responses)).text()).toContain(answer);
  expect(api.status().live.codex.active).toBe(1);
  release();
  let tail = "";
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    tail += new TextDecoder().decode(part.value);
  }
  expect(tail).toContain("response.completed");
  expect(sent.map(s => s.wire)).toEqual(["anthropic", "chat"]);
  expect(api.status().totals.every(v => v.requests === 1 && v.measured === 1)).toBeTrue();
});

test("cross-protocol failover requires opt-in and does not replay a failed POST", async () => {
  const p = bind("codex", "responses");
  await routing.plan({ op: "watch", tool: "codex", primary: ids.responses, backup: ids.anthropic }, desk.state().revision).run();
  respond = () => new Response(null, { status: 503 });
  for (let i = 0; i < 3; i++) expect((await post(p, inputs.responses)).status).toBe(503);
  expect(sent.map(v => v.wire)).toEqual(["responses", "responses", "responses"]);
  respond = () => Response.json(replies.anthropic);
  expect(await (await post(p, inputs.responses)).text()).toContain(answer);
  expect(sent.map(v => v.wire)).toEqual(["responses", "responses", "responses", "anthropic"]);
  expect(desk.state().active.codex).toBe(ids.anthropic);
});

test("foreign first binding can detach after history rotation, undo detach and detect native drift", () => {
  const file = config(desk.roots, "codex");
  const p = bind("codex", "anthropic");
  const before = readFileSync(file, "utf8");
  for (let i = 0; i < 16; i++) change("codex", i % 2 ? "anthropic" : "chat");
  expect(desk.state().history).toHaveLength(15);
  expect(JSON.stringify(desk.state())).not.toContain(p.key);
  desk.plan({ op: "gateway-unbind", tool: "codex" }).run();
  expect(existsSync(file)).toBeFalse();
  undo();
  expect(readFileSync(file, "utf8")).toBe(before);
  writeFileSync(file, before + "\n# external edit\n");
  expect(() => desk.plan({ op: "gateway-unbind", tool: "codex" })).toThrow("已有改动");
});
