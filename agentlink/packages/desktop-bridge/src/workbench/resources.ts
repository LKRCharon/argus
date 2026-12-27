import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, tools, type Resource, type Tool } from "./schema";
import { config, dshPaths, json, object, patchRows, setJson, setToml, toml, type Roots } from "./formats";
import { Edits } from "./storage";

type Mcp = Extract<Resource, { kind: "mcp" }>;
export const identity = (v: Resource) => v.kind + "/" + v.name;
const conflict = "同名内容已存在、丢失或被其他工具修改，请先核对原文件。";

function entry(t: Tool, value?: Mcp) {
  if (!value) return undefined;
  const server = value.server, http = "url" in server;
  if (t === "dsh") return {
    id: "argus-mcp-" + value.name, name: "@deepseek-ai/dsh-mcp-client",
    config: { serverName: value.name, transport: http ? "streamable-http" : "stdio", ...server },
  };
  if (t === "agy" && http) return { serverUrl: server.url };
  if (t === "claude") return { type: http ? "http" : "stdio", ...server };
  return server;
}
function mcp(r: Roots, e: Edits, t: Tool, name: string, old?: Mcp, next?: Mcp) {
  const before = entry(t, old), after = entry(t, next);
  if (t === "dsh") {
    for (const path of dshPaths(r, e)) {
      const { rows, doc } = patchRows(e.get(path));
      let index: number[] | undefined;
      rows.forEach((v, i) => {
        if (!Array.isArray(v.insert)) return;
        v.insert.forEach((plugin: any, j: number) => {
          if (plugin?.config?.serverName === name || plugin?.id === "argus-mcp-" + name) {
            check(!index && isDeepStrictEqual(plugin, before), conflict);
            index = [i, j];
          }
        });
      });
      if (!index) {
        check(!before, conflict);
        doc.add({ insert: [after] });
      } else {
        const [i, j] = index;
        if (after) doc.setIn([i, "insert", j], doc.createNode(after));
        else if (rows[i].insert.length === 1 && Object.keys(rows[i]).length === 1) doc.delete(i);
        else doc.deleteIn([i, "insert", j]);
      }
      e.set(path, doc.toString());
    }
  } else if (t === "codex") {
    const path = config(r, t);
    check(isDeepStrictEqual(toml(e.get(path)).mcp_servers?.[name], before), conflict);
    setToml(e, path, "mcp_servers", name, after);
  } else {
    const path = t === "agy" ? join(r.agy, "mcp_config.json") : r.claudeMcp;
    const servers = object(json(e.get(path)).mcpServers ?? {});
    check(isDeepStrictEqual(servers[name], before), conflict);
    setJson(e, path, ["mcpServers", name], after);
  }
}

function prompt(r: Roots, e: Edits, t: Tool, name: string, before?: string, after?: string) {
  const path = join(r[t], t === "claude" ? "CLAUDE.md" : "AGENTS.md");
  const text = e.get(path) ?? "";
  const start = "<!-- argus:" + name + " -->", end = "<!-- argus:/" + name + " -->";
  const block = (s: string) => [start, s, end, ""].join("\n");
  check([start, end].every(marker => text.split(marker).length === (before ? 2 : 1)), conflict);
  if (before) {
    check(text.includes(block(before)), conflict);
    e.set(path, text.replace(block(before), () => after ? block(after) : "") || null);
  } else if (after) e.set(path, text + (text && !text.endsWith("\n") ? "\n" : "") + block(after));
}

export function sync(r: Roots, e: Edits, items: Resource[], value: Resource, remove = false) {
  const old = items.find(v => identity(v) === identity(value));
  check(!remove || old, "找不到要删除的资源。");
  if (!remove && value.kind === "skill") {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(value.body);
    check(match && match[1].split(/\r?\n/).some(s => s.trim() === "name: " + value.name) &&
      /^description:\s*\S/m.test(match[1]), "SKILL.md 开头需有与标识一致的 name 及 description。");
  }
  for (const t of tools) {
    const prev = old?.targets.includes(t) ? old : undefined;
    const next = !remove && value.targets.includes(t) ? value : undefined;
    if (!prev && !next) continue;
    const { name } = value;
    if (value.kind === "mcp") {
      mcp(r, e, t, name, prev as Mcp | undefined, next as Mcp | undefined);
    } else {
      const before = prev && "body" in prev ? prev.body : undefined;
      const after = next && "body" in next ? next.body : undefined;
      if (value.kind === "prompt") prompt(r, e, t, name, before, after);
      else {
        const path = join(r[t], "skills", name, "SKILL.md");
        check(e.get(path) === (before ?? null), conflict);
        e.set(path, after ?? null);
      }
    }
  }
  const rest = items.filter(v => identity(v) !== identity(value));
  if (!remove) rest.push(value);
  check(rest.length <= 100, "资源库已满。");
  return rest;
}
