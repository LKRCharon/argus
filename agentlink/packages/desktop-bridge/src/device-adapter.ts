import type { DeviceOperation } from "@agentlink/wire";
import type { DesktopBridge } from "./bridge";
import type { DeviceAdapter, DeviceContext } from "./device-channel";

export class DesktopDeviceAdapter implements DeviceAdapter {
  private subscriptions = new Map<string, { threadId: string; release: () => void }>();
  constructor(private bridge: DesktopBridge, private view?: DeviceAdapter) {}
  async release(session: string) {
    this.subscriptions.get(session)?.release(); this.subscriptions.delete(session);
    await this.view?.release(session);
  }
  async execute(op: DeviceOperation, p: any, context: DeviceContext): Promise<unknown> {
    context.check();
    const b = this.bridge;
    switch (op) {
      case "desktop.status": return { desktopConnected: b.ipc.connected, platform: process.platform, transport: "paired-e2ee", permissions: "inherit" };
      case "desktop.projects": return b.projects();
      case "desktop.threads": return b.list(p.cursor ?? null, p.projectId);
      case "desktop.history": return b.history(p.threadId, p.cursor ?? null);
      case "desktop.settings": return { settings: await b.settings(p.threadId) };
      case "desktop.select": await b.select(p.threadId, context.check); return { ok: true };
      case "desktop.snapshot": {
        const existing = this.subscriptions.get(context.session);
        if (existing?.threadId !== p.threadId) {
          existing?.release(); this.subscriptions.delete(context.session);
          const release = await b.subscribe(p.threadId);
          try { context.check(); } catch (error) { release(); throw error; }
          this.subscriptions.set(context.session, { threadId: p.threadId, release });
        }
        return b.snapshot(p.threadId);
      }
      case "desktop.create": return { creation: await b.create(p.projectId, p.clientCreationId, p.title, context.check) };
      case "desktop.input": return { delivery: await b.send(p.threadId, p.text, p.clientMessageId, p.mode, context.check) };
      case "desktop.interrupt": return { result: await b.interrupt(p.threadId, p.turnId, context.check) };
      case "desktop.approval": return { result: await b.approval(p.threadId, p.requestId, p.method, p.decision, context.check) };
      case "desktop.delivery": return { delivery: b.deliveries.get(p.id) };
      case "desktop.creation": return { creation: b.deliveries.creation(p.id) };
      default: if (this.view) return this.view.execute(op, p, context); throw new Error("AppView not enabled on this device");
    }
  }
}
