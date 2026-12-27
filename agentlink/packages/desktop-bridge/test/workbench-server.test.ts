import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seed } from "../src/workbench/demo";
import { roots } from "../src/workbench/formats";
import { serve } from "../src/workbench/serve";
import { Workbench } from "../src/workbench/workbench";

test("loopback UI isolates browser origins, protects keys and consumes plans exactly once", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "argus-demo-test-")));
  const desk = new Workbench(roots(home));
  const server = await serve(desk, seed(desk), true);
  try {
    const url = new URL(server.url);
    const call = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
      fetch(new URL("/api/" + path, url), { method: "POST", headers: {
        "Content-Type": "application/json", Authorization: "Bearer " + url.hash.slice(1), Origin: url.origin, ...headers,
      }, body: JSON.stringify(body) });
    for (const path of ["/", "/app.js", "/style.css", "/icon.png"]) {
      const asset = await fetch(new URL(path, url));
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect((await asset.arrayBuffer()).byteLength).toBeGreaterThan(100);
    }
    expect((await call("state", {}, { Origin: "https://example.org" })).status).toBe(403);
    expect((await call("state", {}, { Authorization: "" })).status).toBe(403);
    expect((await call("state", {}, { "X-Forwarded-For": "127.0.0.1" })).status).toBe(403);
    expect((await fetch(new URL("/api/state", url))).status).toBe(403);
    const data = await (await call("state")).json() as ReturnType<Workbench["state"]>;
    expect(data.providers.length).toBe(8);
    expect(JSON.stringify(data)).not.toContain("example-0");
    const update = { revision: data.revision, action: { op: "switch", tool: "codex", id: data.providers[4].id } };
    const preview = await (await call("plan", update)).json() as { id: string };
    expect(JSON.stringify(preview)).not.toContain("example-4");
    const results = await Promise.all([call("commit", { id: preview.id }), call("commit", { id: preview.id })]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(desk.state().active.codex).toBe(data.providers[4].id);
    expect((await call("plan", update)).status).toBe(409);
    const error = await call("plan", { revision: desk.state().revision,
      action: { op: "import", profiles: [{ key: "PRIVATE_FIXTURE" }] } });
    expect(error.status).toBe(409);
    expect(await error.text()).not.toContain("PRIVATE_FIXTURE");
    const plan = async (action: unknown) => await (await call("plan", { action, revision: desk.state().revision })).json() as {
      id: string; choices: { id: string }[];
    };
    const migrate = await plan({ op: "migrate" });
    expect(migrate.choices.length).toBe(2);
    expect(JSON.stringify(migrate)).not.toContain("demo-migration-only");
    expect((await call("commit", { id: migrate.id, ids: [migrate.choices[0].id] })).status).toBe(200);
    expect(desk.state().providers.length).toBe(9);
    const watch = await plan({ op: "watch", tool: "codex", primary: data.providers[4].id, backup: data.providers[0].id });
    expect((await call("commit", { id: watch.id })).status).toBe(200);
    expect((await call("outage", { tool: "codex" })).status).toBe(200);
    expect(desk.state().active.codex).toBe(data.providers[0].id);
    const restore = await plan({ op: "restore", id: desk.state().history[0].id });
    expect((await call("commit", { id: restore.id })).status).toBe(200);
    expect(desk.state().active.codex).toBe(data.providers[4].id);
  } finally {
    server.stop();
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);
