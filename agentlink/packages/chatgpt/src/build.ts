import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type BunPlugin } from "bun";
import manifest from "../package.json";

export const root = join(import.meta.dir, "..");
export const revision = manifest.dependencies["codex-with-chatgpt"].split("/").pop()!;
const upstream = dirname(Bun.resolveSync("codex-with-chatgpt/package.json", root));

// The locked package is TypeScript source. Keep upstream's OAuth, MCP, session
// and tunnel implementations intact. Adapt the few host-specific defaults in
// memory, without editing node_modules or the user's Codex configuration.
function replaceOnce(source: string, before: string, after: string) {
  if (source.split(before).length !== 2) throw new Error("C2C source changed. Review the Argus adapter.");
  return source.replace(before, () => after);
}

function adapter(): BunPlugin {
  return {
    name: "argus-c2c",
    setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/](cli[\\/]index|process[\\/]daemon|workspace[\\/](ignore|git))\.ts$/ }, ({ path }) => {
        const file = path.replaceAll("\\", "/");
        let src = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
        if (file.endsWith("/cli/index.ts")) {
          src = replaceOnce(src, '.name("c2c")', '.name("argus chatgpt")');
          src = replaceOnce(src, 'const sandbox = trySandboxAllow();\n      const { runtime',
            'const sandbox = { added: false, automatic: false };\n      const { runtime');
          const sandboxBlock = src.match(/if \(opts\.fix\) \{\n      const sandbox = trySandboxAllow\(\);[\s\S]*?\n    \} else \{/)?.[0];
          if (!sandboxBlock) throw new Error("Review C2C's sandbox behavior.");
          src = replaceOnce(src, sandboxBlock, "{");
          src = replaceOnce(src, "if (opts.tunnel && !info.publicUrl) {",
            'if (!opts.tunnel && info.publicUrl) throw new Error("A public tunnel is already active. Stop it first or use --tunnel.");\n  if (opts.tunnel && !info.publicUrl) {');
        } else if (file.endsWith("/process/daemon.ts")) {
          // A stale PID may now belong to another program.
          const stop = src.match(/  const healthy = await probeBridge\(runtime\.port\);[\s\S]*?\n\}/)?.[0];
          if (!stop || !stop.includes("SIGTERM")) throw new Error("Review C2C's shutdown behavior.");
          src = replaceOnce(src, stop, [
            '  const result = await findBridgeObservation(workspace.id);',
            '  if (result.state === "stopped") return false;',
            '  if (result.state !== "healthy") throw new Error("Unable to verify bridge identity. No process stopped.");',
            '  await adminFetch(result.runtime, "POST", "/admin/shutdown", 5000);',
            '  const until = Date.now() + 12000;',
            '  while (Date.now() < until) {',
            '    const current = readRuntimeState(workspace.id);',
            '    if (!current || current.adminToken !== result.runtime.adminToken) return true;',
            '    await new Promise(resolve => setTimeout(resolve, 75));',
            '  }',
            '  throw new Error("Bridge has not confirmed shutdown.");',
            '}',
          ].join("\n"));
          src = replaceOnce(src, 'args: [distEntry]', 'args: ["--no-env-file", "--no-install", distEntry]');
        } else if (file.endsWith("/workspace/ignore.ts")) {
          src = replaceOnce(src, '  ".env",',
            '  ".git", ".agentlink", ".codex", ".argus", ".claude", ".config", ".kube", ".docker", ".azure", ".env",');
        } else {
          src = replaceOnce(src, 'spawnSync("git", args, {',
            'spawnSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...(args[0] === "diff" ? ["diff", "--no-ext-diff", "--no-textconv", ...args.slice(1)] : args)], {');
        }
        return { contents: src, loader: "ts" };
      });
    },
  };
}

export async function buildSkill(destination: string) {
  const scripts = join(destination, "scripts");
  mkdirSync(join(scripts, "cli"), { recursive: true, mode: 0o700 });
  for (const [entry, out, plugins] of [
    [join(upstream, "src/cli/index.ts"), join(scripts, "cli"), [adapter()]],
    [join(root, "src/chatgpt.ts"), scripts, []],
  ] as const) {
    const result = await Bun.build({
      entrypoints: [entry], target: "bun", outdir: out, plugins: [...plugins],
      minify: false, throw: false,
    });
    if (!result.success) throw new AggregateError(result.logs, "Unable to build Argus ChatGPT");
  }
  cpSync(join(root, "SKILL.md"), join(destination, "SKILL.md"));
  cpSync(join(upstream, "LICENSE"), join(destination, "C2C-LICENSE"));
  cpSync(join(root, "../../../LICENSE"), join(destination, "ARGUS-LICENSE"));
  writeFileSync(join(destination, "argus.json"), JSON.stringify({
    name: "argus-chatgpt", upstream: manifest.dependencies["codex-with-chatgpt"], revision,
  }, null, 2) + "\n");
}
