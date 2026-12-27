import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import type { DesktopBridge } from "./bridge";

export type AgentKind = "codex" | "claude" | "qoder" | "cursor" | "opencode" | "antigravity";
export type AgentCapability = "read" | "send" | "steer" | "interrupt" | "approve" | "new";

export interface AgentStatus {
  agent: AgentKind;
  label: string;
  available: boolean;
  capabilities: AgentCapability[];
  activeSessions: number;
  detail?: string;
}

export interface AgentSessionSummary {
  id: string;
  agent: AgentKind;
  title: string;
  cwd: string;
  updatedAt: number;
  status: "active" | "idle";
  capabilities: AgentCapability[];
}

export interface AgentMessage {
  type: "user" | "assistant" | "reasoning" | "activity";
  text?: string;
  title?: string;
  detail?: string;
}

export interface AgentTurn {
  id: string;
  status: string;
  messages: AgentMessage[];
}

export interface AgentReadResult {
  agent: AgentKind;
  sessionId: string;
  turns: AgentTurn[];
  truncated: boolean;
}

export interface AgentDispatchResult {
  ok: boolean;
  agent: AgentKind;
  sessionId?: string;
  output?: string;
  error?: string;
}

export interface AgentRuntimeAdapter {
  readonly agent: AgentKind;
  readonly label: string;
  status(): Promise<AgentStatus>;
  listSessions(limit?: number): Promise<AgentSessionSummary[]>;
  readSession(sessionId: string, limit?: number): Promise<AgentReadResult>;
  startSession?(cwd: string, prompt: string, opts?: { timeoutMs?: number }): Promise<AgentDispatchResult>;
  sendInput?(sessionId: string, prompt: string, cwd?: string, opts?: { timeoutMs?: number }): Promise<AgentDispatchResult>;
  interrupt?(sessionId: string): Promise<{ ok: boolean; note?: string }>;
}

const ACTIVE_FRESHNESS_MS = 90_000;
const MAX_READ_BYTES = 512 * 1024;
const MAX_OUTPUT_CHARS = 12_000;
const SAFE_SESSION_ID = /^[a-zA-Z0-9._:-]{1,180}$/;

function safeReadTail(filePath: string, maxBytes = MAX_READ_BYTES): { text: string; truncated: boolean } {
  const st = statSync(filePath);
  const raw = readFileSync(filePath);
  if (raw.byteLength <= maxBytes) return { text: raw.toString("utf8"), truncated: false };
  const slice = raw.subarray(raw.byteLength - maxBytes).toString("utf8");
  const nl = slice.indexOf("\n");
  return { text: nl >= 0 ? slice.slice(nl + 1) : slice, truncated: true };
}

function walkFiles(root: string, maxDepth: number, filter: (fullPath: string, name: string) => boolean): { path: string; mtimeMs: number }[] {
  if (!existsSync(root)) return [];
  const results: { path: string; mtimeMs: number }[] = [];
  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full, depth + 1);
      } else if (entry.isFile() && filter(full, entry.name)) {
        try {
          const st = statSync(full);
          results.push({ path: full, mtimeMs: st.mtimeMs });
        } catch { /* skip unreadable */ }
      }
    }
  };
  visit(root, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

function parseJsonlMessages(text: string): { messages: AgentMessage[]; cwd: string; firstUser: string } {
  const messages: AgentMessage[] = [];
  let cwd = "";
  let firstUser = "";
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row: any;
    try { row = JSON.parse(trimmed); } catch { continue; }
    if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
    if (!cwd && typeof row.turn_context?.cwd === "string") cwd = row.turn_context.cwd;

    const role = row.type === "user" || row.role === "user" || row.message?.role === "user"
      ? "user"
      : row.type === "assistant" || row.role === "assistant" || row.message?.role === "assistant"
        ? "assistant"
        : null;
    const content = row.message?.content ?? row.content;

    if (role === "user") {
      const chunks = typeof content === "string"
        ? [content]
        : Array.isArray(content)
          ? content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text)
          : [];
      const joined = chunks.join("\n").trim();
      if (joined && !joined.startsWith("<system-reminder>") && !joined.startsWith("# Response annotations:")) {
        if (!firstUser) firstUser = joined.split("\n")[0].slice(0, 120);
        messages.push({ type: "user", text: joined.slice(0, 4000) });
      }
    } else if (role === "assistant") {
      if (typeof content === "string" && content.trim()) {
        messages.push({ type: "assistant", text: content.trim().slice(0, 6000) });
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
            messages.push({ type: "reasoning", text: block.thinking.trim().slice(0, 2000) });
          } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
            messages.push({ type: "assistant", text: block.text.trim().slice(0, 6000) });
          } else if (block?.type === "tool_use") {
            messages.push({
              type: "activity",
              title: typeof block.name === "string" ? block.name : "tool",
              detail: block.input ? JSON.stringify(block.input).slice(0, 500) : undefined,
            });
          }
        }
      }
    }
  }
  return { messages, cwd, firstUser };
}

function groupMessagesIntoTurns(messages: AgentMessage[], limit: number): AgentTurn[] {
  const turns: AgentTurn[] = [];
  let current: AgentMessage[] = [];
  for (const msg of messages) {
    if (msg.type === "user" && current.length > 0) {
      turns.push({ id: `turn-${turns.length + 1}`, status: "completed", messages: current });
      current = [msg];
    } else {
      current.push(msg);
    }
  }
  if (current.length > 0) {
    turns.push({ id: `turn-${turns.length + 1}`, status: "completed", messages: current });
  }
  return turns.slice(-limit);
}

/** Codex Desktop adapter backed by DesktopBridge (full control + IPC probe). */
export class CodexDesktopAdapter implements AgentRuntimeAdapter {
  readonly agent: AgentKind = "codex";
  readonly label = "Codex Desktop";

  constructor(private bridge: DesktopBridge) {}

  async status(): Promise<AgentStatus> {
    const connected = this.bridge.ipc.connected;
    const capabilities: AgentCapability[] = connected
      ? ["read", "send", "steer", "interrupt", "approve", "new"]
      : ["read"];
    return {
      agent: this.agent,
      label: this.label,
      available: true,
      capabilities,
      activeSessions: connected ? 1 : 0,
      detail: connected ? "desktop-ipc connected" : "desktop-ipc disconnected (app-server read fallback)",
    };
  }

  async listSessions(limit = 30): Promise<AgentSessionSummary[]> {
    const res = await this.bridge.list(null, null);
    const caps: AgentCapability[] = this.bridge.ipc.connected
      ? ["read", "send", "steer", "interrupt", "approve", "new"]
      : ["read"];
    const now = Date.now();
    return (res.threads ?? []).slice(0, limit).map((t: any) => {
      const updated = typeof t.updatedAt === "number" && t.updatedAt < 1e12 ? t.updatedAt * 1000 : Number(t.updatedAt ?? 0);
      return {
        id: String(t.id),
        agent: "codex" as const,
        title: String(t.title ?? "未命名会话"),
        cwd: String(t.cwd ?? ""),
        updatedAt: updated,
        status: now - updated <= ACTIVE_FRESHNESS_MS ? "active" : "idle",
        capabilities: caps,
      };
    });
  }

  async readSession(sessionId: string, limit = 10): Promise<AgentReadResult> {
    const res = await this.bridge.history(sessionId, null);
    const turns: AgentTurn[] = (res.turns ?? []).slice(-limit).map((t: any) => ({
      id: String(t.id ?? ""),
      status: String(t.status ?? "completed"),
      messages: (t.messages ?? []).map((m: any) => ({
        type: m.type === "user" || m.type === "assistant" || m.type === "reasoning" ? m.type : "activity",
        text: typeof m.text === "string" ? m.text : undefined,
        title: typeof m.title === "string" ? m.title : undefined,
        detail: typeof m.detail === "string" ? m.detail : undefined,
      })),
    }));
    return { agent: "codex", sessionId, turns, truncated: Boolean(res.nextCursor) };
  }
}

export interface ClaudeExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ClaudeCommandRunner = (
  binary: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  onChild?: (child: ChildProcess) => void,
) => Promise<ClaudeExecResult>;

function defaultClaudeRunner(
  binary: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  onChild?: (child: ChildProcess) => void,
): Promise<ClaudeExecResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    onChild?.(child);
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("Claude Code execution timed out"));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS * 4) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

// Claude Code adapter: scans ~/.claude/projects/<project>/<session>.jsonl and supports
// headless `claude -p` start / `--resume` follow-up + process interruption.
export class ClaudeCodeAdapter implements AgentRuntimeAdapter {
  readonly agent: AgentKind = "claude";
  readonly label = "Claude Code";
  private running = new Map<string, ChildProcess>();

  constructor(
    private readonly options: {
      projectsRoot?: string;
      binary?: string;
      runner?: ClaudeCommandRunner;
      allowedRoots?: string[];
    } = {},
  ) {}

  private get projectsRoot(): string {
    return this.options.projectsRoot ?? join(homedir(), ".claude", "projects");
  }

  private get binary(): string {
    return this.options.binary ?? process.env.ARGUS_CLAUDE_BIN ?? "claude";
  }

  private isBinaryAvailable(): boolean {
    if (this.options.runner) return true;
    return Boolean(Bun.which(this.binary));
  }

  private findSessionFiles(): { id: string; path: string; mtimeMs: number }[] {
    return walkFiles(this.projectsRoot, 3, (_full, name) => name.endsWith(".jsonl")).map(item => ({
      id: basename(item.path, ".jsonl"),
      path: item.path,
      mtimeMs: item.mtimeMs,
    }));
  }

  private assertSafeCwd(cwd: string): string {
    const resolved = resolve(cwd);
    if (!existsSync(resolved)) throw new Error("工作目录不存在");
    if (this.options.allowedRoots?.length) {
      const ok = this.options.allowedRoots.some(root => {
        const base = resolve(root);
        return resolved === base || resolved.startsWith(base + sep);
      });
      if (!ok) throw new Error("工作目录不在允许范围内");
    }
    return resolved;
  }

  async status(): Promise<AgentStatus> {
    const files = this.findSessionFiles();
    const now = Date.now();
    const activeSessions = files.filter(f => now - f.mtimeMs <= ACTIVE_FRESHNESS_MS).length + this.running.size;
    const canExec = this.isBinaryAvailable();
    const capabilities: AgentCapability[] = canExec ? ["read", "send", "new", "interrupt"] : ["read"];
    return {
      agent: this.agent,
      label: this.label,
      available: files.length > 0 || canExec,
      capabilities,
      activeSessions,
      detail: canExec ? "headless CLI + transcript watcher ready" : "transcript read-only (claude CLI not on PATH)",
    };
  }

  async listSessions(limit = 30): Promise<AgentSessionSummary[]> {
    const files = this.findSessionFiles().slice(0, limit);
    const now = Date.now();
    const caps: AgentCapability[] = this.isBinaryAvailable() ? ["read", "send", "new", "interrupt"] : ["read"];
    return files.map(file => {
      const { text } = safeReadTail(file.path, 64 * 1024);
      const parsed = parseJsonlMessages(text);
      return {
        id: file.id,
        agent: "claude",
        title: parsed.firstUser || file.id,
        cwd: parsed.cwd,
        updatedAt: Math.round(file.mtimeMs),
        status: now - file.mtimeMs <= ACTIVE_FRESHNESS_MS || this.running.has(file.id) ? "active" : "idle",
        capabilities: caps,
      };
    });
  }

  async readSession(sessionId: string, limit = 10): Promise<AgentReadResult> {
    if (!SAFE_SESSION_ID.test(sessionId)) throw new Error("Invalid session ID");
    const match = this.findSessionFiles().find(f => f.id === sessionId);
    if (!match) throw new Error("Claude session not found");
    const { text, truncated } = safeReadTail(match.path);
    const parsed = parseJsonlMessages(text);
    return { agent: "claude", sessionId, turns: groupMessagesIntoTurns(parsed.messages, limit), truncated };
  }

  private parseClaudeJsonOutput(stdout: string): { sessionId?: string; output: string } {
    const trimmed = stdout.trim();
    try {
      const parsed = JSON.parse(trimmed);
      const sessionId = typeof parsed.session_id === "string" ? parsed.session_id : undefined;
      const result = typeof parsed.result === "string" ? parsed.result : trimmed;
      return { sessionId, output: result.slice(0, MAX_OUTPUT_CHARS) };
    } catch {
      return { output: trimmed.slice(0, MAX_OUTPUT_CHARS) };
    }
  }

  async startSession(cwd: string, prompt: string, opts?: { timeoutMs?: number }): Promise<AgentDispatchResult> {
    if (!this.isBinaryAvailable()) return { ok: false, agent: "claude", error: "claude CLI 不可用" };
    const safeCwd = this.assertSafeCwd(cwd);
    const runner = this.options.runner ?? defaultClaudeRunner;
    const tempKey = `start-${Date.now()}`;
    try {
      const res = await runner(
        this.binary,
        ["-p", prompt, "--output-format", "json"],
        safeCwd,
        Math.min(opts?.timeoutMs ?? 120_000, 300_000),
        (child) => this.running.set(tempKey, child),
      );
      if (res.exitCode !== 0) {
        return { ok: false, agent: "claude", error: (res.stderr || `exit ${res.exitCode}`).slice(0, 500) };
      }
      const parsed = this.parseClaudeJsonOutput(res.stdout);
      return { ok: true, agent: "claude", sessionId: parsed.sessionId, output: parsed.output };
    } catch (error) {
      return { ok: false, agent: "claude", error: error instanceof Error ? error.message : String(error) };
    } finally {
      this.running.delete(tempKey);
    }
  }

  async sendInput(sessionId: string, prompt: string, cwd?: string, opts?: { timeoutMs?: number }): Promise<AgentDispatchResult> {
    if (!SAFE_SESSION_ID.test(sessionId)) return { ok: false, agent: "claude", error: "Invalid session ID" };
    if (!this.isBinaryAvailable()) return { ok: false, agent: "claude", error: "claude CLI 不可用" };
    let resolvedCwd = cwd;
    if (!resolvedCwd) {
      const match = this.findSessionFiles().find(f => f.id === sessionId);
      if (match) resolvedCwd = parseJsonlMessages(safeReadTail(match.path, 64 * 1024).text).cwd;
    }
    const safeCwd = this.assertSafeCwd(resolvedCwd || homedir());
    const runner = this.options.runner ?? defaultClaudeRunner;
    try {
      const res = await runner(
        this.binary,
        ["-p", prompt, "--resume", sessionId, "--output-format", "json"],
        safeCwd,
        Math.min(opts?.timeoutMs ?? 120_000, 300_000),
        (child) => this.running.set(sessionId, child),
      );
      if (res.exitCode !== 0) {
        return { ok: false, agent: "claude", sessionId, error: (res.stderr || `exit ${res.exitCode}`).slice(0, 500) };
      }
      const parsed = this.parseClaudeJsonOutput(res.stdout);
      return { ok: true, agent: "claude", sessionId: parsed.sessionId ?? sessionId, output: parsed.output };
    } catch (error) {
      return { ok: false, agent: "claude", sessionId, error: error instanceof Error ? error.message : String(error) };
    } finally {
      this.running.delete(sessionId);
    }
  }

  async interrupt(sessionId: string): Promise<{ ok: boolean; note?: string }> {
    const child = this.running.get(sessionId);
    if (!child) return { ok: false, note: "未找到由 Argus 托管的运行中 Claude 会话" };
    child.kill("SIGTERM");
    this.running.delete(sessionId);
    return { ok: true, note: "已发送终止信号" };
  }
}

/** Read-only transcript observer adapter for Qoder, Cursor, Antigravity, opencode. */
export class TranscriptAgentAdapter implements AgentRuntimeAdapter {
  constructor(
    readonly agent: AgentKind,
    readonly label: string,
    private readonly rootDir: string,
    private readonly maxDepth: number,
    private readonly filePredicate: (fullPath: string, name: string) => boolean,
    private readonly idFromPath: (fullPath: string) => string = (p) => basename(p, ".jsonl"),
  ) {}

  private scan(): { id: string; path: string; mtimeMs: number }[] {
    return walkFiles(this.rootDir, this.maxDepth, this.filePredicate).map(f => ({
      id: this.idFromPath(f.path),
      path: f.path,
      mtimeMs: f.mtimeMs,
    }));
  }

  async status(): Promise<AgentStatus> {
    const files = this.scan();
    const now = Date.now();
    return {
      agent: this.agent,
      label: this.label,
      available: files.length > 0,
      capabilities: ["read"],
      activeSessions: files.filter(f => now - f.mtimeMs <= ACTIVE_FRESHNESS_MS).length,
      detail: files.length > 0 ? `${files.length} transcript(s)` : "no local transcripts",
    };
  }

  async listSessions(limit = 30): Promise<AgentSessionSummary[]> {
    const files = this.scan().slice(0, limit);
    const now = Date.now();
    return files.map(file => {
      const { text } = safeReadTail(file.path, 64 * 1024);
      const parsed = parseJsonlMessages(text);
      return {
        id: file.id,
        agent: this.agent,
        title: parsed.firstUser || file.id,
        cwd: parsed.cwd,
        updatedAt: Math.round(file.mtimeMs),
        status: now - file.mtimeMs <= ACTIVE_FRESHNESS_MS ? "active" : "idle",
        capabilities: ["read"],
      };
    });
  }

  async readSession(sessionId: string, limit = 10): Promise<AgentReadResult> {
    if (!SAFE_SESSION_ID.test(sessionId)) throw new Error("Invalid session ID");
    const match = this.scan().find(f => f.id === sessionId);
    if (!match) throw new Error(`${this.label} session not found`);
    const { text, truncated } = safeReadTail(match.path);
    const parsed = parseJsonlMessages(text);
    return { agent: this.agent, sessionId, turns: groupMessagesIntoTurns(parsed.messages, limit), truncated };
  }
}

export class MultiAgentRegistry {
  private adapters = new Map<AgentKind, AgentRuntimeAdapter>();

  constructor(adapters: AgentRuntimeAdapter[]) {
    for (const adapter of adapters) this.adapters.set(adapter.agent, adapter);
  }

  get(agent: AgentKind): AgentRuntimeAdapter {
    const adapter = this.adapters.get(agent);
    if (!adapter) throw new Error(`Unsupported agent: ${agent}`);
    return adapter;
  }

  async listAgents(): Promise<AgentStatus[]> {
    return Promise.all([...this.adapters.values()].map(a => a.status()));
  }

  async listSessions(opts: { agent?: AgentKind; limit?: number } = {}): Promise<AgentSessionSummary[]> {
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
    if (opts.agent) return this.get(opts.agent).listSessions(limit);
    const all = await Promise.all([...this.adapters.values()].map(a => a.listSessions(limit).catch(() => [])));
    return all.flat().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }

  async readSession(agent: AgentKind, sessionId: string, limit = 10): Promise<AgentReadResult> {
    return this.get(agent).readSession(sessionId, Math.min(Math.max(limit, 1), 30));
  }

  async startSession(agent: AgentKind, cwd: string, prompt: string): Promise<AgentDispatchResult> {
    const adapter = this.get(agent);
    if (!adapter.startSession) throw new Error(`${adapter.label} 暂不支持远程新建会话`);
    return adapter.startSession(cwd, prompt);
  }

  async sendInput(agent: AgentKind, sessionId: string, prompt: string, cwd?: string): Promise<AgentDispatchResult> {
    const adapter = this.get(agent);
    if (!adapter.sendInput) throw new Error(`${adapter.label} 暂不支持远程输入`);
    return adapter.sendInput(sessionId, prompt, cwd);
  }

  async interrupt(agent: AgentKind, sessionId: string): Promise<{ ok: boolean; note?: string }> {
    const adapter = this.get(agent);
    if (!adapter.interrupt) throw new Error(`${adapter.label} 暂不支持远程中断`);
    return adapter.interrupt(sessionId);
  }
}

export function createDefaultMultiAgentRegistry(bridge: DesktopBridge): MultiAgentRegistry {
  const home = homedir();
  return new MultiAgentRegistry([
    new CodexDesktopAdapter(bridge),
    new ClaudeCodeAdapter(),
    new TranscriptAgentAdapter("qoder", "Qoder", join(home, ".qoder", "projects"), 4, (p, n) => p.replace(/\\/g, "/").includes("/transcript/") && n.endsWith(".jsonl")),
    new TranscriptAgentAdapter("cursor", "Cursor", join(home, ".cursor", "projects"), 5, (p, n) => p.replace(/\\/g, "/").includes("/agent-transcripts/") && n.endsWith(".jsonl")),
    new TranscriptAgentAdapter("antigravity", "Antigravity", join(home, ".gemini", "antigravity", "brain"), 5, (_p, n) => n === "transcript.jsonl", (p) => {
      const parts = p.split(/[\\/]/);
      const idx = parts.indexOf("brain");
      return idx >= 0 && parts[idx + 1] ? parts[idx + 1] : basename(p);
    }),
  ]);
}
