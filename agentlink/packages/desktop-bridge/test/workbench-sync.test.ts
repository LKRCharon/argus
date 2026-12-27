import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config, roots } from "../src/workbench/formats";
import { tools } from "../src/workbench/schema";
import { Workbench } from "../src/workbench/workbench";

let home: string, desk: Workbench;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "argus-test-")));
  desk = new Workbench(roots(home));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const load = (file: string) => readFileSync(file, "utf8");
const profile = { name: "Sample", protocol: "responses", key: "sample-only", model: "test-1", url: "https://api.example.org" };
const add = () => desk.plan({ op: "import", profiles: [profile] }).run();
const undo = () => desk.plan({ op: "restore", id: desk.state().history[0].id }).run();

test("switch is previewed, redacted and revision-bound, rollback blocks outside edits", () => {
  const path = config(desk.roots, "codex");
  add();
  const input = { op: "switch", tool: "codex", id: desk.state().providers[0].id };
  const plan = desk.plan(input);
  expect(existsSync(path)).toBeFalse();
  expect(JSON.stringify([plan, desk.state()])).not.toContain(profile.key);
  mkdirSync(desk.roots.codex);
  writeFileSync(path, "# my config\n");
  expect(plan.run).toThrow();
  desk.plan(input).run();
  expect(desk.state().active.codex).toBe(input.id);
  expect(JSON.stringify(desk.state())).not.toContain(profile.key);
  const contents = load(path);
  writeFileSync(path, "# edited\n");
  expect(undo).toThrow();
  expect(load(path)).toBe("# edited\n");
  writeFileSync(path, contents);
  undo();
  expect(load(path)).toBe("# my config\n");
  expect(desk.state().active.codex).toBeNull();
});

test("native import never transmits the original credentials or reads login files", () => {
  const path = config(desk.roots, "claude");
  mkdirSync(desk.roots.claude);
  writeFileSync(path, JSON.stringify({ model: "test", env: { ANTHROPIC_AUTH_TOKEN: profile.key } }));
  const plan = desk.plan({ op: "scan", tool: "claude" });
  expect(JSON.stringify(plan)).not.toContain(profile.key);
  expect(plan.paths).toEqual([{ file: "~/.claude/settings.json", mode: "read" }]);
  plan.run();
  expect(desk.state().active.claude).toBe(desk.state().providers[0].id);
  expect(plan.run).toThrow();
});

for (const kind of ["mcp", "skill", "prompt"]) {
  test(kind + " publish, edit, retract and undo in all four tools", () => {
    const save = (text: string, remove = false) => desk.plan({ op: "sync", remove,
      resource: { name: "review", targets: tools, kind, ...(kind === "mcp"
        ? { server: text === "one" ? { command: "review", args: ["--safe"] } : { url: "https://example.org/mcp" } }
        : { body: "---\nname: review\ndescription: review a change\n---\n" + text }) } });
    const first = save("one");
    expect(first.paths.length).toBeGreaterThanOrEqual(4);
    first.run();
    save("two").run();
    save("two", true).run();
    expect(desk.state().resources.length).toBe(0);
    undo();
    expect(desk.edit(kind + "/review").targets).toEqual([...tools]);
    undo();
    undo();
    expect(desk.state().resources.length).toBe(0);
  });
}
test("own prompt blocks respect outside text and foreign MCP entries", () => {
  const path = join(desk.roots.claude, "CLAUDE.md");
  mkdirSync(desk.roots.claude);
  writeFileSync(path, "Original\n");
  const input = { kind: "prompt", name: "review", body: "Review", targets: ["claude"] };
  desk.plan({ op: "sync", resource: input }).run();
  writeFileSync(path, load(path) + "More\n");
  desk.plan({ op: "sync", resource: { ...input, targets: [] } }).run();
  expect(load(path)).toBe("Original\nMore\n");
  writeFileSync(desk.roots.claudeMcp, '{"mcpServers":{"review":{"command":"mine"}}}');
  expect(() => desk.plan({ op: "sync", resource: { kind: "mcp", targets: ["claude"], name: "review",
    server: { command: "other" } } })).toThrow();
  expect(load(desk.roots.claudeMcp)).toContain("mine");
});
