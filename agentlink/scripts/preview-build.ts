import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../.."), base = join(root, "agentlink/packages/desktop-bridge");
const web = join(base, "web/workbench"), entry = join(base, "src/workbench/serve.ts");
const output = join(root, "build/argus-preview");
const binary = process.platform === "win32" ? "argus-preview.exe" : "argus-preview";
mkdirSync(output, { recursive: true });
const allowed = [binary, "argus-preview.js", "README.md", "LICENSE", "SHA256SUMS", "THIRD-PARTY.txt"];
if (readdirSync(output).some(name => !allowed.includes(name)))
  throw Error("Unexpected file in build/argus-preview. Use a clean output folder.");

const client = await Bun.build({ entrypoints: [join(web, "app.ts")], minify: true, target: "browser" });
if (!client.success) throw new AggregateError(client.logs, "Preview client build failed");
const assets = JSON.stringify({
  html: await Bun.file(join(web, "index.html")).text(), script: await client.outputs[0].text(),
  css: await Bun.file(join(web, "style.css")).text(),
  icon: Buffer.from(await Bun.file(join(root, "docs/assets/argus-icon-transparent.png")).arrayBuffer()).toString("base64"),
});
const options = { entrypoints: [entry], minify: true, target: "bun" as const,
  define: { ARGUS_EMBEDDED: JSON.stringify(assets), ARGUS_PACKAGED: "true" } };
const portable = await Bun.build({ ...options, outdir: output, naming: "argus-preview.js" });
if (!portable.success) throw new AggregateError(portable.logs, "Portable preview build failed");
const executable = await Bun.build({ ...options, compile: {
  outfile: join(output, binary), autoloadDotenv: false, autoloadBunfig: false, autoloadTsconfig: false, autoloadPackageJson: false,
} });
if (!executable.success) throw new AggregateError(executable.logs, "Preview compilation failed");

copyFileSync(join(root, "LICENSE"), join(output, "LICENSE"));
copyFileSync(join(root, "docs/workbench-preview.md"), join(output, "README.md"));
const notices = ["Argus Workbench · Public Preview 1", "Runtime: Bun " + Bun.version + " · https://github.com/oven-sh/bun/blob/bun-v" + Bun.version + "/LICENSE.md"];
for (const pkg of ["lucide", "yaml", "jsonc-parser", "zod"]) {
  const dir = join(base, "node_modules", pkg);
  notices.push(pkg + " " + (await Bun.file(join(dir, "package.json")).json()).version,
    await Bun.file(join(dir, pkg === "jsonc-parser" ? "LICENSE.md" : "LICENSE")).text());
}
await Bun.write(join(output, "THIRD-PARTY.txt"), notices.join("\n\n"));
const cwd = mkdtempSync(join(tmpdir(), "argus-preview-build-"));
try {
  for (const argv of [[join(output, binary)], [process.execPath, "--no-env-file", "--no-install", join(output, "argus-preview.js")]]) {
    const child = Bun.spawn([...argv, "--check"], { cwd, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    if (await child.exited) throw Error("Packaged preview self-test failed");
  }
} finally { rmSync(cwd, { recursive: true, force: true }); }
const checksums: string[] = [];
for (const name of allowed.filter(v => v !== "SHA256SUMS")) {
  const hash = createHash("sha256");
  const reader = Bun.file(join(output, name)).stream().getReader();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    hash.update(chunk.value);
  }
  checksums.push(hash.digest("hex") + "  " + name);
}
await Bun.write(join(output, "SHA256SUMS"), checksums.join("\n") + "\n");
console.log("Verified Argus Workbench Preview 1 · " + process.platform + " " + process.arch + " · build/argus-preview");
