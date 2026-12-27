import { expect, test } from "bun:test";
import { describe, Fleet } from "../src/workbench/fleet";

const now = Date.now(), iso = new Date(now).toISOString();
const endpoint = (id: string, left: number | null, load = 0) => ({
  id, name: id, online: true, telemetry: { collectedAt: iso, desktopConnected: true,
    alerts: { pendingApprovalsCount: 0, stalledTurns: 0 },
    agents: ["codex", "claude"].map(agent => ({ agent, available: true, capabilities: ["new"], activeSessions: load })),
    codexQuota: { status: left === null ? "api-key" : "quota", capturedAt: iso,
      primary: left === null ? null : { usedPercent: 100 - left, resetsAt: null },
      secondary: left === null ? null : { usedPercent: 25, resetsAt: null } } },
});
const project = { id: crypto.randomUUID(), name: "Argus" };
const task = { op: "dispatch", project: "Argus", prompt: "run tests" };
function fixture() {
  let matched = false;
  const devices = [endpoint("busy", 85, 2), endpoint("free", 80), endpoint("low", 8), endpoint("empty", 0),
    endpoint("key", null), endpoint("duplicate", 99)];
  const events: string[] = [];
  const fleet = new Fleet({
    async fleetStatus() { return { devices }; },
    async listProjects(id) { return { projects: id === "duplicate" ? [project, project] : [project] }; },
    async taskStatus() { return { state: "completed" }; },
    async startTask(req) { events.push(req.deviceId); return { state: "unknown" }; },
    async handoffSync(req) {
      events.push(req.mode!);
      expect(req.strict).toBe(true);
      expect(req.startAgentPrompt).toBeUndefined();
      return { mode: req.mode, fileCount: 1, files: [{ path: "foo.ts" }], deleted: [], deletedCount: 0,
        skipped: [], stagedWorkspace: "/isolated", commitMatched: matched };
    },
    async delegateToAgent(req) {
      expect(req.cwd).toBe("/isolated");
      events.push(req.agent);
      return { state: "completed" };
    },
  });
  return { fleet, devices, events, match() { matched = true; } };
}

test("ranking considers tightest window then load, excludes ambiguous projects, never retries unknown", async () => {
  const { fleet, events } = fixture();
  const plan = await fleet.plan(task);
  expect(plan.title).toContain("free");
  expect(events).toEqual([]);
  await plan.run();
  expect(events).toEqual(["free"]);
});
test("unknown API budgets require opt-in and stale or exhausted snapshots are ineligible", async () => {
  const { fleet, devices } = fixture();
  expect(describe(devices[0], now).remaining).toBe(75);
  expect(describe(devices[3], now).reason).toBeTruthy();
  expect(describe(devices[4], now).remaining).toBeNull();
  expect(describe(devices[4], now, { remainingPercent: 31, capturedAt: iso }).remaining).toBe(31);
  expect(describe(devices[4], now, { remainingPercent: 31, capturedAt: "2020-01-01T00:00:00Z" }).reason).toBeTruthy();
  await expect(fleet.plan({ ...task, device: "key" })).rejects.toThrow();
  await expect(fleet.plan({ ...task, device: "empty", allowUnknown: true })).rejects.toThrow();
  expect((await fleet.plan({ ...task, device: "key", allowUnknown: true })).title).toContain("key");
  devices[1].telemetry.collectedAt = "2020-01-01T00:00:00Z";
  expect(describe(devices[1], now).live).toBeFalse();
});
test("loss of eligibility after preview cannot silently redirect work", async () => {
  const { fleet, events, devices } = fixture();
  const plan = await fleet.plan(task);
  devices[1].online = false;
  await expect(plan.run()).rejects.toThrow();
  expect(events).toEqual([]);
});
test("handoff starts Claude only after explicit consent and matching snapshot", async () => {
  const { fleet, events, match } = fixture();
  const input = { op: "handoff", source: "free", target: "busy", from: project.id, to: project.id, paths: ["foo.ts"] };
  await expect(fleet.plan({ ...input, paths: ["../bad"] })).rejects.toThrow();
  await (await fleet.plan({ ...input, claudePrompt: "review" })).run();
  match();
  await (await fleet.plan(input)).run();
  await (await fleet.plan({ ...input, claudePrompt: "review" })).run();
  expect(events).toEqual(["isolated-worktree", "isolated-worktree", "isolated-worktree", "claude"]);
});
