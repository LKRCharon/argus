import { copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const base = join(import.meta.dir, "../packages/desktop-bridge");
const web = join(base, "web/workbench");
const outdir = resolve(process.argv[2] || join(base, "dist/Workbench"));
mkdirSync(outdir, { recursive: true });
for (const target of ["bun", "browser"] as const) {
  const entry = target === "bun" ? join(base, "src/workbench/serve.ts") : join(web, "app.ts");
  const output = await Bun.build({ entrypoints: [entry], target, outdir, minify: true,
    define: { ARGUS_PACKAGED: "true" } });
  if (!output.success) throw new AggregateError(output.logs, "Argus Workbench bundle failed");
}
for (const file of ["index.html", "style.css"]) copyFileSync(join(web, file), join(outdir, file));
copyFileSync(join(base, "../../../docs/assets/argus-icon-transparent.png"), join(outdir, "icon.png"));
for (const pkg of ["lucide", "yaml", "jsonc-parser", "zod"]) {
  const license = pkg === "jsonc-parser" ? "LICENSE.md" : "LICENSE";
  copyFileSync(join(base, "node_modules", pkg, license), join(outdir, pkg + "-LICENSE"));
}
console.log("Built Argus Workbench");
