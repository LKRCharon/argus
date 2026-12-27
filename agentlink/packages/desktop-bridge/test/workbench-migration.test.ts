import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roots } from "../src/workbench/formats";
import { Workbench } from "../src/workbench/workbench";

let home: string, path: string, desk: Workbench;
const key = "sample-key-must-not-appear";
function edit(run: (db: Database) => void) {
  const db = new Database(path, { create: true });
  try { run(db); } finally { db.close(true); }
}
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "argus-cc-")));
  path = join(home, "cc.sqlite");
  desk = new Workbench(roots(home), path);
  edit(db => {
    db.exec("CREATE TABLE providers (id INTEGER PRIMARY KEY, app_type TEXT, name TEXT, settings_config TEXT)");
    using stmt = db.prepare("INSERT INTO providers (app_type, name, settings_config) VALUES (?,?,?)");
    const add = (tool: string, settings: unknown) => stmt.run(tool, "Example", JSON.stringify(settings));
    for (let i = 0; i < 2; i++) add("codex", {
      auth: { OPENAI_API_KEY: key }, config: 'model_provider="custom"\nmodel="demo"\n[model_providers.custom]\nbase_url="https://one.example.org/v1"',
    });
    add("claude", { env: { ANTHROPIC_BASE_URL: "https://two.example.org", ANTHROPIC_MODEL: "sonnet", ANTHROPIC_AUTH_TOKEN: key } });
    add("agy", { env: { GOOGLE_GEMINI_BASE_URL: "https://three.example.org/v1beta", GEMINI_API_KEY: key },
      gateway: { defaultModel: "flash", wireProtocol: "genai" } });
    add("dsh", { options: { baseURL: "https://four.example.org", apiKey: key },
      api: "openai-completions", models: { first: {}, second: {} } });
    add("codex", { auth: { tokens: { access_token: key } }, config: "" });
    add("claude", { env: { ANTHROPIC_AUTH_TOKEN: "PROXY_MANAGED", ANTHROPIC_BASE_URL: "https://two.example.org", ANTHROPIC_MODEL: "test" } });
    add("claude", { apiKeyHelper: "never-run", env: {} });
    stmt.run("codex", "Damaged", key);
  });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("read-only CC Switch migration supports four app types, model selection and deduplication", () => {
  const original = readFileSync(path);
  const p = desk.plan({ op: "migrate" });
  expect(p.choices!.map(x => x.tool)).toEqual(["agy", "claude", "codex", "dsh", "dsh"]);
  expect(JSON.stringify(p)).not.toContain(key);
  expect(p.notes.join()).toContain("相同配置");
  expect(desk.state().providers).toHaveLength(0);
  const selected = p.choices!.filter(x => x.model !== "first");
  p.run(selected.map(v => v.id));
  expect(desk.state().providers).toHaveLength(4);
  expect(desk.vault.load().state.profiles.find(x => x.protocol === "anthropic")?.auth).toBe("token");
  expect(desk.plan({ op: "migrate" }).choices?.map(p => p.model)).toEqual(["first"]);
  expect(JSON.stringify(desk.state())).not.toContain(key);
  expect(readFileSync(path)).toEqual(original);
  expect(existsSync(desk.roots.codex)).toBeFalse();
  expect(existsSync(desk.roots.claude)).toBeFalse();
});
test("do not import a stale selection, unlisted IDs, or create missing sources", () => {
  const p = desk.plan({ op: "migrate" });
  expect(() => p.run(["unlisted"])).toThrow();
  edit(db => db.exec("DELETE FROM providers WHERE app_type='claude'"));
  expect(() => p.run([p.choices![0].id])).toThrow("已改变");
  expect(desk.state().providers).toHaveLength(0);
  const other = new Workbench(roots(home));
  expect(() => other.plan({ op: "migrate" })).toThrow();
  expect(existsSync(join(home, ".cc-switch/cc-switch.db"))).toBeFalse();
});
