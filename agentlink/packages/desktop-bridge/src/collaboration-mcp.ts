import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CollaborationClient } from "./collaboration-client";
import { CollaborationStore } from "./collaboration-store";

const deviceId = z.string().regex(/^[a-z0-9-]{1,40}$/);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const requestId = z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/);
const cursor = z.string().max(1024).optional();
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const;

async function toolCall(work: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const text = JSON.stringify(await work());
    if (Buffer.byteLength(text, "utf8") > 256 * 1024) throw new Error("协作结果超出大小限制，请缩小查询范围");
    return { content: [{ type: "text", text }] };
  }
  catch (error) { return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message.slice(0, 512) : "协作请求失败" }] }; }
}

export function createCollaborationMcpServer(client: CollaborationClient): McpServer {
  const server = new McpServer({ name: "argus-desktop-collaboration", version: "0.4.1" }, {
    instructions: "Argus 在设备所有者授权的 Mac 和 Windows Codex 桌面 App 之间委派任务。先列出设备和目标项目；任务在目标设备的现有项目中执行。创建任务时使用稳定的唯一 requestId，若连接中断，只查询同一编号，不要自动换编号重发。目标设备保留既有的完全访问默认设置。",
  });
  server.registerTool("argus_devices", {
    title: "List Argus devices", description: "列出已配置设备及其桌面 App 连接状态。", inputSchema: z.object({}).strip(), annotations: readOnly,
  }, async () => toolCall(() => client.listDevices()));
  server.registerTool("argus_projects", {
    title: "List device projects", description: "列出目标设备上可用于新建任务的项目。", inputSchema: z.object({ deviceId }).strip(), annotations: readOnly,
  }, async ({ deviceId }) => toolCall(() => client.listProjects(deviceId)));
  server.registerTool("argus_threads", {
    title: "List device conversations", description: "列出目标设备的会话，可按项目和游标筛选。", inputSchema: z.object({ deviceId, projectId: uuid.optional(), cursor }).strip(), annotations: readOnly,
  }, async ({ deviceId, projectId, cursor }) => toolCall(() => client.listThreads(deviceId, projectId, cursor)));
  server.registerTool("argus_read_thread", {
    title: "Read device conversation", description: "读取目标设备会话的有界历史，不会发送指令。", inputSchema: z.object({ deviceId, threadId: uuid, cursor }).strip(), annotations: readOnly,
  }, async ({ deviceId, threadId, cursor }) => toolCall(() => client.history(deviceId, threadId, cursor)));
  server.registerTool("argus_start_task", {
    title: "Start a task on a device", description: "在指定设备的指定项目创建会话并提交任务。requestId 必须对同一请求保持不变；重复调用不会重复投递。", inputSchema: z.object({ requestId, deviceId, projectId: uuid, prompt: z.string().min(1).max(32000) }).strip(), annotations: write,
  }, async input => toolCall(() => client.startTask(input)));
  server.registerTool("argus_task_status", {
    title: "Check delegated task", description: "按任务编号读取投递状态、目标会话和最近的助手结果。", inputSchema: z.object({ requestId }).strip(), annotations: readOnly,
  }, async ({ requestId }) => toolCall(() => client.taskStatus(requestId)));
  server.registerTool("argus_interrupt_task", {
    title: "Stop delegated task", description: "按已确认的回合编号请求停止此前委派的运行中任务。", inputSchema: z.object({ requestId }).strip(), annotations: write,
  }, async ({ requestId }) => toolCall(() => client.interruptTask(requestId)));
  server.registerTool("argus_agents", {
    title: "List device coding agents", description: "列出目标设备上可用的 Coding Agents（Codex、Claude Code、Qoder、Cursor、Antigravity）及其活跃会话。", inputSchema: z.object({ deviceId, includeSessions: z.boolean().optional(), agent: z.enum(["codex", "claude", "qoder", "cursor", "opencode", "antigravity"]).optional() }).strip(), annotations: readOnly,
  }, async ({ deviceId, includeSessions, agent }) => toolCall(async () => {
    const agents = await client.listAgents(deviceId);
    if (!includeSessions) return agents;
    const sessions = await client.listAgentSessions(deviceId, agent);
    return { ...agents, sessions: sessions.sessions };
  }));
  server.registerTool("argus_delegate_agent", {
    title: "Delegate task to a specific coding agent", description: "向目标设备的指定 Coding Agent（如 claude）新建或继续会话并执行任务，受唯一 requestId 幂等保护。", inputSchema: z.object({ requestId, deviceId, agent: z.enum(["claude"]), cwd: z.string().min(1).max(4096), prompt: z.string().min(1).max(32000), sessionId: z.string().min(1).max(180).optional() }).strip(), annotations: write,
  }, async input => toolCall(() => client.delegateToAgent(input)));
  server.registerTool("argus_handoff_sync", {
    title: "Sync dirty workspace across devices", description: "从源设备项目捕获未提交修改（SHA-256 内容寻址校验），并在目标设备安全暂存为隔离工作区（git worktree 或隔离文件目录），可选直接启动目标设备的 Coding Agent。", inputSchema: z.object({
      requestId,
      sourceDeviceId: deviceId,
      sourceProjectId: uuid,
      targetDeviceId: deviceId,
      targetProjectId: uuid.optional(),
      paths: z.array(z.string().min(1).max(512)).max(256).optional(),
      strict: z.boolean().optional(),
      mode: z.enum(["auto", "isolated-worktree", "isolated-files"]).optional(),
      startAgentPrompt: z.string().min(1).max(32000).optional(),
    }).strip(), annotations: write,
  }, async input => toolCall(() => client.handoffSync(input)));
  server.registerTool("argus_handoff_status", {
    title: "Inspect staged workspace handoff", description: "查看目标设备上已暂存的跨设备工作区交接记录。", inputSchema: z.object({ deviceId, handoffKey: requestId }).strip(), annotations: readOnly,
  }, async ({ deviceId, handoffKey }) => toolCall(() => client.handoffStatus(deviceId, handoffKey)));
  server.registerTool("argus_handoff_pull", {
    title: "Pull verified workspace changes back", description: "从目标设备的隔离交接工作区捕获变更清单（SHA-256 校验），默认仅返回差异预览或 dryRun 校验，传入 apply=true 时安全写回源项目。", inputSchema: z.object({
      handoffKey: requestId,
      sourceDeviceId: deviceId,
      targetDeviceId: deviceId.optional(),
      targetProjectId: uuid.optional(),
      apply: z.boolean().optional(),
    }).strip(), annotations: write,
  }, async input => toolCall(() => client.handoffPull(input)));
  server.registerTool("argus_handoff_cleanup", {
    title: "Clean up staged workspace handoff", description: "清理目标设备上不再需要的隔离工作区及 git worktree。", inputSchema: z.object({ deviceId, handoffKey: requestId }).strip(), annotations: write,
  }, async ({ deviceId, handoffKey }) => toolCall(() => client.handoffCleanup(deviceId, handoffKey)));
  server.registerTool("argus_alerts", {
    title: "Inspect device approvals and alerts", description: "查看所有已配置设备（或指定设备）的待处理审批、超时卡死任务与系统告警。", inputSchema: z.object({ deviceId: deviceId.optional(), unresolvedOnly: z.boolean().optional() }).strip(), annotations: readOnly,
  }, async ({ deviceId, unresolvedOnly }) => toolCall(() => client.listAlerts(deviceId, unresolvedOnly ?? true)));
  server.registerTool("argus_fleet_status", {
    title: "Cross-device fleet status and quota dashboard", description: "聚合查看所有设备的在线状态、Codex IPC 健康度、多 Agent 活跃数、Codex 额度快照、macOS 保活摘要与未处理告警数。", inputSchema: z.object({}).strip(), annotations: readOnly,
  }, async () => toolCall(() => client.fleetStatus()));
  return server;
}

if (import.meta.main) {
  try {
    let devices: Array<{ id: string; name: string; upstream: string }>;
    let state: string;
    if (process.env.ARGUS_COLLAB_DEVICES?.trim()) {
      devices = JSON.parse(process.env.ARGUS_COLLAB_DEVICES);
      state = process.env.ARGUS_COLLAB_STATE_DIR ?? join(homedir(), ".agentlink", "collaboration");
    } else {
      const root = process.env.ARGUS_GATEWAY_HOME ?? join(homedir(), "argus-desktop-gateway");
      const config = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
      devices = config.devices;
      state = join(root, "state");
    }
    mkdirSync(state, { recursive: true, mode: 0o700 });
    if (!lstatSync(state).isDirectory() || lstatSync(state).isSymbolicLink()) throw new Error("Invalid state directory");
    const store = new CollaborationStore(join(state, "collaboration.sqlite"));
    const server = createCollaborationMcpServer(new CollaborationClient(devices, store));
    await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 2 * 1024 * 1024 }));
  } catch {
    process.stderr.write("Argus collaboration MCP could not start.\n");
    process.exitCode = 1;
  }
}
