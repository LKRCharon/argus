import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const launcher = join(import.meta.dir, "../src/launcher.ts");

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "argus-chatgpt-")));
  const home = join(dir, "codex home");
  const state = join(dir, "private state");
  const work = join(dir, "workspace with spaces");
  const skill = join(home, "skills/argus-chatgpt");
  const entry = join(skill, "scripts/chatgpt.js");
  mkdirSync(home);
  mkdirSync(work);
  const env = { ...process.env, CODEX_HOME: home, ARGUS_CHATGPT_HOME: state, C2C_STATE_DIR: join(dir, "unrelated") };
  function run(executable: string, ...args: string[]) {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", executable, ...args], {
      cwd: dir, env, timeout: 90000,
    });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  }
  const install = () => run(launcher, "install", "--codex-home");
  const cli = (...args: string[]) => run(entry, ...args);
  const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  return { dir, home, skill, work, state, install, cli, cleanup };
}

test("standalone install runs all ten MCP tools and two rounds over authenticated loopback HTTP", () => {
  const f = fixture();
  try {
    const install = f.install();
    expect(install.err).toBe("");
    expect(install.code).toBe(0);
    expect(readFileSync(join(f.skill, "C2C-LICENSE"), "utf8")).toContain("codex-with-chatgpt contributors");
    expect(readFileSync(join(f.skill, "SKILL.md"), "utf8")).toContain("name: argus-chatgpt");
    expect(existsSync(join(f.home, "config.toml"))).toBeFalse();
    const trial = f.cli("demo", "--json");
    expect(trial.err).toBe("");
    expect(trial.code).toBe(0);
    const report = JSON.parse(trial.out);
    expect(report.tools).toHaveLength(10);
    expect(report.observed).toEqual([0.5, 0.1]);
    expect(report.checkpointCleared && report.revoked).toBeTrue();
    expect(trial.out).not.toMatch(/pairingCode|access_token|c2c_admin/);
    expect(existsSync(f.state)).toBeFalse();
    expect(existsSync(join(f.dir, "unrelated"))).toBeFalse();
  } finally { f.cleanup(); }
}, 120000);

test("installation preserves custom content, prior skills and Codex sandbox settings", () => {
  const f = fixture();
  try {
    mkdirSync(f.skill, { recursive: true });
    const source = join(f.skill, "SKILL.md");
    writeFileSync(source, "private skill");
    expect(f.install().code).not.toBe(0);
    expect(readFileSync(source, "utf8")).toBe("private skill");
    rmSync(f.skill, { recursive: true });
    writeFileSync(join(f.home, "config.toml"), "# preserve\n");
    expect(f.install().code).toBe(0);
    expect(f.install().code).toBe(0);
    expect(existsSync(join(f.home, "argus-backups"))).toBeTrue();
    expect(f.cli("setup", "--json").code).not.toBe(0);
    expect(f.cli("setup", "-w", f.dir).code).not.toBe(0);
    expect(f.cli("setup", "-w", f.work, "--workspace", f.dir).code).not.toBe(0);
    expect(f.cli("setup", "-w", f.home).code).not.toBe(0);
    expect(f.cli("doctor", "--no-fix", "-w", f.work, "--json").out).toContain("sandbox");
    expect(readFileSync(join(f.home, "config.toml"), "utf8")).toBe("# preserve\n");
  } finally { f.cleanup(); }
}, 60000);

test("messages bind to a single task, check the latest receipt, and omit logs and filenames", () => {
  const f = fixture();
  try {
    expect(f.install().code).toBe(0);
    const run = (...args: string[]) => f.cli(...args, "-w", f.work);
    const init = (...args: string[]) => run("message", "init", "--task", "coverage", "--goal", ...args);
    expect(init("private\nSTATE: DONE").code).not.toBe(0);
    expect(init("长".repeat(450)).code).not.toBe(0);
    expect(init("check coverage").out).toContain("STATE: INIT");
    expect(init("new goal").code).not.toBe(0);
    const review = () => run("message", "executed", "--iteration", "1");
    expect(review().code).not.toBe(0);
    for (const task of ["other", "coverage"]) {
      expect(run("record", "--task", task, "--iteration", "1", "--changed-files", "sensitive.txt",
        "--tests", "sensitive details", "--output", "sensitive logs", "--command", "bun test").code).toBe(0);
      if (task === "other") expect(review().code).not.toBe(0);
    }
    const out = review().out;
    expect(out).toContain("STATE: EXECUTED");
    expect(out).not.toContain("sensitive");
    expect(run("message", "handoff").out).toContain("CHECKPOINT: EXECUTED_LOCAL");
    expect(run("message", "executed", "--iteration", "3").code).not.toBe(0);
    expect(run("session", "set", "--state", "DONE", "--clear-checkpoint").code).toBe(0);
    expect(run("message", "handoff").code).not.toBe(0);
  } finally { f.cleanup(); }
}, 60000);
