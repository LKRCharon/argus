import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roots } from "../src/workbench/formats";
import { LocalApi } from "../src/workbench/local-api";
import { scan } from "../src/workbench/providers";
import { instance, routeFor } from "../src/workbench/scopes";
import { Edits } from "../src/workbench/storage";
import { Workbench } from "../src/workbench/workbench";

let home: string, desk: Workbench, api: LocalApi, a: string, b: string;
let delay: (() => Promise<void>) | undefined, defaults: string[];
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "argus-scope-")));
  desk = new Workbench(roots(home));
  delay = undefined;
  defaults = [];
  api = new LocalApi(desk, { result: (_, profile) => defaults.push(profile), invoke: async (_, init, p) => {
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + p.key);
    await delay?.();
    return Response.json({ model: p.model, usage: { input_tokens: 7, output_tokens: 2 } });
  } });
  desk.plan({ op: "import", profiles: ["alpha", "beta"].map(model => ({
    name: model, model, protocol: "responses", url: "https://example.org/v1", key: "secret-" + model,
  })) }).run();
  [a, b] = desk.state().providers.map(p => p.id);
});
afterEach(() => { api.close(); rmSync(home, { recursive: true, force: true }); });
function create(name: string, id: string, project?: string) {
  const p = desk.plan({ op: "scope-create", tool: "codex", name, id, project });
  expect(p.paths).toEqual([]);
  p.run();
  return desk.state().scopes.find(s => s.name === name)!.id;
}
function send(key: string, tool = "codex") {
  return fetch("http://127.0.0.1:" + desk.gatewayPort + "/" + tool + "/v1/responses", {
    method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ model: "alias", input: "fixture" }),
  });
}
const model = async (key: string) => (await (await send(key)).json() as {model: string}).model;
test("one scoped hot switch leaves other terminals, default, inflight and failover isolated", async () => {
  desk.plan({ op: "gateway-bind", tool: "codex", id: a }).run();
  const id = create("review", a);
  create("write", b);
  const g = desk.vault.load().state.gateway!;
  const [x, y] = g.scopes!.map(s => s.link.token);
  expect((await send(x, "claude")).status).toBe(401);
  const wait = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  delay = () => { started.resolve(); return wait.promise; };
  const pending = model(x);
  await started.promise;
  delay = undefined;
  desk.plan({ op: "scope-switch", scope: id, id: b }).run();
  expect(await Promise.all([model(x), model(y), model(g.links.codex!.token)])).toEqual(["beta", "beta", "alpha"]);
  wait.resolve();
  expect(await pending).toBe("alpha");
  expect(defaults).toEqual([a]);
  expect(api.status().scoped[id].requests).toBe(2);
  expect(api.status().live.codex.requests).toBe(1);
  const shown = JSON.stringify([desk.state(), api.status()]);
  expect(shown).not.toContain("argus-local-");
  expect(shown).not.toContain("secret-");
  desk.plan({ op: "scope-delete", scope: id }).run();
  expect((await send(x)).status).toBe(401);
  desk.plan({ op: "restore", id: desk.state().history[0].id }).run();
  expect(await model(x)).toBe("beta");
  expect(await model(y)).toBe("beta");
});
test("nearest canonical project wins, named sessions override it, no implicit fallback", () => {
  const root = join(home, "lib"), nested = join(root, "core"), other = join(home, "lib2");
  mkdirSync(nested, { recursive: true });
  mkdirSync(other);
  create("lib", a, root);
  create("core", b, nested);
  create("chat", a);
  const all = desk.vault.load().state.gateway!.scopes!;
  expect(routeFor(all, "codex", nested).name).toBe("core");
  expect(routeFor(all, "codex", nested, "chat").name).toBe("chat");
  expect(() => routeFor(all, "codex", nested, "typo")).toThrow();
  expect(() => routeFor(all, "codex", other)).toThrow();
  expect(() => routeFor(all, "agy", root)).toThrow();
  expect(() => create("duplicate", a, join(root, "."))).toThrow();
  expect(() => create("lib", a)).toThrow();
  expect(() => create("unsafe", a, ".")).toThrow();
  const inst = instance(desk.vault, "codex", nested, undefined, { OPENAI_API_KEY: "secret-original" });
  expect(inst.env.OPENAI_API_KEY).toBeUndefined();
  expect(inst.env.CODEX_HOME).toBe(roots(inst.home).codex);
  const profile = scan(roots(inst.home), new Edits(), "codex")[0];
  expect(profile.key).toBe(all[1].link.token);
  expect(profile.url).toStartWith("http://127.0.0.1:");
  expect(existsSync(desk.roots.codex)).toBeFalse();
  expect(() => desk.plan({ op: "forget", id: b })).toThrow();
});
test("every client gets reusable local-only settings without touching default files", () => {
  for (const tool of ["codex", "claude", "agy", "dsh"] as const) {
    desk.plan({ op: "scope-create", name: "one", tool, id: a }).run();
    const owner = instance(desk.vault, tool, home, "one", {});
    expect(instance(desk.vault, tool, home, "one", {}).home).toBe(owner.home);
    const profile = scan(roots(owner.home), new Edits(), tool)[0];
    expect(profile.key).toStartWith("argus-local-");
    expect(profile.url).toContain("127.0.0.1:");
    expect(existsSync(desk.roots[tool])).toBeFalse();
  }
});
