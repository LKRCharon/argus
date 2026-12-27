import { z } from "zod";

const id = z.string().min(8).max(100).regex(/^[a-zA-Z0-9_-]+$/);
const uuid = z.string().uuid();
const cursor = z.string().max(8192).nullable().optional();
const empty = z.object({}).strict();
const thread = z.object({ threadId: uuid }).strict();
const modifiers = { command: z.boolean().optional(), control: z.boolean().optional(), shift: z.boolean().optional(), alt: z.boolean().optional() };
export const ViewInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string().max(4000) }).strict(),
  z.object({ kind: z.literal("key"), keyCode: z.number().int().min(0).max(126), ...modifiers }).strict(),
  z.object({ kind: z.literal("mouse"), x: z.number().min(0).max(1), y: z.number().min(0).max(1), phase: z.enum(["down", "up", "drag"]), button: z.union([z.literal(0), z.literal(2)]), clickCount: z.number().int().min(1).max(3).optional(), ...modifiers }).strict(),
  z.object({ kind: z.literal("scroll"), x: z.number().min(0).max(1), y: z.number().min(0).max(1), dx: z.number().min(-1200).max(1200), dy: z.number().min(-1200).max(1200), ...modifiers }).strict(),
]);
const agentKind = z.enum(["codex", "claude", "qoder", "cursor", "opencode", "antigravity"]);
const sessionId = z.string().min(1).max(180).regex(/^[a-zA-Z0-9._:-]+$/);
// No arbitrary URL, RPC method, executable or filesystem path is accepted.
export const deviceOperations = {
  "device.ping": empty,
  "desktop.status": empty,
  "desktop.probe": empty,
  "desktop.telemetry": empty,
  "desktop.projects": empty,
  "desktop.threads": z.object({ cursor, projectId: uuid.nullable().optional() }).strict(),
  "desktop.history": z.object({ threadId: uuid, cursor }).strict(),
  "desktop.settings": thread,
  "desktop.select": thread,
  "desktop.snapshot": thread,
  "desktop.subscribe": thread,
  "desktop.unsubscribe": thread,
  "desktop.create": z.object({ projectId: uuid, clientCreationId: id, title: z.string().max(32000) }).strict(),
  "desktop.input": z.object({ threadId: uuid, clientMessageId: id, text: z.string().trim().min(1).max(32000), mode: z.enum(["send", "steer"]) }).strict(),
  "desktop.interrupt": z.object({ threadId: uuid, turnId: uuid }).strict(),
  "desktop.approval": z.object({ threadId: uuid, requestId: z.union([z.string().max(200), z.number().int()]), method: z.string().min(1).max(200), decision: z.unknown().refine(v => v != null) }).strict(),
  "desktop.delivery": z.object({ id }).strict(),
  "desktop.creation": z.object({ id }).strict(),
  "desktop.alerts": z.object({ unresolvedOnly: z.boolean().optional(), limit: z.number().int().min(1).max(100).optional() }).strict(),
  "desktop.alert.action": z.object({ actionId: z.string().min(8).max(64).regex(/^[a-f0-9]+$/).optional(), alertId: z.string().min(4).max(64).optional(), dismiss: z.boolean().optional() }).strict(),
  "agents.list": empty,
  "agents.sessions": z.object({ agent: agentKind.optional(), limit: z.number().int().min(1).max(100).optional() }).strict(),
  "agents.read": z.object({ agent: agentKind, sessionId, limit: z.number().int().min(1).max(30).optional() }).strict(),
  "agents.start": z.object({ agent: agentKind, cwd: z.string().min(1).max(4096), prompt: z.string().trim().min(1).max(32000) }).strict(),
  "agents.input": z.object({ agent: agentKind, sessionId, prompt: z.string().trim().min(1).max(32000), cwd: z.string().min(1).max(4096).optional() }).strict(),
  "agents.interrupt": z.object({ agent: agentKind, sessionId }).strict(),
  "view.status": empty,
  "view.windows": empty,
  "view.observe": empty,
  "view.unobserve": z.object({ lease: uuid, windowId: z.number().int().nonnegative() }).strict(),
  "view.acquire": z.object({ windowId: z.number().int().nonnegative() }).strict(),
  "view.frame": z.object({ lease: uuid, windowId: z.number().int().nonnegative() }).strict(),
  "view.input": z.object({ lease: uuid, windowId: z.number().int().nonnegative(), input: ViewInput }).strict(),
  "view.release": z.object({ lease: uuid, windowId: z.number().int().nonnegative() }).strict(),
} as const;
export type DeviceOperation = keyof typeof deviceOperations;
export const deviceCapabilities = ["desktop.read", "desktop.control", "desktop.approve", "view.read", "view.control"] as const;
export type DeviceCapability = typeof deviceCapabilities[number];
export function capabilityFor(op: DeviceOperation): DeviceCapability {
  if (op === "desktop.approval" || op === "desktop.alert.action") return "desktop.approve";
  if (["desktop.create", "desktop.input", "desktop.interrupt", "desktop.select", "agents.start", "agents.input", "agents.interrupt"].includes(op)) return "desktop.control";
  // Native window enumeration refreshes selection; observers use status only.
  if (["view.windows", "view.acquire", "view.input", "view.release"].includes(op)) return "view.control";
  return op.startsWith("view.") ? "view.read" : "desktop.read";
}
export const DeviceRequestSchema = z.object({
  kind: z.literal("device-request"), v: z.literal(1), requestId: uuid,
  requester: z.string().min(1).max(100), target: z.string().min(1).max(100),
  session: uuid, deadlineAt: z.number().int().positive(), capability: z.enum(deviceCapabilities),
  operation: z.enum(Object.keys(deviceOperations) as [DeviceOperation, ...DeviceOperation[]]),
  params: z.record(z.unknown()),
}).strict();
export type DeviceRequest = z.infer<typeof DeviceRequestSchema>;
export interface DeviceReply { kind: "device-reply"; requestId: string; session: string; result?: unknown; error?: string }
export interface DeviceEvent { kind: "device-event"; eventId: string; session: string; event: Record<string, unknown> }
