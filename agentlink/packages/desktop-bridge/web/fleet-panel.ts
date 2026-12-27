type Row = Record<string, any>;

export interface FleetPanelHost {
  canApprove: () => boolean;
  api: (path: string, body?: Row) => Promise<Row>;
  getGateway: () => Row | null;
  getDeviceName: () => string;
  onNotice: (text: string) => void;
  onNavigateDevice: (url: string) => void;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0m";
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  return hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
}

function formatAge(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export class FleetPanel {
  private readonly dialog: HTMLDialogElement;
  private readonly body: HTMLElement;
  private readonly badge: HTMLElement;
  private readonly toggle: HTMLButtonElement;
  private readonly refreshBtn: HTMLButtonElement;
  private loading = false;

  constructor(private readonly host: FleetPanelHost) {
    this.dialog = document.getElementById("fleet-dialog") as HTMLDialogElement;
    this.body = document.getElementById("fleet-body") as HTMLElement;
    this.badge = document.getElementById("alert-badge") as HTMLElement;
    this.toggle = document.getElementById("fleet-toggle") as HTMLButtonElement;
    this.refreshBtn = document.getElementById("fleet-refresh") as HTMLButtonElement;

    this.toggle.onclick = () => {
      if (!this.dialog.open) this.dialog.showModal();
      void this.refresh();
    };
    this.refreshBtn.onclick = () => void this.refresh();
    (document.getElementById("fleet-close") as HTMLButtonElement).onclick = () => this.dialog.close();
    this.dialog.addEventListener("click", (event) => {
      if (event.target === this.dialog) this.dialog.close();
    });
  }

  async syncBadge(): Promise<void> {
    try {
      const alerts = await this.host.api("/api/alerts?unresolved=1&limit=20");
      const count = typeof alerts?.unresolvedCount === "number" ? alerts.unresolvedCount : 0;
      this.setBadge(count);
    } catch {
      /* ignore when disconnected */
    }
  }

  setBadge(count: number): void {
    this.badge.textContent = count > 99 ? "99+" : String(count);
    this.badge.hidden = count <= 0;
  }

  onAlertEvent(): void {
    void this.syncBadge();
    if (this.dialog.open) void this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    this.refreshBtn.disabled = true;
    this.body.replaceChildren(el("p", "fleet-loading", "正在加载设备状态与配额…"));

    try {
      const gateway = this.host.getGateway();
      const cardsWrap = el("div", "fleet-cards");
      let totalUnresolved = 0;

      if (gateway?.fleetUrl) {
        const res = await fetch(gateway.fleetUrl, { cache: "no-store" });
        if (!res.ok) throw new Error(`获取设备总览失败（HTTP ${res.status}）`);
        const fleet = await res.json() as Row;
        for (const dev of fleet.devices ?? []) {
          totalUnresolved += dev.alerts?.unresolvedCount ?? 0;
          cardsWrap.append(this.renderDeviceCard(dev.name, dev.online, dev.telemetry, dev.id === gateway.deviceId ? null : dev.url));
        }
      } else {
        const telemetry = await this.host.api("/api/telemetry");
        totalUnresolved += telemetry?.alerts?.unresolvedCount ?? 0;
        cardsWrap.append(this.renderDeviceCard(this.host.getDeviceName(), true, telemetry, null));
      }

      const [alertsData, sessionsData] = await Promise.all([
        this.host.api("/api/alerts?unresolved=1&limit=20").catch(() => null),
        this.host.api("/api/agents/sessions?limit=12").catch(() => null),
      ]);

      const currentAlertsCount = typeof alertsData?.unresolvedCount === "number" ? alertsData.unresolvedCount : 0;
      this.setBadge(Math.max(totalUnresolved, currentAlertsCount));

      this.body.replaceChildren(
        cardsWrap,
        this.renderAlertsSection(alertsData),
        this.renderAgentsSessionsSection(sessionsData?.sessions ?? []),
      );
    } catch (error) {
      this.body.replaceChildren(el("p", "fleet-error", (error as Error).message || "加载失败"));
    } finally {
      this.loading = false;
      this.refreshBtn.disabled = false;
    }
  }

  private renderDeviceCard(name: string, online: boolean, telemetry: Row | null, switchUrl: string | null): HTMLElement {
    const card = el("section", "fleet-card");
    const head = el("div", "fleet-card-head");
    const titleWrap = el("div", "fleet-card-title");
    const dot = el("span", online && telemetry?.desktopConnected ? "fleet-dot ready" : online ? "fleet-dot warn" : "fleet-dot");
    titleWrap.append(dot, el("strong", undefined, name));
    if (telemetry?.platform) {
      titleWrap.append(el("span", "fleet-meta", `${telemetry.platform} · ${telemetry.hostname ?? ""}`));
    }
    head.append(titleWrap);
    if (switchUrl) {
      const btn = el("button", "fleet-link-btn", "切换");
      btn.type = "button";
      btn.onclick = () => { this.dialog.close(); this.host.onNavigateDevice(switchUrl); };
      head.append(btn);
    }
    card.append(head);

    if (!online || !telemetry) {
      card.append(el("p", "fleet-muted", "设备离线或暂不可达"));
      return card;
    }

    // IPC health + alert counters
    const badges = el("div", "fleet-pills");
    const ipc = telemetry.ipc;
    const ipcLabel = ipc?.fallbackMode === "none"
      ? `Codex IPC v${ipc.observedBroadcastVersion ?? ipc.expectedBroadcastVersion} 正常`
      : ipc?.connected ? "IPC 降级只读" : "Codex Desktop 未连接";
    badges.append(el("span", ipc?.fallbackMode === "none" ? "fleet-pill ok" : "fleet-pill warn", ipcLabel));
    if (telemetry.alerts?.pendingApprovalsCount > 0) {
      badges.append(el("span", "fleet-pill danger", `${telemetry.alerts.pendingApprovalsCount} 待审批`));
    }
    if (telemetry.alerts?.stalledTurns > 0) {
      badges.append(el("span", "fleet-pill warn", `${telemetry.alerts.stalledTurns} 疑似卡住`));
    }
    card.append(badges);

    // Multi-Agent pills
    if (Array.isArray(telemetry.agents) && telemetry.agents.length) {
      const row = el("div", "fleet-agents");
      for (const ag of telemetry.agents) {
        const cls = ag.available ? (ag.activeSessions > 0 ? "fleet-agent active" : "fleet-agent") : "fleet-agent off";
        const text = ag.activeSessions > 0 ? `${ag.label} · ${ag.activeSessions}` : ag.label;
        row.append(el("span", cls, text));
      }
      card.append(row);
    }

    // Codex quota bar
    const quota = telemetry.codexQuota;
    if (quota?.status === "quota" && quota.primary) {
      const quotaBox = el("div", "fleet-quota");
      const used = Math.min(100, Math.max(0, Number(quota.primary.usedPercent ?? 0)));
      const labelRow = el("div", "fleet-quota-head");
      labelRow.append(
        el("span", undefined, `Codex${quota.plan ? ` (${quota.plan})` : ""} 主窗口已用 ${used}%`),
        el("span", "fleet-meta", formatAge(quota.capturedAt)),
      );
      const track = el("div", "fleet-bar-track");
      const fill = el("div", used >= 85 ? "fleet-bar-fill danger" : used >= 60 ? "fleet-bar-fill warn" : "fleet-bar-fill");
      fill.style.width = `${used}%`;
      track.append(fill);
      quotaBox.append(labelRow, track);
      if (quota.secondary) {
        quotaBox.append(el("div", "fleet-meta", `次窗口已用 ${quota.secondary.usedPercent}%`));
      }
      card.append(quotaBox);
    } else if (quota?.status === "api-key") {
      card.append(el("p", "fleet-meta", "Codex: API Key 计费模式"));
    }

    // macOS Argus keep-awake summary
    if (telemetry.awake) {
      const aw = telemetry.awake;
      const line = `近 7 天防休眠：${aw.episodeCount7d} 次 · 累计 ${formatDuration(aw.totalAwakeSeconds7d)}（合盖 ${formatDuration(aw.totalClamshellSeconds7d)}）`;
      card.append(el("p", "fleet-meta", line));
    }

    return card;
  }

  private renderAlertsSection(alertsData: Row | null): HTMLElement {
    const section = el("section", "fleet-section");
    section.append(el("h3", undefined, "待处理审批与告警"));
    const items: Row[] = alertsData?.alerts ?? [];
    if (!items.length) {
      section.append(el("p", "fleet-muted", "当前设备没有未处理审批或告警。"));
      return section;
    }

    for (const item of items) {
      const box = el("div", `fleet-alert ${item.severity ?? "info"}`);
      box.append(el("strong", undefined, item.title ?? "告警"));
      if (item.detail) box.append(el("pre", "fleet-alert-detail", item.detail));
      if (!this.host.canApprove()) { section.append(box); continue; }
      const actionsRow = el("div", "fleet-alert-actions");
      for (const act of item.actions ?? []) {
        const btn = el("button", "fleet-action-btn", act.label);
        btn.type = "button";
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            await this.host.api("/api/alerts/action", { actionId: act.actionId });
            await this.refresh();
          } catch (error) {
            this.host.onNotice((error as Error).message);
            btn.disabled = false;
          }
        };
        actionsRow.append(btn);
      }
      if (item.kind !== "approval_requested") {
        const dismiss = el("button", "fleet-action-btn subtle", "忽略");
        dismiss.type = "button";
        dismiss.onclick = async () => {
          dismiss.disabled = true;
          try {
            await this.host.api("/api/alerts/action", { alertId: item.id, dismiss: true });
            await this.refresh();
          } catch (error) {
            this.host.onNotice((error as Error).message);
            dismiss.disabled = false;
          }
        };
        actionsRow.append(dismiss);
      }
      if (actionsRow.childElementCount) box.append(actionsRow);
      section.append(box);
    }
    return section;
  }

  private renderAgentsSessionsSection(sessions: Row[]): HTMLElement {
    const section = el("section", "fleet-section");
    section.append(el("h3", undefined, "多 Agent 最近会话（Claude / Qoder / Cursor / Antigravity / Codex）"));
    if (!sessions.length) {
      section.append(el("p", "fleet-muted", "未发现活跃的本地 Agent 会话。"));
      return section;
    }

    const list = el("div", "fleet-session-list");
    const preview = el("pre", "fleet-session-preview");
    preview.hidden = true;

    for (const s of sessions) {
      const btn = el("button", "fleet-session-row");
      btn.type = "button";
      const badge = el("span", s.status === "active" ? "fleet-pill ok" : "fleet-pill", String(s.agent));
      const title = el("span", "fleet-session-title", s.title || s.id);
      const cwd = el("span", "fleet-meta", typeof s.cwd === "string" ? s.cwd.split(/[\\/]/).filter(Boolean).slice(-2).join("/") : "");
      btn.append(badge, title, cwd);
      btn.onclick = async () => {
        preview.hidden = false;
        preview.textContent = "正在读取会话摘录…";
        try {
          const data = await this.host.api(`/api/agents/read?agent=${encodeURIComponent(s.agent)}&sessionId=${encodeURIComponent(s.id)}&limit=8`);
          const lines: string[] = [];
          for (const turn of data.turns ?? []) {
            for (const msg of turn.messages ?? []) {
              if (msg.text) lines.push(`[${msg.type}] ${msg.text.slice(0, 600)}`);
            }
          }
          preview.textContent = lines.join("\n\n") || "（暂无可展示的文本消息）";
        } catch (error) {
          preview.textContent = (error as Error).message || "读取失败";
        }
      };
      list.append(btn);
    }

    section.append(list, preview);
    return section;
  }
}
