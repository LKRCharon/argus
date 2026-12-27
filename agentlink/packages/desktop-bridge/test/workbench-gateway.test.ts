import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, roots } from "../src/workbench/formats";
import { UsageReader } from "../src/workbench/gateway-usage";
import { modelBody } from "../src/workbench/gateway-wire";
import { LocalApi } from "../src/workbench/local-api";
import { scan } from "../src/workbench/providers";
import { Routing } from "../src/workbench/routing";
import { type Tool, type Profile } from "../src/workbench/schema";
import { Edits } from "../src/workbench/storage";
import { Workbench } from "../src/workbench/workbench";

type Wire = Profile["protocol"];
type Seen = { path: string; headers: Headers; body: any };
let home: string, desk: Workbench, api: LocalApi, origins: Bun.Server<undefined>[], seen: Seen[];
let reply: (site: string, req: Request) => Response;
let routing: Routing;
const usage = { input_tokens: 120, output_tokens: 40 };
const key = (site: string) => "fixture-only-" + site;
const route = (t: Tool) => scan(desk.roots, new Edits(), t)[0];
const paths = { responses: "/responses", anthropic: "/v1/messages", chat: "/chat/completions",
  genai: "/v1beta/models/initial:streamGenerateContent?alt=sse" };
const auth = (p: Profile): Record<string, string> => p.protocol === "anthropic" ? { "x-api-key": p.key } :
  p.protocol === "genai" ? { "x-goog-api-key": p.key } : { authorization: "Bearer " + p.key };
function post(p: Profile, options: RequestInit = {}, suffix?: string) {
  const path = suffix ?? (p.protocol === "chat" && !p.url.endsWith("/v1") ? "/v1" : "") + paths[p.protocol];
  const headers = new Headers(auth(p));
  headers.set("content-type", "application/json");
  new Headers(options.headers).forEach((v, k) => headers.set(k, v));
  return fetch(p.url + path, { method: "POST", body: JSON.stringify({ model: p.model, stream: true, input: "private" }),
    ...options, headers });
}
function prepare(t: Tool = "codex", protocol: Wire = "responses") {
  const base = origins.map((server, i) => ({
    name: i ? "B" : "A", protocol, model: i ? "replacement" : "initial", key: key(i ? "B" : "A"),
    url: server.url.origin + (["chat", "responses"].includes(protocol) ? "/v1" : ""),
  }));
  desk.plan({ op: "import", profiles: base }).run();
  const [a, b] = desk.state().providers.map(p => p.id);
  const bind = desk.plan({ op: "gateway-bind", tool: t, id: a });
  bind.run();
  const p = route(t);
  const files = bind.paths.map(row => join(home, row.file.slice(2)));
  const snapshot = () => files.map(file => [statSync(file).mtimeMs, readFileSync(file, "utf8")]);
  const change = () => desk.plan({ op: "switch", tool: t, id: b });
  return { a, b, p, change, snapshot };
}
const undo = () => desk.plan({ op: "restore", id: desk.state().history[0].id }).run();

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "argus-gateway-")));
  desk = new Workbench(roots(home));
  seen = [];
  reply = site => Response.json({ site, usage });
  origins = ["A", "B"].map(site => Bun.serve({
    hostname: "127.0.0.1", port: 0, development: false,
    async fetch(req) {
      seen.push({ path: new URL(req.url).pathname + new URL(req.url).search, headers: req.headers, body: await req.json() });
      return reply(site, req);
    },
  }));
  routing = new Routing(desk, async p => ({ id: p.id, status: "ready", ms: 1, at: Date.now() }));
  api = new LocalApi(desk, { result: (t, id, code) => routing.observe(t, id, code) });
});
afterEach(() => {
  api.close();
  routing.close();
  origins.forEach(s => s.stop(true));
  rmSync(home, { force: true, recursive: true, maxRetries: 3 });
});

for (const [tool, wire] of [
  ["codex", "responses"], ["claude", "anthropic"], ["agy", "genai"], ["agy", "chat"],
  ["dsh", "chat"], ["dsh", "responses"], ["dsh", "anthropic"],
] as const) {
  test(tool + " / " + wire + " keeps its native key, model and file bytes through switch and undo", async () => {
    const { a, b, p, change, snapshot } = prepare(tool, wire);
    const before = snapshot();
    expect(p.url).toStartWith("http://127.0.0.1:" + api.status().port + "/" + tool);
    expect(p.key).toStartWith("argus-local-");
    expect(JSON.stringify(before)).not.toContain(key("A"));
    expect(JSON.stringify(desk.state())).not.toContain(p.key);
    expect(() => desk.plan({ op: "scan", tool })).toThrow();
    expect(await (await post(p)).json()).toEqual({ site: "A", usage });
    const next = change();
    expect(next.paths).toEqual([]);
    next.run();
    expect(desk.state().active[tool]).toBe(b);
    expect(await (await post(p)).json()).toEqual({ site: "B", usage });
    expect(seen[1].path).toBe(wire === "genai" ? paths.genai.replace("initial", "replacement") :
      (wire === "anthropic" ? "" : "/v1") + paths[wire]);
    if (wire !== "genai") expect(seen[1].body.model).toBe("replacement");
    expect(seen[1].body.input).toBe("private");
    const header = wire === "anthropic" ? "x-api-key" : wire === "genai" ? "x-goog-api-key" : "authorization";
    expect(seen[1].headers.get(header)).toBe((header === "authorization" ? "Bearer " : "") + key("B"));
    undo();
    expect(desk.state().active[tool]).toBe(a);
    expect(await (await post(p)).json()).toEqual({ site: "A", usage });
    expect(snapshot()).toEqual(before);
    expect(api.status().totals.find(v => v.profile === a)?.requests).toBe(2);
  });
}

test("two HTTP requests on the very same TCP socket reach different servers", async () => {
  const { p, change } = prepare();
  const { port } = api.status();
  const socket = connect({ host: "127.0.0.1", port: port! });
  const body = JSON.stringify({ model: "initial" });
  const wire = ["POST /codex/v1/responses HTTP/1.1", "Host: 127.0.0.1:" + port, "Authorization: Bearer " + p.key,
    "Connection: keep-alive", "Content-Type: application/json", "Content-Length: " + body.length, "", body].join("\r\n");
  try {
    await new Promise<void>((resolve, reject) => {
      let raw = "", sent = false;
      socket.setTimeout(3000, () => reject(Error("no response on persistent connection")));
      socket.once("error", reject);
      socket.once("close", () => reject(Error("unexpected disconnect")));
      socket.on("data", bytes => {
        raw += bytes.toString();
        if (!sent && raw.includes('"site":"A"')) {
          sent = true;
          change().run();
          socket.write(wire);
        } else if (sent && raw.includes('"site":"B"')) resolve();
      });
      socket.write(wire);
    });
    expect(seen.map(x => x.body.model)).toEqual(["initial", "replacement"]);
  } finally { socket.destroy(); }
});

test("a new request finishes on B before the original SSE stream finishes on A", async () => {
  const { p, a, b, change } = prepare();
  const first = 'data: {"delta":"one"}' + "\n\n";
  const last = 'data: {"response":{"usage":{"input_tokens":92,"output_tokens":11}}}' + "\n\n";
  let finish!: () => void;
  reply = site => site === "A" ? new Response(new ReadableStream({
    start(writer) {
      writer.enqueue(Buffer.from(first));
      finish = () => { writer.enqueue(Buffer.from(last)); writer.close(); };
    },
  }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }) : Response.json({ site, usage });
  const reader = (await post(p)).body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(first);
  change().run();
  expect(await (await post(p)).json()).toEqual({ site: "B", usage });
  expect(api.status().live.codex.active).toBe(1);
  finish();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(last);
  expect((await reader.read()).done).toBe(true);
  expect(api.status().totals.find(row => row.profile === a)?.input).toBe(92);
  expect(api.status().totals.find(row => row.profile === b)?.input).toBe(120);
  expect(api.status().live.codex.active).toBe(0);
});

test("local tokens are tool-scoped, browser requests and redirects are refused, secrets stay local", async () => {
  const { p, a } = prepare();
  desk.plan({ op: "gateway-bind", tool: "dsh", id: a }).run();
  const other = route("dsh");
  expect((await post({ ...other, key: p.key })).status).toBe(401);
  expect((await post(p, { headers: { origin: "https://example.org" } })).status).toBe(403);
  expect((await post(p, { headers: { "x-forwarded-for": "fixture" } })).status).toBe(403);
  expect((await post(p, {}, "/admin")).status).toBe(404);
  expect((await post(p, { body: "{" })).status).toBe(400);
  const models = await fetch(p.url + "/models", { headers: auth(p) });
  expect(await models.text()).toContain("initial");
  expect(seen).toHaveLength(0);
  reply = () => Response.redirect(origins[1].url, 307);
  const denied = await post(p, { headers: { cookie: "private", "x-account": "private" } }, "/responses?token=sensitive");
  expect(denied.status).toBe(502);
  expect(await denied.text()).not.toContain("sensitive");
  expect(seen[0].headers.has("cookie")).toBeFalse();
  expect(seen[0].headers.has("x-account")).toBeFalse();
  expect(seen[0].path).toBe("/v1/responses");
  expect(seen).toHaveLength(1);
  reply = () => new Response("sensitive", { status: 401 });
  const rejected = await post(p);
  expect(rejected.status).toBe(401);
  expect(await rejected.text()).not.toContain("sensitive");
});

test("monthly cap is shared across tools, reserved before dispatch and retained after restart", async () => {
  const { p, a } = prepare();
  desk.plan({ op: "gateway-bind", tool: "dsh", id: a }).run();
  desk.plan({ op: "pricing", id: a, rates: { input: 1, output: 3, requests: 1 } }).run();
  const other = route("dsh");
  const results = await Promise.all([post(p), post(other)]);
  await Promise.all(results.map(r => r.text()));
  expect(results.map(r => r.status).sort()).toEqual([200, 429]);
  expect(seen).toHaveLength(1);
  expect(api.status().totals[0]).toMatchObject({ requests: 1, priced: 1, measured: 1, usd: 0.00024 });
  const port = api.status().port;
  api.close();
  await Bun.sleep(30);
  desk = new Workbench(roots(home));
  api = new LocalApi(desk);
  expect(api.status().port).toBe(port);
  expect((await post(p)).status).toBe(429);
  expect(seen).toHaveLength(1);
  desk.plan({ op: "pricing", id: a, rates: { input: 1, output: 3, requests: null } }).run();
  reply = () => Response.json({ data: "no usage here" });
  await (await post(p)).text();
  expect(api.status().totals[0]).toMatchObject({ requests: 2, measured: 1, priced: 1 });
  const db = readFileSync(join(desk.vault.dir, "gateway-usage.sqlite"));
  for (const value of ["private", "no usage here", p.key, key("A")]) expect(db.includes(value)).toBeFalse();
});

test("cross-protocol switch keeps the native wire and unbinding revokes the local token", async () => {
  const { p, change } = prepare("agy", "genai");
  desk.plan({ op: "import", profiles: [{ protocol: "chat", name: "C", url: origins[0].url.origin, model: "c", key: "c" }] }).run();
  desk.plan({ op: "switch", tool: "agy", id: desk.state().providers[2].id }).run();
  expect(desk.state().links.agy?.protocol).toBe("genai");
  expect(route("agy")).toEqual(p);
  undo();
  desk.plan({ op: "gateway-unbind", tool: "agy" }).run();
  expect((await post(p)).status).toBe(401);
  expect(route("agy").key).toBe(key("A"));
  undo();
  expect((await post(p)).status).toBe(200);
  const plan = change();
  appendFileSync(config(desk.roots, "agy"), "!");
  expect(() => plan.run()).toThrow();
  expect(seen).toHaveLength(1);
});

test("opt-in failover checks a healthy standby after three bad requests without replaying any", async () => {
  const { p, a, b, snapshot } = prepare();
  const original = snapshot();
  await routing.plan({ op: "watch", tool: "codex", primary: a, backup: b }, desk.state().revision).run();
  for (const code of [503, 401, 429, 503, 502]) {
    reply = () => new Response(null, { status: code });
    expect((await post(p)).status).toBe(code);
  }
  expect(seen.map(s => s.body.model)).toEqual(Array(5).fill("initial"));
  expect(desk.state().active.codex).toBe(b);
  expect(routing.status().policies[0].status).toBe("switched");
  reply = site => Response.json({ site, usage });
  expect(await (await post(p)).json()).toEqual({ site: "B", usage });
  expect(snapshot()).toEqual(original);
});

test("only the root model changes, retaining tool JSON and integers larger than 2^53", async () => {
  const { p } = prepare();
  const request = (body: string) => modelBody(new Request(p.url, { method: "POST", body }), p);
  const raw = '{"id":9007199254740993, "nested":[{"model":"inner"}],"x":"model","mo\\u0064el": "old"}';
  expect(await request(raw)).toBe(raw.replace('"old"', '"initial"'));
  expect(await request('{"id":9007199254740993}')).toBe('{"model":"initial","id":9007199254740993}');
  expect(await request("{}")).toBe('{"model":"initial"}');
  await expect(request('{"model":"a","model":"b"}')).rejects.toThrow("invalid_model");
});

test("a client disconnect cancels the upstream stream and releases its live counter", async () => {
  const { p } = prepare();
  let cancelled = false;
  reply = (_, req) => {
    req.signal.addEventListener("abort", () => { cancelled = true; });
    return new Response(new ReadableStream({
      start(writer) { writer.enqueue(Buffer.from("data: {}\n\n")); },
      cancel() { cancelled = true; },
    }), { headers: { "Content-Type": "text/event-stream" } });
  };
  const abort = new AbortController();
  const reader = (await post(p, { signal: abort.signal })).body!.getReader();
  await reader.read();
  abort.abort();
  await reader.cancel().catch(() => {});
  for (let i = 0; i < 100 && (!cancelled || api.status().live.codex.active); i++) await Bun.sleep(10);
  expect(cancelled).toBeTrue();
  expect(api.status().live.codex.active).toBe(0);
  expect(api.status().totals[0].errors).toBe(1);
});

test("fragmented usage reports are cumulative, never guessed or double-counted", () => {
  const read = (...messages: unknown[]) => {
    const reader = new UsageReader(true);
    for (const msg of messages) {
      const bytes = Buffer.from("data: " + JSON.stringify(msg) + "\r\n\r\n");
      reader.push(bytes.subarray(0, 12));
      reader.push(bytes.subarray(12));
    }
    return reader.finish();
  };
  expect(read({ message: { usage: { input_tokens: 20, cache_read_input_tokens: 3 } } }, { usage: { output_tokens: 5 } }))
    .toEqual({ input: 23, output: 5 });
  expect(read({ usage: { prompt_tokens: 10, completion_tokens: 3 } }, { usage: { prompt_tokens: 10, completion_tokens: 7 } }))
    .toEqual({ input: 10, output: 7 });
  expect(read({ usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, thoughtsTokenCount: 6 } }))
    .toEqual({ input: 9, output: 10 });
  expect(read({ incomplete: true })).toBeUndefined();
});
