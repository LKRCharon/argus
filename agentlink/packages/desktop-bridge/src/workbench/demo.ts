import type { Workbench } from "./workbench";
import { Fleet } from "./fleet";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

export function seed(desk: Workbench) {
  const cc = join(desk.roots.home, ".cc-switch");
  mkdirSync(cc, { mode: 0o700 });
  const db = new Database(join(cc, "cc-switch.db"), { create: true });
  try {
    db.exec("CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT)");
    using insert = db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?)");
    insert.run("a", "codex", "North Studio", JSON.stringify({
      auth: { OPENAI_API_KEY: "demo-migration-only" },
      config: 'model_provider="north"\nmodel="gpt-5.4"\n[model_providers.north]\nbase_url="https://north.example.org/v1"',
    }));
    insert.run("b", "claude", "Team Gateway", JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://team.example.org",
      ANTHROPIC_AUTH_TOKEN: "demo-team-only", ANTHROPIC_MODEL: "claude-sonnet-4-6" } }));
    insert.run("c", "claude", "Login", "{}");
  } finally { db.close(true); }
  const definitions = [
    ["OpenAI", "responses", "api.openai.com/v1", "gpt-5.4"],
    ["Anthropic", "anthropic", "api.anthropic.com", "claude-sonnet-4-6"],
    ["Google AI", "genai", "generativelanguage.googleapis.com", "gemini-3-pro-preview"],
    ["DeepSeek", "chat", "api.deepseek.com/v1", "deepseek-chat"],
    ["Studio Relay", "responses", "relay.example.org/v1", "gpt-5.4-mini"],
    ["Local Gateway", "responses", "localhost:4000/v1", "local-coder"],
    ["OpenRouter", "chat", "openrouter.ai/api/v1", "qwen/qwen3-coder"],
    ["Studio Relay", "anthropic", "relay.example.org", "claude-opus-4-6"],
  ];
  desk.plan({ op: "import", profiles: definitions.map(([name, protocol, host, model], i) =>
    ({ name, protocol, model, url: (host.startsWith("localhost") ? "http" : "https") + "://" + host, key: "example-" + i })) }).run();
  const providers = desk.state().providers;
  for (const [i, tool] of ["codex", "claude", "agy", "dsh"].entries())
    desk.plan({ op: "switch", tool, id: providers[i].id }).run();
  for (const resource of [
    { kind: "mcp", name: "docs", targets: ["codex", "claude", "agy"], server: { url: "https://docs.example.org/mcp" } },
    { kind: "skill", name: "review", targets: ["codex", "claude"],
      body: "---\nname: review\ndescription: Review local changes\n---\nCheck the diff and run the related tests." },
    { kind: "prompt", name: "project-rules", targets: ["codex", "claude", "agy", "dsh"], body: "先列出要修改的文件，再执行计划。" },
  ]) desk.plan({ op: "sync", resource }).run();
  return new Fleet({
    async fleetStatus() {
      const capturedAt = new Date().toISOString();
      return { devices: ["MacBook Pro", "Mac mini", "Studio"].map((name, i) => ({
        id: "dev-" + i, name, online: true, telemetry: {
          collectedAt: capturedAt, desktopConnected: true,
          agents: ["codex", "claude"].map(agent => ({ agent, available: true, capabilities: ["new"], activeSessions: [2, 0, 1][i] })),
          alerts: { pendingApprovalsCount: 0, stalledTurns: 0 },
          codexQuota: { status: i === 2 ? "api-key" : "quota", capturedAt, secondary: null,
            primary: i === 2 ? null : { usedPercent: [37, 16][i], resetsAt: null } },
        },
      })) };
    },
    async listProjects() { return { projects: [{ id: "c2969196-f021-48eb-b416-bc6bab7b1d4b", name: "Argus" }] }; },
    async taskStatus() { return { state: "演示完成" }; },
    async startTask() { return { state: "模拟派发，未启动模型" }; },
    async delegateToAgent() { return { state: "模拟接手" }; },
    async handoffSync(req) { return { handoffKey: "example", stagedWorkspace: "模拟工作区",
      commitMatched: true, mode: req.mode, files: req.paths!.map(path => ({ path })),
      deleted: [], skipped: [], fileCount: req.paths!.length, deletedCount: 0 }; },
  });
}
