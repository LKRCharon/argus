import { z } from "zod";

export const tools = ["codex", "claude", "agy", "dsh"] as const;
export const tool = z.enum(tools);
export type Tool = z.infer<typeof tool>;
export const compatible = {
  responses: ["codex", "dsh"],
  anthropic: ["claude", "dsh"],
  chat: ["agy", "dsh"],
  genai: ["agy"],
} satisfies Record<string, Tool[]>;
export const endpoint = z.string().trim().max(500).refine(value => {
  try {
    const u = new URL(value);
    return !u.username && !u.password && !u.hash && !u.search &&
      !/[\s\\?#]/.test(value) && (u.protocol === "https:" ||
        (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)));
  } catch { return false; }
}).transform(v => v.replace(/\/+$/, ""));
const label = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f]+$/);
export const provider = z.object({
  name: label, protocol: z.enum(["responses", "anthropic", "chat", "genai"]),
  url: endpoint, model: z.string().trim().min(1).max(180).regex(/^[a-zA-Z0-9_./:@+-]+$/),
  key: z.string().min(1).max(8192).regex(/^[!-~]+$/),
  auth: z.enum(["token", "apiKey"]).default("apiKey"),
}).strict().transform(p => ({ ...p, url: p.protocol === "genai" ? p.url.replace(/\/v1beta$/, "") : p.url }));
export type Profile = z.infer<typeof provider>;
export type Saved = Profile & { id: string };

export type Binding = { profile: string; protocol: Profile["protocol"]; model: string; token: string };
export type Scope = { id: string; tool: Tool; name: string; project?: string; link: Binding };
export type GatewaySettings = { port: number; links: Partial<Record<Tool, Binding>>; scopes?: Scope[] };
export const pricing = z.object({
  input: z.number().finite().min(0).max(1_000_000).nullable(),
  output: z.number().finite().min(0).max(1_000_000).nullable(),
  requests: z.number().int().min(1).max(1_000_000_000).nullable(),
}).strict().refine(p => (p.input === null) === (p.output === null));
export type Pricing = z.infer<typeof pricing>;
const dollars = z.number().finite().min(0.000001).max(1_000_000);
export const budget = z.object({
  daily: dollars.nullable(), monthly: dollars.nullable(), reserve: dollars,
}).strict().refine(v => (v.daily !== null || v.monthly !== null) &&
  v.reserve <= Math.min(v.daily ?? Infinity, v.monthly ?? Infinity));
export type Budget = z.infer<typeof budget>;
export type Budgets = Record<string, Budget>;

const slug = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/)
  .refine(s => !/^(?:con|prn|aux|nul|com\d|lpt\d|constructor|prototype)$/.test(s));
const body = z.string().min(1).max(64_000).refine(s => !!s.trim() && !s.includes("\0") && !s.includes("<!-- argus:"));
const server = z.union([
  z.object({ url: endpoint }).strict(),
  z.object({
    command: z.string().trim().min(1).max(300).regex(/^[^\x00-\x1f]+$/),
    args: z.array(z.string().max(1000).regex(/^[^\x00-\x1f]*$/)).max(50).default([]),
  }).strict(),
]);
const common = {
  name: slug, targets: z.array(tool).max(4).refine(a => new Set(a).size === a.length),
};
export const resource = z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("mcp"), server }).strict(),
  z.object({ ...common, kind: z.literal("skill"), body }).strict(),
  z.object({ ...common, kind: z.literal("prompt"), body }).strict(),
]);
export type Resource = z.infer<typeof resource>;
export const action = z.discriminatedUnion("op", [
  z.object({ op: z.literal("budget"), target: z.union([z.literal("all"), z.string().uuid(), z.string().regex(/^[0-9a-f]{64}$/)]),
    budget: budget.nullable() }).strict(),
  z.object({ op: z.literal("scope-create"), tool, name: slug, id: z.string().uuid(),
    project: z.string().trim().min(1).max(2048).regex(/^[^\x00-\x1f]+$/).optional() }).strict(),
  z.object({ op: z.literal("scope-switch"), scope: z.string().uuid(), id: z.string().uuid() }).strict(),
  z.object({ op: z.literal("scope-delete"), scope: z.string().uuid() }).strict(),
  z.object({ op: z.literal("gateway-bind"), tool, id: z.string().uuid() }).strict(),
  z.object({ op: z.literal("gateway-unbind"), tool }).strict(),
  z.object({ op: z.literal("pricing"), id: z.string().uuid(), rates: pricing }).strict(),
  z.object({ op: z.literal("migrate") }).strict(),
  z.object({ op: z.literal("import"), profiles: z.array(provider).min(1).max(32) }).strict(),
  z.object({ op: z.literal("scan"), tool }).strict(),
  z.object({ op: z.literal("switch"), tool, id: z.string().uuid() }).strict(),
  z.object({ op: z.literal("forget"), id: z.string().uuid() }).strict(),
  z.object({ op: z.literal("restore"), id: z.string().uuid() }).strict(),
  z.object({ op: z.literal("sync"), resource, remove: z.boolean().optional() }).strict(),
]);
export type Action = z.infer<typeof action>;
export class Notice extends Error {}
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Notice(message);
}
