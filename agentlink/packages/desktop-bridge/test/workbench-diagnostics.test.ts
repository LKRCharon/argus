import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roots } from "../src/workbench/formats";
import { LocalApi } from "../src/workbench/local-api";
import { Workbench } from "../src/workbench/workbench";
import type { Profile } from "../src/workbench/schema";

const key = "secret-fixture";
let home: string, desk: Workbench, api: LocalApi, server: Bun.Server<undefined>;
let seen: Request[], reply: (req: Request) => Response | Promise<Response>;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "argus-diag-")));
  desk = new Workbench(roots(home));
  api = new LocalApi(desk);
  seen = [];
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    seen.push(req);
    return reply(req);
  } });
});
afterEach(() => { api.close(); server.stop(true); rmSync(home, { recursive: true, force: true }); });
function prepare(protocol: Profile["protocol"] = "chat", cap?: number) {
  desk.plan({ op: "import", profiles: [{ name: "fixture", url: server.url.origin, model: "model", protocol, key }] }).run();
  const id = desk.state().providers[0].id;
  if (cap) desk.plan({ op: "pricing", id, rates: { input: 1, output: 2, requests: cap } }).run();
  return api.diagnostics.plan({ op: "diagnose", id }, desk.state().revision);
}
const statuses = () => api.diagnostics.status()[0].checks.map(v => v.status);
const text = (code: string) => ({ choices: [{ message: { content: code }, finish_reason: "stop" }] });
for (const wire of ["responses", "anthropic", "chat", "genai"] as const) {
  test(wire + " performs fresh generation, SSE, history, function args and tool result, independent of catalog", async () => {
    const bodies: string[] = [];
    reply = async req => {
      if (req.method === "GET") return new Response(null, { status: 404 });
      const raw = await req.text();
      bodies.push(raw);
      const token = raw.match(/AW[0-9A-F]{8}/g)!.at(-1)!;
      const args = { code: token }, name = "argus_echo", id = "test", fn = bodies.length === 4;
      const msg = wire === "responses" ? { status: "completed", output: [fn ?
        { type: "function_call", call_id: id, name, arguments: JSON.stringify(args) } :
        { type: "message", content: [{ type: "output_text", text: token }] }] } :
        wire === "anthropic" ? { type: "message", content: [fn ? { type: "tool_use", name, id, input: args } :
          { type: "text", text: token }], stop_reason: fn ? "tool_use" : "end_turn" } :
        wire === "genai" ? { candidates: [{ content: { parts: [fn ? { functionCall: { name, args } } :
          { text: token }] }, finishReason: "STOP" }] } :
        fn ? { choices: [{ message: { tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] },
          finish_reason: "tool_calls" }] } : text(token);
      const value = { ...msg, usage: { input_tokens: 12, output_tokens: 3 } };
      if (bodies.length !== 2) return Response.json(value);
      const events = wire === "responses" ? [{ type: "response.output_text.delta", delta: token },
        { type: "response.completed", response: value }] : [value];
      return new Response(events.map(v => "data: " + JSON.stringify(v) + "\n\n").join(""),
        { headers: { "content-type": "text/event-stream" } });
    };
    const plan = prepare(wire);
    expect(seen).toHaveLength(0);
    expect(plan.notes.join(" ")).not.toContain(key);
    await plan.run();
    expect(seen).toHaveLength(6);
    expect(bodies[2].length).toBeGreaterThan(4096);
    expect(bodies[4].match(/AW[0-9A-F]{8}/g)?.length).toBeGreaterThan(1);
    expect(bodies.every(v => v.includes("128"))).toBeTrue();
    expect(seen[1].headers.get(wire === "anthropic" ? "x-api-key" : wire === "genai" ? "x-goog-api-key" : "authorization")).toContain(key);
    expect(statuses()).toEqual(["unsupported", ...Array(5).fill("passed")]);
    expect(api.diagnostics.status()[0].checks[2].first).toBeNumber();
    expect(api.status().totals[0]).toMatchObject({ requests: 5, measured: 5, input: 60, output: 15 });
    expect(JSON.stringify(api.diagnostics.status())).not.toContain("argus_echo");
    expect(desk.state().history).toHaveLength(0);
  });
}
test("a 200 is insufficient, non-SSE and incorrect tool args fail and no tool is run", async () => {
  reply = () => Response.json(seen.length === 5 ? { choices: [{ message: { tool_calls: [
    { id: "tool", function: { name: "argus_echo", arguments: '{"code":"wrong"}' } }] }, finish_reason: "tool_calls" }] } : text("wrong"));
  await prepare().run();
  expect(statuses()).toEqual(["unsupported", "mismatch", "not_streaming", "mismatch", "mismatch", "skipped"]);
  expect(seen).toHaveLength(5);
});
test("authentication failures stop the sequence, never echo the body or follow redirects", async () => {
  reply = req => req.method === "GET" ? Response.redirect(server.url.origin + "/different", 302) :
    new Response(key, { status: 401 });
  await prepare().run();
  expect(seen).toHaveLength(2);
  expect(statuses()).toEqual(["unsupported", "denied", ...Array(4).fill("skipped")]);
  expect(JSON.stringify(api.diagnostics.status())).not.toContain(key);
});
test("confirmed diagnostics honor existing monthly limits", async () => {
  reply = () => Response.json(text("wrong"));
  await prepare("chat", 1).run();
  expect(seen).toHaveLength(2);
  expect(statuses()[2]).toBe("budget");
});
test("reject stale previews and extra prompts before contacting the provider", async () => {
  const plan = prepare();
  const id = desk.state().providers[0].id;
  expect(() => api.diagnostics.plan({ op: "diagnose", id, input: "file" }, desk.state().revision)).toThrow();
  desk.plan({ op: "pricing", id, rates: { input: null, output: null, requests: 1 } }).run();
  await expect(Promise.resolve(plan.run())).rejects.toThrow();
  expect(seen).toHaveLength(0);
});
