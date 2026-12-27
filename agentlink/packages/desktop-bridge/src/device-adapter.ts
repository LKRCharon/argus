import type { DeviceOperation } from "@agentlink/wire";
import type { DesktopBridge } from "./bridge";
import type { DeviceAdapter, DeviceContext } from "./device-channel";
import { collectHostTelemetry } from "./telemetry";

interface ThreadSubscription {
  threadId: string;
  release: () => void;
  emit: (event: Record<string, unknown>) => void;
}

export class DesktopDeviceAdapter implements DeviceAdapter {
  private subscriptions = new Map<string, ThreadSubscription>();
  private readonly onBridgeEvent: (event: Record<string, unknown>) => void;

  constructor(private bridge: DesktopBridge, private view?: DeviceAdapter) {
    this.onBridgeEvent = (event) => {
      if (!event || typeof event !== "object") return;
      const type = event.type;
      if (type === "connection" || type === "alert" || type === "alert-resolved") {
        for (const sub of this.subscriptions.values()) sub.emit(event);
        return;
      }
      const threadId = typeof event.threadId === "string" ? event.threadId : "";
      if (!threadId) return;
      for (const sub of this.subscriptions.values()) {
        if (sub.threadId === threadId) sub.emit(event);
      }
    };
    this.bridge.on("event", this.onBridgeEvent);
  }

  close() {
    this.bridge.off("event", this.onBridgeEvent);
    for (const sub of this.subscriptions.values()) sub.release();
    this.subscriptions.clear();
  }

  async release(session: string) {
    this.subscriptions.get(session)?.release();
    this.subscriptions.delete(session);
    await this.view?.release(session);
  }

  private async ensureSubscribed(threadId: string, context: DeviceContext) {
    const existing = this.subscriptions.get(context.session);
    const emit = (event: Record<string, unknown>) => context.emit?.("desktop.read", event);
    if (existing?.threadId === threadId) {
      existing.emit = emit;
      return;
    }
    existing?.release();
    this.subscriptions.delete(context.session);
    const release = await this.bridge.subscribe(threadId);
    try { context.check(); } catch (error) { release(); throw error; }
    this.subscriptions.set(context.session, { threadId, release, emit });
  }

  async execute(op: DeviceOperation, p: any, context: DeviceContext): Promise<unknown> {
    context.check();
    const b = this.bridge;
    switch (op) {
      case "desktop.status": return { desktopConnected: b.ipc.connected, platform: process.platform, transport: "paired-e2ee", permissions: "inherit", streaming: true, observedBroadcastVersion: b.ipc.observedBroadcastVersion };
      case "desktop.probe": return b.probeCompatibility();
      case "desktop.telemetry": return collectHostTelemetry(b);
      case "desktop.projects": return b.projects();
      case "desktop.threads": return b.list(p.cursor ?? null, p.projectId);
      case "desktop.history": return b.history(p.threadId, p.cursor ?? null);
      case "desktop.settings": return { settings: await b.settings(p.threadId) };
      case "desktop.select": await b.select(p.threadId, context.check); return { ok: true };
      case "desktop.subscribe": {
        await this.ensureSubscribed(p.threadId, context);
        return { subscribed: true, snapshot: b.snapshot(p.threadId) };
      }
      case "desktop.unsubscribe": {
        const existing = this.subscriptions.get(context.session);
        if (existing && existing.threadId === p.threadId) {
          existing.release();
          this.subscriptions.delete(context.session);
        }
        return { ok: true };
      }
      case "desktop.snapshot": {
        await this.ensureSubscribed(p.threadId, context);
        return b.snapshot(p.threadId);
      }
      case "desktop.create": return { creation: await b.create(p.projectId, p.clientCreationId, p.title, context.check) };
      case "desktop.input": return { delivery: await b.send(p.threadId, p.text, p.clientMessageId, p.mode, context.check) };
      case "desktop.interrupt": return { result: await b.interrupt(p.threadId, p.turnId, context.check) };
      case "desktop.approval": return { result: await b.approval(p.threadId, p.requestId, p.method, p.decision, context.check) };
      case "desktop.delivery": return { delivery: b.deliveries.get(p.id) };
      case "desktop.creation": return { creation: b.deliveries.creation(p.id) };
      case "desktop.alerts": return b.alerts.list({ unresolvedOnly: p.unresolvedOnly === true, limit: p.limit });
      case "desktop.alert.action":
        if (p.dismiss && p.alertId) return b.alerts.dismiss(p.alertId);
        if (p.actionId) return b.executeAlertAction(p.actionId, context.check);
        throw new Error("Invalid alert action payload");
      case "agents.list": return { agents: await b.agents.listAgents() };
      case "agents.sessions": return { sessions: await b.agents.listSessions({ agent: p.agent, limit: p.limit }) };
      case "agents.read": return b.agents.readSession(p.agent, p.sessionId, p.limit);
      case "agents.start": return b.agents.startSession(p.agent, p.cwd, p.prompt);
      case "agents.input": return b.agents.sendInput(p.agent, p.sessionId, p.prompt, p.cwd);
      case "agents.interrupt": return b.agents.interrupt(p.agent, p.sessionId);
      default: if (this.view) return this.view.execute(op, p, context); throw new Error("AppView not enabled on this device");
    }
  }
}
