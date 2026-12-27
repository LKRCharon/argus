/**
 * Bun.serve 接线层：WebSocket 升级 / 消息大小闸门 / 定期清理。
 * 日志只留 op 级别信息，绝不记录消息体（密文也不落盘）。
 */

import { RelayCore, type Client } from "./relay";

export function createRelayServer(port = 8787, hostname?: string) {
  const core = new RelayCore();
  let nextId = 1;

  const server = Bun.serve<Client>({
    ...(hostname ? { hostname } : {}),
    port,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/health") {
        return Response.json({ ok: true, uptime: Math.round(process.uptime()), relay: core.stats() });
      }
      if (url.pathname === "/ws") {
        const client: Client = {
          id: nextId++,
          ip: srv.requestIP(req)?.address ?? "unknown",
          send: () => {},
          close: () => {},
        };
        return srv.upgrade(req, { data: client }) ? undefined : new Response("upgrade failed", { status: 400 });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      // Device channels are intentionally quiet for long stretches. Bun's
      // WebSocket idle timer counts application data, not control-frame pongs,
      // so the default/120-second setting tore down healthy phone↔Host links
      // every two minutes.  TCP/Nginx still detect actual closes; reconnects
      // remain explicit at the clients.
      idleTimeout: 0,
      sendPings: true,
      open(ws) {
        const client = ws.data;
        console.info(`[agentlink-relay] ws open id=${client.id}`);
        client.close = (code = 1000, reason = "") => ws.close(code, reason);
        client.bufferedAmount = () => ws.getBufferedAmount();
        client.send = (data) => {
          try {
            ws.send(data);
          } catch {
            // 连接已关闭，忽略
          }
        };
      },
      message(ws, message) {
        const text = typeof message === "string" ? message : new TextDecoder().decode(message);
        if (text.length > 300_000) {
          ws.send(JSON.stringify({ op: "error", code: "too-large", message: "消息过大" }));
          return;
        }
        core.handleMessage(ws.data, text);
      },
      close(ws, code, reason) {
        // Connection metadata only: never write relay payloads, encrypted or
        // otherwise, into the server journal.
        const detail = JSON.stringify(String(reason ?? "")).slice(0, 160);
        console.info(`[agentlink-relay] ws close id=${ws.data.id} code=${code} reason=${detail}`);
        ws.data.close = undefined;
        core.handleClose(ws.data);
      },
    },
  });

  const timer = setInterval(() => core.sweep(), 60_000);
  timer.unref();

  return server;
}
