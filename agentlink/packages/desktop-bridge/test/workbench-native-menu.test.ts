import { test, expect } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roots } from "../src/workbench/formats";
import { menuSnapshot, selectFromMenu } from "../src/workbench/native-menu";
import { Workbench } from "../src/workbench/workbench";
import { LocalApi } from "../src/workbench/local-api";

test("menu exposes only enabled routes and refuses stale, mismatched and unbound writes", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "argus-menu-")));
  const desk = new Workbench(roots(home)), gateway = new LocalApi(desk);
  try {
    const profiles = ["a", "b"].map(name => ({ name, url: "https://example.org/private-path", model: name,
      key: "secret-" + name, protocol: name === "a" ? "responses" : "anthropic" }));
    desk.plan({ op: "import", profiles }).run();
    const [a, b] = desk.state().providers;
    expect(menuSnapshot(desk).providers).toEqual([]);
    desk.plan({ op: "gateway-bind", tool: "codex", id: a.id }).run();
    desk.plan({ op: "scope-create", name: "docs", project: home, tool: "codex", id: a.id }).run();
    const snapshot = menuSnapshot(desk);
    expect(snapshot.routes.length).toBe(2);
    for (const value of ["argus-local-", "secret-", "private-path", home])
      expect(JSON.stringify(snapshot)).not.toContain(value);
    const action = { tool: "codex", id: b.id, revision: snapshot.revision };
    const scoped = { ...action, scope: desk.state().scopes[0].id };
    expect(() => selectFromMenu(desk, { ...scoped, tool: "claude" })).toThrow();
    expect(() => selectFromMenu(desk, { ...action, tool: "claude" })).toThrow();
    expect(() => selectFromMenu(desk, { ...action, op: "import" })).toThrow();
    selectFromMenu(desk, scoped);
    expect(desk.state().scopes[0].profile).toBe(b.id);
    expect(desk.state().links.codex?.id).toBe(a.id);
    expect(() => selectFromMenu(desk, action)).toThrow();
    selectFromMenu(desk, { ...action, revision: desk.state().revision });
    expect(desk.state().links.codex?.id).toBe(b.id);
    expect(desk.state().history[0].count).toBe(0);
    desk.plan({ op: "restore", id: desk.state().history[0].id }).run();
    expect(desk.state().links.codex?.id).toBe(a.id);
  } finally { gateway.close(); rmSync(home, { recursive: true, force: true }); }
});

test("native pipe publishes a valid handshake, accepts fragmented switches and exits on EOF", async () => {
  const file = join(import.meta.dir, "../src/workbench/serve.ts");
  const child = Bun.spawn([process.execPath, "--no-env-file", file, "--demo", "--native"], {
    stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  const reader = child.stdout.getReader(), decoder = new TextDecoder();
  let buffer = "";
  async function next() {
    while (!buffer.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw Error("unexpected EOF");
      buffer += decoder.decode(value, { stream: true });
    }
    const at = buffer.indexOf("\n"), line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    return line;
  }
  try {
    const url = new URL(await next());
    expect(await next()).toBe("GATEWAY OFF");
    expect((await next()).startsWith("ROUTES ")).toBeTrue();
    async function post(path: string, body = {}) {
      return await (await fetch(new URL("/api/" + path, url), { method: "POST", headers: {
        Origin: url.origin, Authorization: "Bearer " + url.hash.slice(1), "Content-Type": "application/json",
      }, body: JSON.stringify(body) })).json() as any;
    }
    const state = await post("state");
    const { id } = await post("plan", { revision: state.revision,
      action: { op: "gateway-bind", tool: "codex", id: state.providers[0].id } });
    await post("commit", { id });
    expect(await next()).toBe("GATEWAY ON");
    const { revision, providers } = JSON.parse((await next()).slice(7));
    const change = JSON.stringify({ revision, id: providers[1].id, tool: "codex" });
    child.stdin.write(change.slice(0, 12));
    child.stdin.flush();
    child.stdin.write(change.slice(12) + "\n" + change + "\n");
    child.stdin.flush();
    expect(JSON.parse((await next()).slice(7)).routes[0].current).toBe(providers[1].id);
    expect(await next()).toBe("SWITCH OK");
    expect(await next()).toBe("SWITCH FAILED");
    child.stdin.end();
    expect(await child.exited).toBe(0);
  } finally { child.kill(); }
}, 20_000);
