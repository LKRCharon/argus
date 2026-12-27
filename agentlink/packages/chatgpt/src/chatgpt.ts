import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { demo } from "./demo";
import { message } from "./message";

const entry = join(import.meta.dir, "cli/index.js");
const metadata = JSON.parse(readFileSync(join(import.meta.dir, "../argus.json"), "utf8"));
const args = process.argv.slice(2);
const command = args[0];
const home = realpathSync(homedir());
const state = resolve(process.env.ARGUS_CHATGPT_HOME?.trim() || join(home, ".agentlink", "chatgpt"));
const machine = new Set(["prefs", "sandbox-allow", "update-check", "--version", "-v", "help"]);
const usage = [
  "Argus ChatGPT  /  C2C " + metadata.revision.slice(0, 12),
  "  demo                                      Run two local review rounds with synthetic data",
  "  setup -w <project> [--tunnel] [--json]    Pair locally or opt in to a public OAuth endpoint",
  "  status | pair | unpair | stop -w <project>",
  "  message init|executed|handoff -w <project> [--task ID --goal TEXT]",
  "  record -w <project> --task ID --iteration N --tests SUMMARY --exit-status ok|failed|blocked",
  "  session | doctor | tunnel | logs | workspace | asset  ... -w <project>",
  "  <command> --help                         Show command options",
  "  bun run chatgpt install                  Install or refresh the Codex skill from AgentLink",
].join("\n");

function inside(parent: string, child: string) {
  const rel = relative(parent, child);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

function selectWorkspace() {
  const positions = args.flatMap((v, i) => v === "-w" || v === "--workspace" ? [i] : []);
  const i = positions[0];
  if (positions.length !== 1 || !args[i + 1]?.trim() ||
      args.some(v => v.startsWith("--workspace=") || /^-w.+/.test(v))) {
    throw new Error("Specify one project with -w <path>.");
  }
  const work = realpathSync(args[i + 1]);
  const privatePaths = [state, process.env.CODEX_HOME?.trim() || join(home, ".codex"),
    ...[".ssh", ".aws", ".agents", ".codex", ".agentlink", ".gnupg", ".cloudflared", ".kube"].map(name => join(home, name))];
  if (work === parse(work).root || inside(work, home) || privatePaths.some(p => {
    const path = existsSync(p) ? realpathSync(p) : resolve(p);
    return inside(path, work) || inside(work, path);
  })) throw new Error("Select a project outside your home root and private state directories.");
  args[i + 1] = work;
  return work;
}

async function main() {
  if (!command || command === "--help" || command === "-h") return console.log(usage);
  if (command === "demo") return demo(import.meta.path, args.includes("--json"));
  if (command === "serve") throw new Error("Use start -w <project> to launch a managed bridge.");
  const hint = (args.length === 2 || (args.length === 3 && !args[1].startsWith("-"))) &&
    (args.at(-1) === "--help" || args.at(-1) === "-h");
  const globalOnly = machine.has(command) || (command === "tunnel" && args[1] === "login");
  const work = globalOnly || hint ? null : selectWorkspace();
  if (command === "message" && hint) return console.log(usage);
  if (command === "message" && work) return message(import.meta.path, args, work, state);
  if (command === "update-check" && !hint) {
    const response = await fetch("https://api.github.com/repos/XiaoDuoYa/codex-with-chatgpt/commits/HEAD", {
      signal: AbortSignal.timeout(8000), redirect: "error", headers: { accept: "application/vnd.github.sha" },
    });
    const remoteCommit = (await response.text()).trim();
    if (!response.ok || !/^[a-f0-9]{40}$/.test(remoteCommit)) throw new Error("Upstream check unavailable.");
    console.log(JSON.stringify({ localCommit: metadata.revision, remoteCommit, updateAvailable: remoteCommit !== metadata.revision }));
    return;
  }
  if (command === "setup") {
    const index = args.indexOf("--tunnel");
    if (index >= 0) {
      if (args.includes("--no-tunnel")) throw new Error("Conflicting tunnel flags.");
      args.splice(index, 1);
    } else if (!args.includes("--no-tunnel")) args.push("--no-tunnel");
    if (hint) console.log("Argus requires --tunnel for public access. Local pairing is the default.");
  }
  if (command === "doctor" && !args.includes("--no-fix")) {
    const i = args.indexOf("--fix");
    if (i === -1) args.push("--no-fix");
    else args.splice(i, 1);
  }
  mkdirSync(state, { recursive: true, mode: 0o700 });
  process.env.C2C_STATE_DIR = state;
  process.argv = [process.execPath, entry, ...args];
  await import(pathToFileURL(entry).href);
}

try { await main(); }
catch (error) {
  console.error(error instanceof Error ? error.message : "Argus ChatGPT failed.");
  process.exitCode = 1;
}
