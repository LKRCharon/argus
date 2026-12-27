import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import type { Message } from "./ipc";

export type AlertSeverity = "info" | "warning" | "critical";
export type AlertKind =
  | "approval_requested"
  | "approval_resolved"
  | "turn_stalled"
  | "turn_completed"
  | "turn_failed"
  | "ipc_drift"
  | "connection_lost"
  | "connection_restored"
  | "system";

export interface PublicAlertAction {
  actionId: string;
  label: string;
  kind: "approval" | "interrupt";
}

interface InternalAlertAction extends PublicAlertAction {
  alertId: string;
  threadId: string;
  requestId?: string | number;
  method?: string;
  decision?: unknown;
  turnId?: string;
  expiresAt: number;
}

export interface AlertRecord {
  id: string;
  kind: AlertKind;
  severity: AlertSeverity;
  title: string;
  detail: string;
  threadId?: string;
  turnId?: string;
  requestKey?: string;
  createdAt: number;
  resolvedAt: number | null;
  resolution?: string;
  actions: PublicAlertAction[];
}

export interface AlertActionExecutor {
  approve: (threadId: string, requestId: string | number, method: string, decision: unknown) => Promise<unknown>;
  interrupt: (threadId: string, turnId: string) => Promise<unknown>;
}

export interface AlertHubOptions {
  stallThresholdMs?: number;
  actionTtlMs?: number;
  maxAlerts?: number;
  now?: () => number;
  checkIntervalMs?: number;
}

interface ActiveTurnState {
  threadId: string;
  turnId: string;
  title: string;
  fingerprint: string;
  lastProgressAt: number;
  stalledAlerted: boolean;
}

export class AlertHub extends EventEmitter {
  private readonly stallThresholdMs: number;
  private readonly actionTtlMs: number;
  private readonly maxAlerts: number;
  private readonly now: () => number;

  private alerts: AlertRecord[] = [];
  private activeApprovals = new Map<string, AlertRecord>();
  private activeTurns = new Map<string, ActiveTurnState>();
  private actionTokens = new Map<string, InternalAlertAction>();
  private executingActions = new Set<string>();
  private lastEventKeyAt = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: AlertHubOptions = {}) {
    super();
    this.stallThresholdMs = options.stallThresholdMs ?? 5 * 60 * 1000;
    this.actionTtlMs = options.actionTtlMs ?? 30 * 60 * 1000;
    this.maxAlerts = options.maxAlerts ?? 100;
    this.now = options.now ?? (() => Date.now());
    const interval = options.checkIntervalMs ?? 30_000;
    if (interval > 0) {
      this.timer = setInterval(() => this.checkStalls(), interval);
      this.timer.unref?.();
    }
  }

  close(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private newId(prefix: string): string {
    return `${prefix}_${randomBytes(8).toString("hex")}`;
  }

  private pruneExpiredTokens(): void {
    const t = this.now();
    for (const [id, token] of this.actionTokens) {
      if (token.expiresAt <= t) this.actionTokens.delete(id);
    }
    while (this.actionTokens.size > 512) {
      const oldest = this.actionTokens.keys().next().value;
      if (!oldest) break;
      this.actionTokens.delete(oldest);
    }
  }

  private revokeAlertActions(alertId: string): void {
    for (const [id, token] of this.actionTokens) {
      if (token.alertId === alertId) this.actionTokens.delete(id);
    }
  }

  private pushAlert(alert: AlertRecord): AlertRecord {
    this.alerts.unshift(alert);
    if (this.alerts.length > this.maxAlerts) {
      const removed = this.alerts.splice(this.maxAlerts);
      for (const old of removed) this.revokeAlertActions(old.id);
    }
    this.emit("alert", alert);
    return alert;
  }

  private resolveAlert(alert: AlertRecord, resolution: string): void {
    if (alert.resolvedAt !== null) return;
    alert.resolvedAt = this.now();
    alert.resolution = resolution;
    alert.actions = [];
    this.revokeAlertActions(alert.id);
    if (alert.requestKey) this.activeApprovals.delete(alert.requestKey);
    this.emit("alert-resolved", alert);
  }

  observeView(threadId: string, view: Message): void {
    if (!view || typeof view !== "object") return;
    const t = this.now();
    const threadTitle = typeof view.title === "string" && view.title ? view.title.slice(0, 120) : threadId.slice(0, 8);

    // 1. Track pending approval requests
    const requests = Array.isArray(view.requests) ? view.requests : [];
    const seenKeys = new Set<string>();
    for (const req of requests) {
      if (!req || req.id == null || typeof req.method !== "string") continue;
      const requestKey = `${threadId}:${req.method}:${String(req.id)}`;
      seenKeys.add(requestKey);
      if (this.activeApprovals.has(requestKey)) continue;

      this.pruneExpiredTokens();
      const alertId = this.newId("apr");
      const rawActions = Array.isArray(req.actions) ? req.actions : [];
      const publicActions: PublicAlertAction[] = [];

      for (const item of rawActions) {
        if (!item || typeof item.label !== "string" || item.value === undefined) continue;
        const actionId = randomBytes(8).toString("hex");
        this.actionTokens.set(actionId, {
          actionId,
          alertId,
          label: item.label,
          kind: "approval",
          threadId,
          requestId: req.id,
          method: req.method,
          decision: structuredClone(item.value),
          expiresAt: t + this.actionTtlMs,
        });
        publicActions.push({ actionId, label: item.label, kind: "approval" });
      }

      const detailParts: string[] = [];
      if (typeof req.reason === "string" && req.reason.trim()) detailParts.push(req.reason.trim());
      if (typeof req.command === "string" && req.command.trim()) detailParts.push(`$ ${req.command.trim()}`);
      if (typeof req.cwd === "string" && req.cwd.trim()) detailParts.push(`cwd: ${req.cwd.trim()}`);
      const detail = (detailParts.join("\n") || req.method).slice(0, 800);

      const alert: AlertRecord = {
        id: alertId,
        kind: "approval_requested",
        severity: "warning",
        title: `需要审批：${threadTitle}`,
        detail,
        threadId,
        requestKey,
        createdAt: t,
        resolvedAt: null,
        actions: publicActions,
      };
      this.activeApprovals.set(requestKey, alert);
      this.pushAlert(alert);
    }

    for (const [key, alert] of [...this.activeApprovals.entries()]) {
      if (alert.threadId === threadId && !seenKeys.has(key)) {
        this.resolveAlert(alert, "已在客户端处理");
      }
    }

    // 2. Track active turns for stall / completion / failure
    const turns = Array.isArray(view.turns) ? view.turns : [];
    const latestTurn = turns.at(-1);
    const prev = this.activeTurns.get(threadId);

    if (latestTurn && typeof latestTurn.id === "string") {
      const status = String(latestTurn.status ?? "");
      const fingerprint = JSON.stringify(
        (Array.isArray(latestTurn.messages) ? latestTurn.messages : []).map((m: any) => [
          m.type,
          typeof m.text === "string" ? m.text.length : 0,
          typeof m.detail === "string" ? m.detail.length : 0,
          m.status ?? "",
        ]),
      );

      if (status === "inProgress") {
        if (!prev || prev.turnId !== latestTurn.id) {
          this.activeTurns.set(threadId, {
            threadId,
            turnId: latestTurn.id,
            title: threadTitle,
            fingerprint,
            lastProgressAt: t,
            stalledAlerted: false,
          });
        } else if (prev.fingerprint !== fingerprint) {
          prev.fingerprint = fingerprint;
          prev.lastProgressAt = t;
          prev.stalledAlerted = false;
        }
      } else if (prev && prev.turnId === latestTurn.id) {
        this.activeTurns.delete(threadId);
        // Resolve any open stall alerts for this turn
        for (const alert of this.alerts) {
          if (alert.kind === "turn_stalled" && alert.threadId === threadId && alert.turnId === latestTurn.id && alert.resolvedAt === null) {
            this.resolveAlert(alert, `回合状态：${status}`);
          }
        }
        if (status === "completed") {
          const lastAssistant = (Array.isArray(latestTurn.messages) ? latestTurn.messages : [])
            .filter((m: any) => m.type === "assistant" && typeof m.text === "string")
            .at(-1)?.text ?? "";
          this.pushAlert({
            id: this.newId("done"),
            kind: "turn_completed",
            severity: "info",
            title: `任务完成：${threadTitle}`,
            detail: lastAssistant.trim().slice(0, 400) || "回合已完成。",
            threadId,
            turnId: latestTurn.id,
            createdAt: t,
            resolvedAt: t,
            resolution: "completed",
            actions: [],
          });
        } else if (status === "failed") {
          this.pushAlert({
            id: this.newId("fail"),
            kind: "turn_failed",
            severity: "critical",
            title: `任务失败：${threadTitle}`,
            detail: String(latestTurn.error ?? "回合执行失败").slice(0, 400),
            threadId,
            turnId: latestTurn.id,
            createdAt: t,
            resolvedAt: null,
            actions: [],
          });
        }
      }
    }
  }

  checkStalls(): AlertRecord[] {
    const t = this.now();
    const emitted: AlertRecord[] = [];
    for (const state of this.activeTurns.values()) {
      if (state.stalledAlerted) continue;
      if (t - state.lastProgressAt < this.stallThresholdMs) continue;
      // If an approval is already pending for this thread, don't duplicate a stall alert.
      const hasApproval = [...this.activeApprovals.values()].some(a => a.threadId === state.threadId);
      if (hasApproval) continue;

      state.stalledAlerted = true;
      this.pruneExpiredTokens();
      const alertId = this.newId("stall");
      const actionId = randomBytes(8).toString("hex");
      this.actionTokens.set(actionId, {
        actionId,
        alertId,
        label: "停止当前任务",
        kind: "interrupt",
        threadId: state.threadId,
        turnId: state.turnId,
        expiresAt: t + this.actionTtlMs,
      });
      const mins = Math.max(1, Math.round((t - state.lastProgressAt) / 60_000));
      const alert = this.pushAlert({
        id: alertId,
        kind: "turn_stalled",
        severity: "warning",
        title: `任务可能卡住：${state.title}`,
        detail: `已超过 ${mins} 分钟无新输出，可检查进度或直接停止当前回合。`,
        threadId: state.threadId,
        turnId: state.turnId,
        createdAt: t,
        resolvedAt: null,
        actions: [{ actionId, label: "停止当前任务", kind: "interrupt" }],
      });
      emitted.push(alert);
    }
    return emitted;
  }

  recordEvent(input: {
    kind: AlertKind;
    severity: AlertSeverity;
    title: string;
    detail: string;
    threadId?: string;
    dedupeKey?: string;
    cooldownMs?: number;
  }): AlertRecord | null {
    const t = this.now();
    if (input.dedupeKey) {
      const prevAt = this.lastEventKeyAt.get(input.dedupeKey);
      if (prevAt !== undefined && t - prevAt < (input.cooldownMs ?? 60_000)) {
        return null;
      }
      this.lastEventKeyAt.set(input.dedupeKey, t);
    }
    return this.pushAlert({
      id: this.newId("evt"),
      kind: input.kind,
      severity: input.severity,
      title: input.title.slice(0, 160),
      detail: input.detail.slice(0, 800),
      threadId: input.threadId,
      createdAt: t,
      resolvedAt: input.severity === "info" ? t : null,
      actions: [],
    });
  }

  async executeAction(
    actionId: string,
    executor: AlertActionExecutor,
  ): Promise<{ ok: true; alertId: string; resolution: string; result: unknown }> {
    this.pruneExpiredTokens();
    const token = this.actionTokens.get(actionId);
    if (!token) throw new Error("该审批或告警操作已处理或已过期");
    if (this.executingActions.has(token.alertId)) {
      throw new Error("该操作正在执行中，请勿重复点击");
    }
    this.executingActions.add(token.alertId);
    try {
      const result = token.kind === "approval"
        ? await executor.approve(token.threadId, token.requestId!, token.method!, token.decision)
        : await executor.interrupt(token.threadId, token.turnId!);
      const alert = this.alerts.find(a => a.id === token.alertId);
      if (alert) this.resolveAlert(alert, token.label);
      else this.revokeAlertActions(token.alertId);
      return { ok: true, alertId: token.alertId, resolution: token.label, result };
    } finally {
      this.executingActions.delete(token.alertId);
    }
  }

  dismiss(alertId: string): { dismissed: boolean } {
    const alert = this.alerts.find(a => a.id === alertId);
    if (!alert) return { dismissed: false };
    if (alert.kind === "approval_requested" && alert.resolvedAt === null) {
      throw new Error("待处理审批不能直接忽略，请先做出允许或拒绝决定");
    }
    this.resolveAlert(alert, "已忽略");
    return { dismissed: true };
  }

  list(opts?: { unresolvedOnly?: boolean; limit?: number }): {
    pendingApprovals: AlertRecord[];
    alerts: AlertRecord[];
    unresolvedCount: number;
    stalledTurns: number;
  } {
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), this.maxAlerts);
    const unresolved = this.alerts.filter(a => a.resolvedAt === null);
    const pendingApprovals = [...this.activeApprovals.values()];
    const alerts = (opts?.unresolvedOnly ? unresolved : this.alerts).slice(0, limit);
    const stalledTurns = [...this.activeTurns.values()].filter(t => t.stalledAlerted).length;
    return {
      pendingApprovals,
      alerts,
      unresolvedCount: unresolved.length,
      stalledTurns,
    };
  }
}

export interface TelegramInteractiveBridgeOptions {
  botToken: string;
  chatId: string;
  deviceName?: string;
  hub: AlertHub;
  executor: AlertActionExecutor;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
}

export interface TelegramUpdate {
  update_id: number;
  callback_query?: {
    id: string;
    from?: { id: number | string; username?: string };
    message?: { message_id: number; chat?: { id: number | string }; text?: string };
    data?: string;
  };
}

/**
 * Opt-in Telegram interactive approval & alert bridge.
 * Strict ADR-0028 invariants:
 * - Only activates when explicitly configured with botToken + chatId.
 * - Egress strictly targets https://api.telegram.org/bot<token>/*.
 * - Fail-closed on any callback from an unauthorized chatId.
 */
export class TelegramInteractiveBridge {
  private readonly botToken: string;
  private readonly chatId: string;
  private readonly deviceName: string;
  private readonly hub: AlertHub;
  private readonly executor: AlertActionExecutor;
  private readonly fetchImpl: typeof fetch;
  private readonly messageByAlertId = new Map<string, { messageId: number; text: string }>();
  private readonly onAlert: (alert: AlertRecord) => void;
  private readonly onResolved: (alert: AlertRecord) => void;
  private offset = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(options: TelegramInteractiveBridgeOptions) {
    if (!options.botToken?.trim() || !options.chatId?.trim()) {
      throw new Error("TelegramInteractiveBridge requires botToken and chatId");
    }
    this.botToken = options.botToken.trim();
    this.chatId = String(options.chatId).trim();
    this.deviceName = options.deviceName ?? "Argus";
    this.hub = options.hub;
    this.executor = options.executor;
    this.fetchImpl = options.fetchImpl ?? fetch;

    this.onAlert = (alert) => { void this.sendAlert(alert).catch(() => {}); };
    this.onResolved = (alert) => { void this.markResolved(alert).catch(() => {}); };
    this.hub.on("alert", this.onAlert);
    this.hub.on("alert-resolved", this.onResolved);
  }

  private apiUrl(method: string): string {
    return `https://api.telegram.org/bot${this.botToken}/${method}`;
  }

  private async callTelegram(method: string, payload: Record<string, unknown>): Promise<any> {
    const res = await this.fetchImpl(this.apiUrl(method), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Telegram API ${method} failed (HTTP ${res.status})`);
    return res.json();
  }

  async sendAlert(alert: AlertRecord): Promise<number | null> {
    const badge = alert.severity === "critical" ? "🔴" : alert.severity === "warning" ? "🟡" : "🟢";
    const text = `${badge} [${this.deviceName}] ${alert.title}\n\n${alert.detail}`.slice(0, 3500);
    const inlineKeyboard = alert.actions.length
      ? [alert.actions.slice(0, 4).map(action => ({
          text: action.label.slice(0, 32),
          callback_data: `argus:${action.actionId}`,
        }))]
      : undefined;

    const payload: Record<string, unknown> = {
      chat_id: this.chatId,
      text,
      disable_notification: alert.severity === "info",
    };
    if (inlineKeyboard) payload.reply_markup = { inline_keyboard: inlineKeyboard };

    const res = await this.callTelegram("sendMessage", payload);
    const messageId = typeof res?.result?.message_id === "number" ? res.result.message_id : null;
    if (messageId !== null) {
      this.messageByAlertId.set(alert.id, { messageId, text });
      if (this.messageByAlertId.size > 200) {
        const oldest = this.messageByAlertId.keys().next().value;
        if (oldest) this.messageByAlertId.delete(oldest);
      }
    }
    return messageId;
  }

  async markResolved(alert: AlertRecord): Promise<void> {
    const tracked = this.messageByAlertId.get(alert.id);
    if (!tracked) return;
    this.messageByAlertId.delete(alert.id);
    const updatedText = `${tracked.text}\n\n✅ ${alert.resolution ?? "已处理"}`.slice(0, 3900);
    await this.callTelegram("editMessageText", {
      chat_id: this.chatId,
      message_id: tracked.messageId,
      text: updatedText,
      reply_markup: { inline_keyboard: [] },
    });
  }

  async handleUpdate(update: TelegramUpdate): Promise<{ handled: boolean; authorized: boolean; resolution?: string; error?: string }> {
    if (typeof update.update_id === "number" && update.update_id >= this.offset) {
      this.offset = update.update_id + 1;
    }
    const cb = update.callback_query;
    if (!cb || typeof cb.data !== "string" || !cb.data.startsWith("argus:")) {
      return { handled: false, authorized: true };
    }
    const sourceChatId = cb.message?.chat?.id ?? cb.from?.id;
    if (String(sourceChatId ?? "") !== this.chatId) {
      await this.callTelegram("answerCallbackQuery", {
        callback_query_id: cb.id,
        text: "未授权的操作来源",
        show_alert: true,
      }).catch(() => {});
      return { handled: true, authorized: false, error: "unauthorized chat" };
    }

    const actionId = cb.data.slice("argus:".length);
    try {
      const outcome = await this.hub.executeAction(actionId, this.executor);
      await this.callTelegram("answerCallbackQuery", {
        callback_query_id: cb.id,
        text: `已执行：${outcome.resolution}`,
      }).catch(() => {});
      return { handled: true, authorized: true, resolution: outcome.resolution };
    } catch (error) {
      const msg = error instanceof Error ? error.message : "执行失败";
      await this.callTelegram("answerCallbackQuery", {
        callback_query_id: cb.id,
        text: msg.slice(0, 180),
        show_alert: true,
      }).catch(() => {});
      return { handled: true, authorized: true, error: msg };
    }
  }

  async pollOnce(): Promise<number> {
    const res = await this.callTelegram("getUpdates", {
      offset: this.offset,
      timeout: 0,
      allowed_updates: ["callback_query"],
    });
    const updates = Array.isArray(res?.result) ? (res.result as TelegramUpdate[]) : [];
    for (const update of updates) {
      await this.handleUpdate(update);
    }
    return updates.length;
  }

  startPolling(intervalMs = 3000): void {
    if (this.closed || this.pollTimer) return;
    const tick = async () => {
      if (this.closed) return;
      try { await this.pollOnce(); } catch { /* transient network error */ }
      if (!this.closed) {
        this.pollTimer = setTimeout(() => void tick(), intervalMs);
        this.pollTimer.unref?.();
      }
    };
    this.pollTimer = setTimeout(() => void tick(), intervalMs);
    this.pollTimer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.hub.off("alert", this.onAlert);
    this.hub.off("alert-resolved", this.onResolved);
  }
}
