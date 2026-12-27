// Optional local integration check. Real binaries, synthetic stream responses.
// Deliberately outside bun test: installing or starting third-party CLIs is opt-in.
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { roots } from "../packages/desktop-bridge/src/workbench/formats";
import { LocalApi } from "../packages/desktop-bridge/src/workbench/local-api";
import { instance } from "../packages/desktop-bridge/src/workbench/scopes";
import { tools, tool, type Tool } from "../packages/desktop-bridge/src/workbench/schema";
import { Workbench } from "../packages/desktop-bridge/src/workbench/workbench";

const specs = {
  codex: ["responses", "gpt-5.4", "codex", "app-server", "-c", "project_doc_max_bytes=0", "-c", 'sandbox_mode="read-only"'],
  claude: ["anthropic", "claude-sonnet-4-6", "claude", "--print", "--input-format", "stream-json", "--output-format",
    "stream-json", "--verbose", "--tools", "", "--no-session-persistence"],
  agy: ["genai", "gemini-3-pro-preview", "agy", "--no-server", "--input-format", "stream-json",
    "--output-format", "stream-json", "--print-timeout", "25s", "--print", ""],
  dsh: ["chat", "deepseek-chat", "dsh", "--profile", "acp"],
} as const;

function fixture(t: Tool, model: string, answer: string) {
  const usage = { input_tokens: 10, output_tokens: 3 };
  const stream = (events: Record<string, unknown>[], end = false) => new Response(
    events.map(event => (event.type ? "event: " + event.type + "\n" : "") +
      "data: " + JSON.stringify(event) + "\n\n").join("") + (end ? "data: [DONE]\n\n" : ""),
    { headers: { "Content-Type": "text/event-stream" } });
  if (t === "codex") {
    const item = { type: "message", role: "assistant", id: "msg_" + answer, status: "completed",
      content: [{ type: "output_text", text: answer, annotations: [] }] };
    const response = { id: "resp_" + answer, object: "response", created_at: 1780000000, model,
      output: [item], status: "completed", usage: { ...usage, total_tokens: 13 } };
    return stream([
      { type: "response.created", response: { ...response, output: [], status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", delta: answer, item_id: item.id, content_index: 0, output_index: 0 },
      { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response },
    ]);
  }
  if (t === "claude") return stream([
    { type: "message_start", message: { id: "msg_" + answer, type: "message", model, role: "assistant",
      content: [], usage, stop_reason: null, stop_sequence: null } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
    { type: "message_stop" },
  ]);
  if (t === "agy") return stream([{ candidates: [{ content: { role: "model", parts: [{ text: answer }] },
    finishReason: "STOP", index: 0 }], modelVersion: model,
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 } }]);
  const chat = { id: "chatcmpl-" + answer, model, created: 1780000000, object: "chat.completion.chunk" };
  return stream([
    { ...chat, choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: null }] },
    { ...chat, choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
  ], true);
}

async function verify(t: Tool) {
  const [, alias, binary, ...args] = specs[t];
  const executable = Bun.which(binary);
  assert(executable, "Install " + binary + " on PATH or select another client.");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "argus-client-")));
  const cwd = join(home, "workspace");
  mkdirSync(cwd);
  if (t === "dsh") {
    const dir = join(home, ".dsh/profiles/acp");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "cordis.patch.yml"), "- id: acp\n  config:\n    provider: argus\n    model: " + alias + "\n");
  }
  const desk = new Workbench(roots(home)), api = new LocalApi(desk);
  const received = new Set<string>();
  const order: Tool[] = ["codex", "claude", "dsh", "agy"];
  const route: Tool[] = toolTurn ? ["codex", "claude", "dsh"] : cross ? [t, ...order.filter(x => x !== t), t] : [t, t];
  const servers = route.map((target, index) => {
    const name = String.fromCharCode(65 + index);
    const [protocol, targetModel] = specs[target];
    const key = "sk-fixture-" + t + "-" + name, model = target === t && index ? "alternate-" + alias : targetModel;
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0, development: false,
      async fetch(req) {
        const body = await req.json() as { model?: string; messages?: any[]; tools?: any[] };
        const path = new URL(req.url).pathname;
        const h = req.headers;
        if ((target === "agy" ? !path.includes("/models/" + model + ":") : body.model !== model) ||
          !(h.get("authorization") === "Bearer " + key || h.get("x-api-key") === key || h.get("x-goog-api-key") === key))
          return new Response(null, { status: 400 });
        if (toolTurn && index === 2) {
          const call = body.messages?.find(m => m.role === "assistant" && m.tool_calls)?.tool_calls[0];
          const result = body.messages?.find(m => m.role === "tool");
          if (call?.id !== "toolu_fixture" || call.function.name !== "argus_fixture" ||
            JSON.parse(call.function.arguments).n !== 7 || result?.tool_call_id !== call.id ||
            !result.content.includes("fixture-result-7")) return new Response(null, { status: 422 });
        } else if (index && !JSON.stringify(body).includes("OK-" + String.fromCharCode(64 + index)))
          return new Response(null, { status: 422 });
        received.add(name);
        if (toolTurn && index === 1) {
          if (!body.tools?.some(tool => tool.name === "argus_fixture" && tool.input_schema?.properties?.n))
            return new Response(null, { status: 422 });
          const events = [
            { type: "message_start", message: { type: "message", role: "assistant", content: [], usage: { input_tokens: 15 } } },
            { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_fixture", name: "argus_fixture", input: {} } },
            { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"n":' } },
            { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "7}" } },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
            { type: "message_stop" },
          ];
          return new Response(events.map(v => "event: " + v.type + "\ndata: " + JSON.stringify(v) + "\n\n").join(""),
            { headers: { "Content-Type": "text/event-stream" } });
        }
        return fixture(target, model, "OK-" + name);
      },
    });
    const url = server.url.origin + (protocol === "responses" || protocol === "chat" ? "/v1" : "");
    return { server, profile: { name, protocol, url, model, key } };
  });
  try {
    desk.plan({ op: "import", profiles: servers.map(s => s.profile) }).run();
    const providers = desk.state().providers;
    desk.plan(scoped ? { op: "scope-create", tool: t, name: "review", id: providers[0].id } :
      { op: "gateway-bind", tool: t, id: providers[0].id }).run();
    const scope = desk.state().scopes[0]?.id;
    const proxy = "http://127.0.0.1:1", local = "127.0.0.1,localhost";
    const child = Bun.spawn([executable, ...args], {
      cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore",
      env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: join(home, ".codex"), DSH_HOME: join(home, ".dsh"),
        ...(scoped ? instance(desk.vault, t, cwd, "review", {}).env : {}),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1",
        NO_PROXY: local, no_proxy: local, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
        LANG: "C.UTF-8", TERM: "dumb" },
    });
    const timer = setTimeout(() => child.kill(), 45_000);
    const send = (value: unknown) => { child.stdin.write(JSON.stringify(value) + "\n"); child.stdin.flush(); };
    const rpc = (id: number, method: string, params: unknown) => send({ jsonrpc: "2.0", id, method, params });
    let session = "", round = 0, answered = false;
    function prompt() {
      const text = "Return OK " + (round + 1);
      if (t === "codex") rpc(3 + round, "turn/start", { threadId: session, input: [{ type: "text", text, text_elements: [] }] });
      if (t === "dsh") rpc(3 + round, "session/prompt", { sessionId: session, prompt: [{ type: "text", text }] });
      if (t === "agy") send({ event: "user", message: { content: text } });
      if (t === "claude") send({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: session });
    }
    function event(v: any) {
      assert(!v.error, "Client protocol error");
      if (toolTurn && v.method === "item/tool/call") {
        // A pure fixture registered by this test. Never answer permission
        // prompts or dispatch a command to the host.
        assert(round === 1 && v.params.threadId === session && v.params.tool === "argus_fixture" &&
          v.params.callId === "toolu_fixture" && v.params.arguments?.n === 7 && received.has("B"));
        const change = desk.plan({ op: "switch", tool: t, id: providers[++round].id });
        assert.equal(change.paths.length, 0);
        change.run();
        send({ jsonrpc: "2.0", id: v.id, result: {
          success: true, contentItems: [{ type: "inputText", text: "fixture-result-7" }],
        } });
        return;
      }
      if (t === "codex" && !v.method && v.id === 1) {
        send({ method: "initialized" });
        rpc(2, "thread/start", { cwd, sandbox: "read-only", ephemeral: true,
          ...(toolTurn && { dynamicTools: [{ type: "function", name: "argus_fixture", description: "Synthetic test fixture",
            inputSchema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] }, deferLoading: false }] }) });
      }
      if (t === "dsh" && v.id === 1) rpc(2, "session/new", { cwd, mcpServers: [] });
      if ((t === "codex" || t === "dsh") && !v.method && v.id === 2) {
        session = t === "codex" ? v.result.thread.id : v.result.sessionId;
        prompt();
      }
      const id = v.session_id ?? v.conversation_id ?? v.result?.conversation_id ?? v.params?.threadId ?? v.params?.sessionId;
      if (id) {
        if (session) assert.equal(id, session, "client opened a different conversation");
        session = id;
      }
      const name = providers[round].name;
      if (JSON.stringify(v).includes("OK-" + name)) answered = true;
      const done = t === "codex" ? v.method === "turn/completed" : t === "dsh" ? v.id === 3 + round :
        t === "agy" ? v.event === "result" : v.type === "result";
      if (!done) return;
      assert(session && answered && received.has(name),
        t + " missing " + providers[round].protocol + " fixture reply on turn " + (round + 1));
      if (++round === route.length) return;
      const plan = desk.plan(scoped ? { op: "scope-switch", scope, id: providers[round].id } :
        { op: "switch", tool: t, id: providers[round].id });
      assert.equal(plan.paths.length, 0);
      plan.run();
      answered = false;
      prompt();
    }
    try {
      if (t === "codex") rpc(1, "initialize", { clientInfo: { name: "argus-fixture", version: "0.0.1" },
        ...(toolTurn && { capabilities: { experimentalApi: true } }) });
      else if (t === "dsh") rpc(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
      else prompt();
      let buffer = "";
      const decoder = new TextDecoder();
      const reader = child.stdout.getReader();
      outer: while (round < route.length) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line.startsWith("{")) event(JSON.parse(line));
          if (round === route.length) break outer;
        }
      }
      assert.equal(round, route.length, t + " closed or timed out before all replies");
      console.log(t + " passed · one process, one conversation · " + providers.map(p => p.protocol).join(" → "));
    } finally {
      clearTimeout(timer);
      child.kill();
      await child.exited;
    }
  } finally {
    api.close();
    servers.forEach(s => s.server.stop(true));
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

const cross = process.argv.includes("--cross");
const toolTurn = process.argv.includes("--tool-turn");
const scoped = process.argv.includes("--scoped");
const requested = toolTurn ? ["codex"] : process.argv.slice(2).filter(v => v !== "--cross" && v !== "--scoped");
for (const t of requested.length ? requested.map(v => tool.parse(v)) : tools) await verify(t);
