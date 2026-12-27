import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { parseDocument } from "yaml";
import { check, type Tool } from "./schema";
import { Edits } from "./storage";

export type Dict = Record<string, any>;
export function object(value: unknown): Dict {
  check(value !== null && typeof value === "object" && !Array.isArray(value), "配置节点类型不匹配。");
  return value as Dict;
}

export function roots(home: string, env: Record<string, string | undefined> = {}) {
  return {
    home: resolve(home), codex: resolve(env.CODEX_HOME || join(home, ".codex")),
    claude: resolve(env.CLAUDE_CONFIG_DIR || join(home, ".claude")),
    claudeMcp: env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(home, ".claude.json"),
    agy: join(home, ".gemini/config"), dsh: resolve(env.DSH_HOME || join(home, ".dsh")),
  };
}
export type Roots = ReturnType<typeof roots>;
export function config(r: Roots, t: Exclude<Tool, "dsh">) {
  return join(r[t], { codex: "config.toml", claude: "settings.json", agy: "config.json" }[t]);
}

export function json(text: string | null) {
  const errors: ParseError[] = [];
  const value = parse(text ?? "{}", errors, { allowTrailingComma: true });
  check(!errors.length, "JSON 配置有误，请先修复。");
  return object(value);
}
export function setJson(e: Edits, path: string, keys: string[], value: unknown) {
  const text = e.get(path) ?? "{}\n";
  let parent = json(text);
  for (const key of keys.slice(0, -1)) parent = object(parent[key] === undefined ? {} : parent[key]);
  const updated = applyEdits(text, modify(text, keys, value, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: text.includes("\r\n") ? "\r\n" : "\n" },
  }));
  const actual = keys.reduce((a, k) => a?.[k], json(updated) as any);
  check(isDeepStrictEqual(actual, value), "JSON 写入校验失败。");
  e.set(path, updated);
}

export function toml(text: string | null): Dict {
  return Bun.TOML.parse(text ?? "") as Dict;
}
// Edit simple scalars and one owned table. Verify the ENTIRE document after
// reparsing, so a dotted key, multiline literal or unusual header fails closed.
export function setToml(e: Edits, path: string, group: string, name: string,
  entry?: Dict, scalars: Record<string, string> = {}) {
  let text = e.get(path) ?? "";
  const expected = toml(text);
  Object.assign(expected, scalars);
  const section = object(expected[group] ??= {});
  if (entry) section[name] = entry;
  else {
    delete section[name];
    if (!Object.keys(section).length && !new RegExp("^\\[" + group + "\\]", "m").test(text)) delete expected[group];
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex(l => l.trimStart().startsWith("["));
  let top = lines.splice(0, index < 0 ? lines.length : index);
  for (const [key, val] of Object.entries(scalars)) {
    const re = new RegExp("^\\s*" + key + "\\s*=");
    top = top.filter(line => !re.test(line));
    top.unshift(key + " = " + JSON.stringify(val));
  }
  const header = "[" + group + "." + name + "]";
  let remove = false;
  const rest = lines.filter(line => {
    if (line.trimStart().startsWith("[")) remove = line.trim() === header;
    return !remove || !line.trim() || line.trimStart().startsWith("#");
  });
  text = [...top, ...rest].join(newline).trimEnd();
  if (entry) {
    const rows = Object.entries(entry).map(([k, v]) => k + " = " + JSON.stringify(v));
    text += newline + newline + [header, ...rows].join(newline);
  }
  text += newline;
  check(isDeepStrictEqual(toml(text), expected), "TOML 结构无法安全编辑，未改写。");
  e.set(path, text);
}

export function yaml(text: string | null, fallback: string) {
  const doc = parseDocument(text ?? fallback, { uniqueKeys: true });
  check(!doc.errors.length && !doc.warnings.length, "YAML 配置有误或包含不支持的标签。");
  doc.toJS({ maxAliasCount: 0 });
  return doc;
}
export function patchRows(text: string | null) {
  const doc = yaml(text, "[]");
  const rows = doc.toJS({ maxAliasCount: 0 });
  check(Array.isArray(rows), "DSH 补丁应为列表。");
  rows.forEach(object);
  return { doc, rows: rows as Dict[] };
}
export function dshPaths(r: Roots, e: Edits) {
  return ["web", "desktop", "acp", "headless"]
    .map(n => join(r.dsh, "profiles", n, "cordis.patch.yml"))
    .filter((path, i) => i < 2 || e.get(path) !== null);
}
