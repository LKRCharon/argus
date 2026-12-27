// Run from any directory with Bun 1.3.14. All assets are local.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

const root = import.meta.dir;
const build = join(root, "../build");
const dest = join(build, "site");
mkdirSync(dest, { recursive: true });
const js = await Bun.build({ entrypoints: [join(root, "app.ts")], target: "browser", minify: true });
if (!js.success || js.outputs.length !== 1) throw new AggregateError(js.logs, "Bundle failed");
const script = await js.outputs[0]!.text();
const html = await Bun.file(join(root, "index.html")).text();
const css = await Bun.file(join(root, "style.css")).text();
for (const [_, id] of html.matchAll(/href="#([^"]+)"/g)) assert(html.includes('id="' + id + '"'), id);
for (const [_, t] of html.matchAll(/data-time="(\d+)"/g)) assert(Number(t) < 60);
assert(!html.match(/(?:src|poster)="https?:/));
assert(!script.includes("</script>"));
await Bun.write(join(dest, "index.html"), html);
await Bun.write(join(dest, "app.js"), script);
await Bun.write(join(dest, "style.css"), css);

let portable = html.replace('<link rel="stylesheet" href="style.css">', () => "<style>" + css + "</style>")
  .replace('<script src="app.js"></script>', () => "<script>" + script + "</script>");
const assets = [
  ["argus.png", "image/png", "../docs/assets/argus-icon-transparent.png"],
  ["poster.jpg", "image/jpeg"],
  ["argus-60s.mp4", "video/mp4"],
  ["en.vtt", "text/vtt"],
  ["zh.vtt", "text/vtt"],
] as const;
for (const [file, mime, path] of assets) {
  const data = Buffer.from(await Bun.file(join(root, path ?? file)).arrayBuffer());
  assert(data.length && portable.includes('"' + file + '"'), file);
  if (mime === "text/vtt") {
    assert(data.toString().startsWith("WEBVTT"));
    assert(data.toString().includes("--> 01:00.000"));
  }
  if (mime === "video/mp4") {
    assert.equal(data.toString("ascii", 4, 8), "ftyp");
    portable = portable.replace(/<a href="argus-60s\.mp4".*?<\/a>/, "H.264 video");
  }
  await Bun.write(join(dest, file), data);
  portable = portable.replaceAll('"' + file + '"', () => '"data:' + mime + ';base64,' + data.toString("base64") + '"');
}
assert(!portable.match(/(?:src|poster)="(?!data:)/));
await Bun.write(join(build, "Argus-Product-Preview.html"), portable);
console.log("Built build/site and build/Argus-Product-Preview.html");
