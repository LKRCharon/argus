import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyIpcProbeError, probeDesktopIpc, EXPECTED_STREAM_BROADCAST_VERSION } from "../src/ipc-probe";
import { ClaudeCodeAdapter, MultiAgentRegistry, TranscriptAgentAdapter } from "../src/agent-adapters";

const cleanups: (() => unknown)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

test("IPC probe classifies schema drift, unsupported RPC, and healthy lookup misses", async () => {
  expect(classifyIpcProbeError(new Error("thread not found"))).toBe("supported");
  expect(classifyIpcProbeError(new Error("no-handler-for-request"))).toBe("unsupported");
  expect(classifyIpcProbeError(new Error("RPC version mismatch"))).toBe("version-mismatch");

  // Disconnected -> read-only fallback
  const disconnected = await probeDesktopIpc({
    connected: false,
    path: "/tmp/codex.sock",
    expectedMethods: ["thread-owner-discovery"],
    observedBroadcastVersion: null,
    async request() { throw new Error("should not call"); },
  });
  expect(disconnected.protocolHealthy).toBe(false);
  expect(disconnected.fallbackMode).toBe("app-server-readonly");

  // Connected & benign miss -> healthy
  const healthy = await probeDesktopIpc({
    connected: true,
    path: "/tmp/codex.sock",
    expectedMethods: ["thread-owner-discovery"],
    observedBroadcastVersion: EXPECTED_STREAM_BROADCAST_VERSION,
    async request() { throw new Error("no owner for conversation"); },
  });
  expect(healthy.protocolHealthy).toBe(true);
  expect(healthy.fallbackMode).toBe("none");
  expect(healthy.methodSupport["thread-owner-discovery"]).toBe("supported");

  // Broadcast schema drift -> unhealthy + explicit warning
  const drifted = await probeDesktopIpc({
    connected: true,
    path: "/tmp/codex.sock",
    expectedMethods: ["thread-owner-discovery"],
    observedBroadcastVersion: 12,
    async request() { throw new Error("not found"); },
  });
  expect(drifted.protocolHealthy).toBe(false);
  expect(drifted.fallbackMode).toBe("app-server-readonly");
  expect(drifted.warnings[0]).toContain("drifted");
});

test("MultiAgentRegistry reads Claude Code and Qoder transcripts and dispatches headless Claude runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "argus-agents-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const claudeRoot = join(dir, "claude-projects", "repo-a");
  mkdirSync(claudeRoot, { recursive: true });
  writeFileSync(
    join(claudeRoot, "sess-claude-1.jsonl"),
    [
      JSON.stringify({ type: "user", cwd: dir, message: { role: "user", content: "Fix failing unit test" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: "Check test file" }, { type: "tool_use", name: "Bash", input: { command: "bun test" } }, { type: "text", text: "All tests pass now." }] } }),
    ].join("\n") + "\n",
  );

  const qoderRoot = join(dir, "qoder-projects", "proj-1", "transcript");
  mkdirSync(qoderRoot, { recursive: true });
  writeFileSync(
    join(qoderRoot, "sess-qoder-1.jsonl"),
    [
      JSON.stringify({ role: "user", cwd: dir, content: "Explain architecture" }),
      JSON.stringify({ role: "assistant", content: "Argus uses encrypted channels." }),
    ].join("\n") + "\n",
  );

  const capturedCalls: { binary: string; args: string[]; cwd: string }[] = [];
  const claude = new ClaudeCodeAdapter({
    projectsRoot: join(dir, "claude-projects"),
    binary: "claude",
    allowedRoots: [dir],
    runner: async (binary, args, cwd) => {
      capturedCalls.push({ binary, args, cwd });
      return { exitCode: 0, stdout: JSON.stringify({ session_id: "sess-new-42", result: "Done from Claude" }), stderr: "" };
    },
  });
  const qoder = new TranscriptAgentAdapter("qoder", "Qoder", join(dir, "qoder-projects"), 4, (p, n) => p.replace(/\\/g, "/").includes("/transcript/") && n.endsWith(".jsonl"));

  const registry = new MultiAgentRegistry([claude, qoder]);
  const statuses = await registry.listAgents();
  expect(statuses.map(s => s.agent)).toEqual(["claude", "qoder"]);
  expect(statuses[0].capabilities).toContain("send");
  expect(statuses[1].capabilities).toEqual(["read"]);

  const sessions = await registry.listSessions();
  expect(sessions.map(s => s.id).sort()).toEqual(["sess-claude-1", "sess-qoder-1"]);

  const readClaude = await registry.readSession("claude", "sess-claude-1");
  expect(readClaude.turns).toHaveLength(1);
  expect(readClaude.turns[0].messages.map(m => m.type)).toEqual(["user", "reasoning", "activity", "assistant"]);

  const started = await registry.startSession("claude", dir, "Run smoke check");
  expect(started.ok).toBe(true);
  expect(started.sessionId).toBe("sess-new-42");
  expect(started.output).toBe("Done from Claude");
  expect(capturedCalls[0].args).toEqual(["-p", "Run smoke check", "--output-format", "json"]);

  const resumed = await registry.sendInput("claude", "sess-claude-1", "Follow up", dir);
  expect(resumed.ok).toBe(true);
  expect(capturedCalls[1].args).toEqual(["-p", "Follow up", "--resume", "sess-claude-1", "--output-format", "json"]);

  // Rejects escaping allowedRoots
  await expect(registry.startSession("claude", tmpdir(), "escape")).rejects.toThrow("允许范围");
  // Read-only agent refuses start
  await expect(registry.startSession("qoder", dir, "hi")).rejects.toThrow("暂不支持");
});
