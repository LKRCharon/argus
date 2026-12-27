import { CollaborationStore, type CollaborationJob } from "./collaboration-store";
import { normalizeTailscaleHost } from "./security";
import { MAX_HANDOFF_REQUEST_BYTES, verifyHandoffBundle, verifyHandoffResult } from "./workspace-handoff";

export interface CollaborationDevice { id: string; name: string; upstream: string }
export type CollaborationFetch = (input: URL, init?: RequestInit) => Promise<Response>;
type JsonObject = Record<string, any>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const requestIdPattern = /^[a-zA-Z0-9_-]{8,80}$/;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_HANDOFF_RESPONSE_BYTES = MAX_HANDOFF_REQUEST_BYTES + 2 * 1024 * 1024;

async function readJson(response: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<JsonObject> {
  if (!response.body) throw new Error("设备响应为空");
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let bytes = 0, text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new Error("设备响应超出大小限制"); }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  } finally { reader.releaseLock(); }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("设备返回了无效 JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("设备响应格式无效");
  return value as JsonObject;
}

function safeJob(job: CollaborationJob) {
  const { promptHash: _promptHash, observedAt: _observedAt, ...safe } = job;
  return safe;
}

export class CollaborationClient {
  private devices = new Map<string, CollaborationDevice>();

  constructor(devices: CollaborationDevice[], readonly store: CollaborationStore, private fetchImpl: CollaborationFetch = fetch) {
    if (!Array.isArray(devices) || !devices.length || devices.length > 16) throw new Error("设备配置无效");
    for (const device of devices) {
      const url = new URL(device.upstream);
      const isLoopback = url.protocol === "http:" && url.hostname === "127.0.0.1" && Boolean(url.port);
      const isTailscaleHttps = url.protocol === "https:" && normalizeTailscaleHost(url.host) !== null;
      if (!/^[a-z0-9-]{1,40}$/.test(device.id) || this.devices.has(device.id) || typeof device.name !== "string" || !device.name || device.name.length > 100 || (!isLoopback && !isTailscaleHttps) || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
        throw new Error("协作设备必须使用已配置的回环地址或 Tailscale HTTPS 地址");
      }
      this.devices.set(device.id, { id: device.id, name: device.name, upstream: url.origin });
    }
  }

  private device(id: string): CollaborationDevice {
    const device = this.devices.get(id);
    if (!device) throw new Error("未找到指定设备");
    return device;
  }

  private async request(device: CollaborationDevice, path: string, body?: JsonObject, missing = false, timeoutMs = 45000, maxResponseBytes = MAX_RESPONSE_BYTES): Promise<JsonObject | null> {
    let token: string | undefined;
    if (body) {
      const session = await this.request(device, "/api/session", undefined, false, timeoutMs);
      if (typeof session?.token !== "string" || !session.token || session.token.length > 4096) throw new Error("设备会话不可用");
      token = session.token;
    }
    const response = await this.fetchImpl(new URL(path, device.upstream), {
      method: body ? "POST" : "GET",
      headers: body ? { Origin: device.upstream, "Content-Type": "application/json", "X-Argus-Token": token! } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (missing && response.status === 404) return null;
    if (!response.ok) throw new Error(`设备请求失败（HTTP ${response.status}）`);
    return readJson(response, maxResponseBytes);
  }

  private async liveTurn(device: CollaborationDevice, threadId: string, turnId: string | null, messageId: string): Promise<JsonObject | null> {
    const session = await this.request(device, "/api/session", undefined, false, 5000);
    if (typeof session?.token !== "string" || !session.token || session.token.length > 4096) return null;
    const url = new URL("/api/events", device.upstream);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const Socket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
    return new Promise(resolve => {
      let settled = false;
      const socket = new Socket(url.href, { headers: { Origin: device.upstream } });
      const finish = (turn: JsonObject | null) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        socket.close(); resolve(turn);
      };
      const timer = setTimeout(() => finish(null), 5000);
      socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "subscribe", threadId, token: session.token })));
      socket.addEventListener("error", () => finish(null));
      socket.addEventListener("close", () => finish(null));
      socket.addEventListener("message", event => {
        if (typeof event.data !== "string" || Buffer.byteLength(event.data, "utf8") > MAX_RESPONSE_BYTES) return finish(null);
        try {
          const message = JSON.parse(event.data);
          if (message.type === "error") return finish(null);
          if (message.type !== "snapshot" || message.threadId !== threadId || !Array.isArray(message.view?.turns)) return;
          const turn = message.view.turns.find((item: JsonObject) => item.id === turnId || Array.isArray(item.messages) && item.messages.some((entry: JsonObject) => entry.clientId === messageId));
          finish(turn && typeof turn.status === "string" ? turn : null);
        } catch { finish(null); }
      });
    });
  }

  async listDevices(): Promise<JsonObject[]> {
    return Promise.all([...this.devices.values()].map(async device => {
      try {
        const status = await this.request(device, "/api/status", undefined, false, 5000);
        return { id: device.id, name: device.name, connected: status?.desktopConnected === true, platform: status?.platform ?? null };
      } catch { return { id: device.id, name: device.name, connected: false, platform: null }; }
    }));
  }

  async listProjects(deviceId: string): Promise<JsonObject> {
    const result = await this.request(this.device(deviceId), "/api/projects");
    if (!Array.isArray(result?.projects)) throw new Error("项目列表格式无效");
    return { projects: result.projects.slice(0, 200).map((project: JsonObject) => ({ id: project.id, name: project.name, roots: Array.isArray(project.roots) ? project.roots.slice(0, 8) : [] })), truncated: result.projects.length > 200 };
  }

  async listThreads(deviceId: string, projectId?: string, cursor?: string): Promise<JsonObject> {
    if (projectId && !uuid.test(projectId)) throw new Error("项目编号无效");
    if (cursor && cursor.length > 1024) throw new Error("分页游标无效");
    const query = new URLSearchParams();
    if (projectId) query.set("projectId", projectId);
    if (cursor) query.set("cursor", cursor);
    const result = await this.request(this.device(deviceId), `/api/threads?${query}`);
    if (!Array.isArray(result?.threads)) throw new Error("会话列表格式无效");
    return { threads: result.threads.slice(0, 100).map((thread: JsonObject) => ({ id: thread.id, title: typeof thread.title === "string" ? thread.title.slice(0, 512) : "", cwd: typeof thread.cwd === "string" ? thread.cwd.slice(0, 4096) : "", updatedAt: thread.updatedAt })), nextCursor: result.nextCursor ?? null, truncated: result.threads.length > 100 };
  }

  async history(deviceId: string, threadId: string, cursor?: string): Promise<JsonObject> {
    if (!uuid.test(threadId) || cursor && cursor.length > 1024) throw new Error("会话编号或分页游标无效");
    const query = new URLSearchParams({ threadId });
    if (cursor) query.set("cursor", cursor);
    const result = await this.request(this.device(deviceId), `/api/history?${query}`);
    if (!Array.isArray(result?.turns)) throw new Error("会话历史格式无效");
    const turns = result.turns.slice(-6).map((turn: JsonObject) => ({
      id: turn.id, status: turn.status, error: typeof turn.error === "string" ? turn.error.slice(0, 512) : null,
      messages: (Array.isArray(turn.messages) ? turn.messages : []).slice(-20).map((message: JsonObject) => ({
        type: message.type, clientId: message.clientId,
        text: ["user", "assistant"].includes(message.type) && typeof message.text === "string" ? message.text.slice(-6000) : undefined,
        title: typeof message.title === "string" ? message.title.slice(0, 200) : undefined,
        status: message.status,
      })),
    }));
    return { turns, nextCursor: result.nextCursor ?? null };
  }

  async startTask(input: { requestId: string; deviceId: string; projectId: string; prompt: string }): Promise<JsonObject> {
    if (!requestIdPattern.test(input.requestId) || !uuid.test(input.projectId) || typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 32000) throw new Error("任务编号、项目或内容无效");
    const device = this.device(input.deviceId);
    const claimed = this.store.claim(input.requestId, input.deviceId, input.projectId, input.prompt);
    if (!claimed.fresh) return this.taskStatus(input.requestId);
    const creationId = `c_${input.requestId}`, messageId = `m_${input.requestId}`;
    try {
      this.store.update(input.requestId, "creating");
      const created = await this.request(device, "/api/new", { projectId: input.projectId, clientCreationId: creationId, title: input.prompt });
      const creation = created?.creation;
      if (!creation || typeof creation.state !== "string") throw new Error("创建状态无效");
      if (creation.state !== "created" || typeof creation.threadId !== "string" || !uuid.test(creation.threadId)) {
        return safeJob(this.store.update(input.requestId, creation.state === "blocked" ? "blocked" : "unknown", { note: "目标会话尚未确认创建；请查询任务状态。" }));
      }
      const threadId = creation.threadId;
      this.store.update(input.requestId, "selecting", { threadId });
      await this.request(device, "/api/select", { threadId });
      this.store.update(input.requestId, "dispatching", { threadId });
      const sent = await this.request(device, "/api/input", { threadId, text: input.prompt, mode: "send", clientMessageId: messageId });
      const delivery = sent?.delivery;
      if (!delivery || typeof delivery.state !== "string") throw new Error("投递状态无效");
      return safeJob(this.store.observe(input.requestId, delivery.state, delivery.updatedAt, { threadId, turnId: typeof delivery.turnId === "string" ? delivery.turnId : null, note: typeof delivery.note === "string" ? delivery.note.slice(0, 512) : null }));
    } catch {
      return safeJob(this.store.update(input.requestId, "unknown", { note: "连接中断或目标未确认；请使用同一任务编号查询状态，不会自动重发。" }));
    }
  }

  async taskStatus(requestId: string): Promise<JsonObject> {
    if (!requestIdPattern.test(requestId)) throw new Error("任务编号无效");
    let job = this.store.get(requestId);
    if (!job) throw new Error("未找到任务编号");
    const device = this.device(job.deviceId);
    try {
      const creation = (await this.request(device, `/api/creation/${encodeURIComponent(`c_${requestId}`)}`, undefined, true))?.creation;
      const threadId = typeof creation?.threadId === "string" && uuid.test(creation.threadId) ? creation.threadId : job.threadId;
      if (threadId && threadId !== job.threadId) job = this.store.update(requestId, job.state, { threadId, turnId: job.turnId, note: job.note });
      const delivery = (await this.request(device, `/api/delivery/${encodeURIComponent(`m_${requestId}`)}`, undefined, true))?.delivery;
      if (delivery && typeof delivery.state === "string") {
        job = this.store.observe(requestId, delivery.state, delivery.updatedAt, { threadId, turnId: typeof delivery.turnId === "string" ? delivery.turnId : null, note: typeof delivery.note === "string" ? delivery.note.slice(0, 512) : null });
      } else if (creation?.state === "blocked") job = this.store.update(requestId, "blocked", { threadId });
      if (!threadId) return safeJob(job);
      const history = await this.history(job.deviceId, threadId);
      const updated = (await this.request(device, `/api/delivery/${encodeURIComponent(`m_${requestId}`)}`, undefined, true))?.delivery;
      if (updated && typeof updated.state === "string") job = this.store.observe(requestId, updated.state, updated.updatedAt, { threadId, turnId: typeof updated.turnId === "string" ? updated.turnId : null, note: typeof updated.note === "string" ? updated.note.slice(0, 512) : null });
      const turn = history.turns.find((item: JsonObject) => item.id === job!.turnId || item.messages.some((message: JsonObject) => message.clientId === `m_${requestId}`));
      const live = await this.liveTurn(device, threadId, job.turnId, `m_${requestId}`).catch(() => null);
      const latest = live ?? turn;
      const result = latest?.messages?.filter((message: JsonObject) => message.type === "assistant" && typeof message.text === "string").at(-1)?.text?.slice(-6000) ?? null;
      if (live) {
        const state = live.status === "inProgress" ? "started" : ["completed", "failed", "interrupted"].includes(live.status) ? live.status : "unknown";
        return { ...safeJob(job), state, result, turnStatus: live.status, statusSource: "desktop-live" };
      }
      // The separate app-server can report an active desktop turn as interrupted.
      if (job.state === "interrupted") return { ...safeJob(job), state: "unknown", note: "无法确认桌面实时状态，请稍后查询。", result, turnStatus: null, statusSource: "unconfirmed" };
      return { ...safeJob(job), result, turnStatus: turn?.status ?? null, statusSource: "history" };
    } catch { return { ...safeJob(job), connection: "unavailable" }; }
  }

  async interruptTask(requestId: string): Promise<JsonObject> {
    const status = await this.taskStatus(requestId);
    if (status.connection === "unavailable" || status.state !== "started" || typeof status.threadId !== "string" || typeof status.turnId !== "string" || !uuid.test(status.turnId)) throw new Error("目标任务没有可确认的运行中回合");
    await this.request(this.device(status.deviceId), "/api/interrupt", { threadId: status.threadId, turnId: status.turnId });
    return { id: requestId, state: "interrupt_requested", threadId: status.threadId, turnId: status.turnId };
  }

  async listAgents(deviceId: string): Promise<JsonObject> {
    const result = await this.request(this.device(deviceId), "/api/agents", undefined, false, 10000);
    if (!Array.isArray(result?.agents)) throw new Error("设备 Agent 列表格式无效");
    return { deviceId, agents: result.agents };
  }

  async listAgentSessions(deviceId: string, agent?: string, limit = 20): Promise<JsonObject> {
    const query = new URLSearchParams({ limit: String(Math.min(Math.max(limit, 1), 50)) });
    if (agent) query.set("agent", agent);
    const result = await this.request(this.device(deviceId), `/api/agents/sessions?${query}`, undefined, false, 10000);
    if (!Array.isArray(result?.sessions)) throw new Error("Agent 会话列表格式无效");
    return { deviceId, sessions: result.sessions.slice(0, 50) };
  }

  async delegateToAgent(input: { requestId: string; deviceId: string; agent: string; cwd: string; prompt: string; sessionId?: string }): Promise<JsonObject> {
    if (!requestIdPattern.test(input.requestId) || typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 32000) {
      throw new Error("任务编号或内容无效");
    }
    const device = this.device(input.deviceId);
    const scopeKey = `agent:${input.agent}:${input.cwd}`;
    const claimed = this.store.claim(input.requestId, input.deviceId, scopeKey, input.prompt);
    if (!claimed.fresh) return safeJob(claimed.job);
    try {
      this.store.update(input.requestId, "dispatching");
      const endpoint = input.sessionId ? "/api/agents/input" : "/api/agents/start";
      const body = input.sessionId
        ? { agent: input.agent, sessionId: input.sessionId, cwd: input.cwd, prompt: input.prompt }
        : { agent: input.agent, cwd: input.cwd, prompt: input.prompt };
      const res = await this.request(device, endpoint, body, false, 130_000);
      if (!res?.ok) {
        return safeJob(this.store.update(input.requestId, "failed", { note: typeof res?.error === "string" ? res.error.slice(0, 512) : "目标 Agent 执行失败" }));
      }
      const saved = this.store.update(input.requestId, "completed", {
        threadId: typeof res.sessionId === "string" ? res.sessionId : input.sessionId ?? null,
        note: typeof res.output === "string" ? res.output.slice(0, 512) : null,
      });
      return { ...safeJob(saved), output: typeof res.output === "string" ? res.output.slice(0, 6000) : null };
    } catch {
      return safeJob(this.store.update(input.requestId, "unknown", { note: "跨 Agent 委派连接中断；请勿用新编号重发。" }));
    }
  }

  async handoffSync(input: {
    requestId: string;
    sourceDeviceId: string;
    sourceProjectId: string;
    targetDeviceId: string;
    targetProjectId?: string;
    paths?: string[];
    strict?: boolean;
    mode?: "auto" | "isolated-worktree" | "isolated-files";
    startAgentPrompt?: string;
  }): Promise<JsonObject> {
    if (!requestIdPattern.test(input.requestId) || !uuid.test(input.sourceProjectId)) {
      throw new Error("交接编号或源项目无效");
    }
    if (input.targetProjectId && !uuid.test(input.targetProjectId)) {
      throw new Error("目标项目编号无效");
    }
    const source = this.device(input.sourceDeviceId);
    const target = this.device(input.targetDeviceId);
    const handoffKey = `h_${input.requestId}`;

    const captured = await this.request(
      source,
      "/api/handoff/capture",
      { projectId: input.sourceProjectId, paths: input.paths, strict: input.strict === true },
      false,
      60_000,
      MAX_HANDOFF_RESPONSE_BYTES,
    );
    if (!captured?.bundle) throw new Error("源设备未返回有效的工作区快照");
    const { bundle } = verifyHandoffBundle(captured.bundle);

    const stagedRes = await this.request(
      target,
      "/api/handoff/stage",
      {
        handoffKey,
        bundle,
        projectId: input.targetProjectId,
        mode: input.mode ?? "auto",
      },
      false,
      60_000,
      MAX_HANDOFF_RESPONSE_BYTES,
    );
    const staged = stagedRes?.staged;
    if (!staged || typeof staged.workspace !== "string") throw new Error("目标设备暂存工作区失败");

    let delegation: JsonObject | null = null;
    if (input.startAgentPrompt?.trim()) {
      delegation = await this.delegateToAgent({
        requestId: `ha_${input.requestId}`,
        deviceId: input.targetDeviceId,
        agent: "claude",
        cwd: staged.workspace,
        prompt: input.startAgentPrompt,
      });
    }

    return {
      handoffKey,
      handoffId: bundle.handoffId,
      sourceDeviceId: input.sourceDeviceId,
      targetDeviceId: input.targetDeviceId,
      mode: staged.mode,
      stagedWorkspace: staged.workspace,
      baseCommit: bundle.baseCommit,
      targetCommit: staged.targetCommit ?? null,
      commitMatched: staged.commitMatched === true,
      branch: bundle.branch,
      fileCount: bundle.files.length,
      deletedCount: bundle.deleted.length,
      files: bundle.files.map(f => ({ path: f.path, size: f.size, sha256: f.sha256 })),
      deleted: bundle.deleted,
      skipped: Array.isArray(captured.skipped) ? captured.skipped : [],
      ...(delegation ? { delegation } : {}),
    };
  }

  async handoffStatus(deviceId: string, handoffKey: string): Promise<JsonObject> {
    if (!requestIdPattern.test(handoffKey)) throw new Error("交接编号无效");
    const res = await this.request(this.device(deviceId), `/api/handoff/${encodeURIComponent(handoffKey)}`, undefined, true, 15_000);
    if (!res?.staged) throw new Error("未找到对应的工作区交接记录");
    return { deviceId, staged: res.staged };
  }

  async handoffPull(input: {
    handoffKey: string;
    sourceDeviceId: string;
    targetDeviceId?: string;
    targetProjectId?: string;
    apply?: boolean;
  }): Promise<JsonObject> {
    if (!requestIdPattern.test(input.handoffKey)) throw new Error("交接编号无效");
    if (input.targetProjectId && !uuid.test(input.targetProjectId)) throw new Error("目标项目编号无效");
    const source = this.device(input.sourceDeviceId);
    const pulled = await this.request(
      source,
      "/api/handoff/result",
      { handoffKey: input.handoffKey },
      false,
      60_000,
      MAX_HANDOFF_RESPONSE_BYTES,
    );
    if (!pulled?.result) throw new Error("远端设备未返回有效的交接结果");
    const { result } = verifyHandoffResult(pulled.result);

    let applySummary: JsonObject | null = null;
    if (input.targetDeviceId && input.targetProjectId) {
      const target = this.device(input.targetDeviceId);
      applySummary = await this.request(
        target,
        "/api/handoff/apply",
        { projectId: input.targetProjectId, result, dryRun: input.apply !== true },
        false,
        60_000,
      );
    }

    return {
      handoffKey: input.handoffKey,
      resultId: result.resultId,
      baseHandoffId: result.baseHandoffId,
      changedCount: result.changed.length,
      deletedCount: result.deleted.length,
      changedFiles: result.changed.map(f => ({ path: f.path, size: f.size, sha256: f.sha256 })),
      deletedPaths: result.deleted,
      ...(applySummary ? { applyResult: applySummary } : {}),
    };
  }

  async handoffCleanup(deviceId: string, handoffKey: string): Promise<JsonObject> {
    if (!requestIdPattern.test(handoffKey)) throw new Error("交接编号无效");
    const res = await this.request(this.device(deviceId), "/api/handoff/cleanup", { handoffKey }, false, 30_000);
    return { deviceId, handoffKey, removed: res?.removed === true };
  }

  async listAlerts(deviceId?: string, unresolvedOnly = true): Promise<JsonObject> {
    const targets = deviceId ? [this.device(deviceId)] : [...this.devices.values()];
    const query = unresolvedOnly ? "/api/alerts?unresolved=1&limit=30" : "/api/alerts?limit=30";
    const results = await Promise.all(targets.map(async device => {
      try {
        const res = await this.request(device, query, undefined, false, 8_000);
        return {
          deviceId: device.id,
          name: device.name,
          reachable: true,
          unresolvedCount: typeof res?.unresolvedCount === "number" ? res.unresolvedCount : 0,
          stalledTurns: typeof res?.stalledTurns === "number" ? res.stalledTurns : 0,
          pendingApprovals: Array.isArray(res?.pendingApprovals) ? res.pendingApprovals.slice(0, 20) : [],
          alerts: Array.isArray(res?.alerts) ? res.alerts.slice(0, 30) : [],
        };
      } catch {
        return { deviceId: device.id, name: device.name, reachable: false, unresolvedCount: 0, stalledTurns: 0, pendingApprovals: [], alerts: [] };
      }
    }));
    return { devices: results };
  }

  async resolveAlertAction(deviceId: string, actionId: string): Promise<JsonObject> {
    if (!/^[a-f0-9]{8,64}$/.test(actionId)) throw new Error("审批操作编号无效");
    const res = await this.request(this.device(deviceId), "/api/alerts/action", { actionId }, false, 20_000);
    return { deviceId, ...res };
  }

  async fleetStatus(): Promise<JsonObject> {
    const devices = await Promise.all([...this.devices.values()].map(async device => {
      try {
        const telemetry = await this.request(device, "/api/telemetry", undefined, false, 8_000);
        return { id: device.id, name: device.name, online: true, telemetry };
      } catch {
        return { id: device.id, name: device.name, online: false, telemetry: null };
      }
    }));
    return { collectedAt: new Date().toISOString(), devices };
  }
}
