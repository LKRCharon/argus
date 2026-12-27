import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { buildSkill, root, revision } from "./build";

async function prepare(parent: string, installed: boolean) {
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = join(parent, "argus-chatgpt");
  const temp = mkdtempSync(join(parent, ".argus-build-"));
  const previous = temp + "-previous";
  try {
    await buildSkill(temp);
    if (existsSync(dir)) {
      const entry = lstatSync(dir);
      if (entry.isSymbolicLink() || !entry.isDirectory() ||
          !existsSync(join(dir, "argus.json")) ||
          JSON.parse(readFileSync(join(dir, "argus.json"), "utf8")).name !== "argus-chatgpt") {
        throw new Error("Refusing to replace an unmanaged directory: " + dir);
      }
      renameSync(dir, previous);
    }
    try { renameSync(temp, dir); }
    catch (error) {
      if (existsSync(previous)) renameSync(previous, dir);
      throw error;
    }
    if (existsSync(previous)) {
      if (installed) {
        const backup = join(parent, "..", "argus-backups");
        mkdirSync(backup, { recursive: true, mode: 0o700 });
        renameSync(previous, join(backup, "argus-chatgpt-" + crypto.randomUUID()));
      } else rmSync(previous, { recursive: true });
    }
    return join(dir, "scripts/chatgpt.js");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const install = args[0] === "install";
const home = args[1] === "--codex-home"
  ? resolve(process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"))
  : join(homedir(), ".agents");
try {
  if (install && args.length !== 1 && !(args.length === 2 && args[1] === "--codex-home")) {
    throw new Error("Use install or install --codex-home.");
  }
  const entry = await prepare(install ? join(home, "skills") : join(root, "dist"), install);
  if (install) {
    console.log("Argus ChatGPT installed. Open a new Codex session and invoke $argus-chatgpt.");
    console.log("C2C " + revision + "\n" + entry);
  } else {
    const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", entry, ...args], {
      stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    process.exitCode = await proc.exited;
  }
} catch (error) {
  console.error(error instanceof AggregateError ? error.errors : String(error));
  process.exitCode = 1;
}
