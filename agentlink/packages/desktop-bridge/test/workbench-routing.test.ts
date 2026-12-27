import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roots, config } from "../src/workbench/formats";
import { measure, type Outcome, type Probe } from "../src/workbench/health";
import { Workbench } from "../src/workbench/workbench";
import { Routing } from "../src/workbench/routing";

let home: string, desk: Workbench, primary: string, backup: string, now: number;
const sample = { name: "One", protocol: "responses", model: "test-1", url: "https://one.example.org/v1", key: "fixture-key-only" };
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "argus-route-")));
  desk = new Workbench(roots(home));
  desk.plan({ op: "import", profiles: [sample, { ...sample, name: "Two", url: "https://two.example.org/v1", key: "other-key" },
    { ...sample, name: "Third", protocol: "anthropic" }] }).run();
  [primary, backup] = desk.state().providers.map(p => p.id);
  desk.plan({ op: "switch", tool: "codex", id: primary }).run();
  now = Date.now();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const action = () => ({ op: "watch", tool: "codex", primary, backup });
async function monitor(a: Outcome[], b: Outcome[] = []) {
  let calls = 0;
  const probe: Probe = async p => {
    calls++;
    return { id: p.id, status: (p.id === primary ? a : b).shift() ?? "ready", ms: 16, at: now };
  };
  const routes = new Routing(desk, probe, () => now);
  const plan = routes.plan(action(), desk.state().revision);
  expect(calls).toBe(0);
  expect(JSON.stringify(plan)).not.toContain(sample.key);
  await plan.run();
  return { routes, calls: () => calls, async tick() { now += 60_000; await routes.tick(); } };
}

test("real HTTP catalog GET carries the expected credential only and never follows redirects", async () => {
  let redirected = 0;
  const requests: Request[] = [];
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname === "/leak") { redirected++; return Response.json({}); }
    requests.push(req);
    if (req.headers.get("authorization") === "Bearer redirect")
      return Response.redirect(new URL("/leak", req.url));
    return Response.json({ data: [{ id: sample.model }], models: [{ name: "models/" + sample.model }] });
  } });
  try {
    const profile = desk.vault.load().state.profiles[0];
    const signal = new AbortController().signal;
    for (const [protocol, auth, route, header, credential] of [
      ["responses", "apiKey", "/v1/models", "authorization", "Bearer fixture-key-only"],
      ["chat", "apiKey", "/models", "authorization", "Bearer fixture-key-only"],
      ["anthropic", "apiKey", "/v1/models", "x-api-key", "fixture-key-only"],
      ["anthropic", "token", "/v1/models", "authorization", "Bearer fixture-key-only"],
      ["genai", "apiKey", "/v1beta/models", "x-goog-api-key", "fixture-key-only"],
    ] as const) {
      const url = srv.url.origin + (protocol === "responses" ? "/v1" : "");
      const s = await measure({ ...profile, url, protocol, auth }, signal);
      expect(s.status).toBe("ready");
      const req = requests.at(-1)!;
      expect(req.method).toBe("GET");
      expect(req.url).toBe(srv.url.origin + route);
      expect(req.headers.get(header)).toBe(credential);
      expect(JSON.stringify(s)).not.toContain(credential);
    }
    expect((await measure({ ...profile, key: "redirect", url: srv.url.origin }, signal)).status).toBe("unsupported");
    expect(redirected).toBe(0);
  } finally { srv.stop(true); }
});

test("invalid and oversized catalogs cannot count as healthy", async () => {
  const p = desk.vault.load().state.profiles[0], signal = new AbortController().signal;
  for (const [response, status] of [[new Response("bad"), "unsupported"], [new Response("{}", {
    headers: { "content-length": "4000000" } }), "unsupported"], [Response.json({ data: [] }), "unlisted"],
    [new Response("", { status: 403 }), "denied"], [new Response("", { status: 429 }), "limited"],
    [new Response("", { status: 502 }), "unavailable"]] as const)
    expect((await measure(p, signal, async () => response)).status).toBe(status);
});
test("trigger once after three consecutive retryable failures, preserve rollback and never replay a prompt", async () => {
  const { routes, tick, calls } = await monitor(["timeout", "unavailable", "limited"]);
  await routes.tick();
  expect(calls()).toBe(2);
  await tick();
  expect(desk.state().active.codex).toBe(primary);
  await tick();
  expect(desk.state().active.codex).toBe(backup);
  expect(routes.status().policies[0].status).toBe("switched");
  await tick();
  expect(calls()).toBe(6);
  desk.plan({ op: "restore", id: desk.state().history[0].id }).run();
  expect(desk.state().active.codex).toBe(primary);
});
test("401, missing model, transient recovery or unhealthy backup prevent a switch", async () => {
  const { tick } = await monitor(["denied", "network", "limited", "unlisted", "ready", "network", "network", "network"],
    ["ready", "ready", "ready", "ready", "ready", "ready", "ready", "unlisted"]);
  for (let n = 0; n < 7; n++) await tick();
  expect(desk.state().active.codex).toBe(primary);
});
test("an edit outside Argus between polls blocks automatic changes even to unrelated fields", async () => {
  const { routes, tick } = await monitor(["network", "network", "network"]);
  await tick();
  const path = config(desk.roots, "codex");
  appendFileSync(path, "\n# external\n");
  await tick();
  expect(routes.status().policies[0].status).toBe("paused");
  expect(readFileSync(path, "utf8")).toContain("# external");
  expect(desk.state().active.codex).toBe(primary);
});
test("stopping a running check invalidates its late result and no cross-protocol backup is accepted", async () => {
  const block = Promise.withResolvers<void>();
  let count = 0;
  const routes = new Routing(desk, async p => {
    if (++count > 4) await block.promise;
    return { id: p.id, at: now, status: p.id === primary ? "network" : "ready", ms: 3 };
  }, () => now);
  const state = desk.state();
  expect(() => routes.plan({ ...action(), backup: state.providers[2].id }, state.revision)).toThrow();
  await routes.plan(action(), state.revision).run();
  now += 60_000;
  await routes.tick();
  now += 60_000;
  const tick = routes.tick();
  routes.stop("codex");
  block.resolve();
  await tick;
  expect(desk.state().active.codex).toBe(primary);
  expect(routes.status().policies).toHaveLength(0);
  expect(count).toBe(6);
});
test("manual checks are scoped to the requested IDs and never increment a watch", async () => {
  const { routes, calls } = await monitor(["network", "unavailable", "timeout"]);
  await expect(routes.demoOutage("codex")).rejects.toThrow();
  const plan = routes.plan({ op: "measure", ids: [primary, primary] }, desk.state().revision);
  await plan.run();
  expect(calls()).toBe(3);
  expect(routes.status().policies[0].failures).toBe(1);
  expect(desk.state().active.codex).toBe(primary);
});
