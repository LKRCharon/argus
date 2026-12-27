import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config, roots, toml } from "../src/workbench/formats";
import { active, scan, switchProvider } from "../src/workbench/providers";
import { provider, type Saved } from "../src/workbench/schema";
import { Edits, Vault } from "../src/workbench/storage";

let home: string;
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), "argus-test-"))); });
afterEach(() => rmSync(home, { recursive: true, force: true }));
const base: Saved = { name: "Edge", url: "https://api.example.org/v1", model: "test-1",
  key: "dummy-test-key", auth: "apiKey", id: crypto.randomUUID(), protocol: "responses" };

for (const [tool, protocol] of [["codex", "responses"], ["claude", "anthropic"], ["agy", "chat"],
  ["agy", "genai"], ["dsh", "responses"], ["dsh", "anthropic"], ["dsh", "chat"]] as const) {
  test(tool + " round trip " + protocol, () => {
    const r = roots(home), vault = new Vault(home);
    const file = tool === "dsh" ? join(r.dsh, ".credentials.yaml") : config(r, tool);
    mkdirSync(r[tool], { recursive: true });
    writeFileSync(file, tool === "codex" ? '# keep\nmodel = "before"\n[other]\nn = 1\n' :
      tool === "dsh" ? "version: 1\nrecords: { other: {} }\n" : '{\n  // keep\n  "other": true\n}');
    for (const model of ["first", "second"]) {
      const p = { ...base, protocol, model, key: model + base.key };
      const e = new Edits(), { state, revision } = vault.load();
      switchProvider(r, e, tool, p);
      vault.commit(revision, state, e, "switch", false, false);
      expect(scan(r, new Edits(), tool)[0]?.key).toBe(p.key);
      expect(active(r, tool, [p])).toBe(p.id);
      const result = readFileSync(file, "utf8");
      expect(result).toContain("other");
      if (tool === "codex") expect(toml(result).other.n).toBe(1);
      if (tool !== "dsh") expect(result).toContain("// keep".slice(tool === "codex" ? 2 : 0));
      if (model === "second") expect(result).not.toContain("first" + base.key);
      if (tool === "dsh") expect(readFileSync(join(r.dsh, "profiles/web/cordis.patch.yml"), "utf8")).not.toContain(p.key);
    }
    expect(readFileSync(join(vault.dir, "vault.v1"), "utf8")).not.toContain(base.key);
  });
}

test("a failing second write compensates the first one and keeps the previous vault", () => {
  const v = new Vault(home), e = new Edits(), path = join(home, "first");
  e.set(path, "edited");
  e.set(join(home, "second"), "x".repeat(2 ** 21 + 1));
  expect(() => v.commit(null, v.load().state, e, "test", false, false)).toThrow();
  expect(existsSync(path)).toBeFalse();
  expect(v.load().state.pending).toBeUndefined();
  expect(v.load().state.history).toHaveLength(0);
});
test("hard links, insecure endpoints, incompatible protocols and global DSH overrides stop a plan", () => {
  const r = roots(home), e = new Edits();
  writeFileSync(join(home, "a"), "secret");
  linkSync(join(home, "a"), join(home, "b"));
  expect(() => e.get(join(home, "b"))).toThrow();
  const { id, ...profile } = base;
  for (const url of ["http://example.org", "https://u:p@example.org/", "https://example.org/?key=x"])
    expect(provider.safeParse({ ...profile, url }).success).toBeFalse();
  expect(() => switchProvider(r, e, "claude", base)).toThrow();
  mkdirSync(r.dsh);
  writeFileSync(join(r.dsh, "cordis.patch.yml"), "- id: llm-pi-ai\n  config: {}\n");
  expect(() => switchProvider(r, e, "dsh", base)).toThrow();
});
