# Tailscale 一键启动（零云服务器模式）

没有公网 VPS、不想配 Nginx / TLS 证书 / SSH 反向隧道？只要你的设备安装了 [Tailscale](https://tailscale.com/download) 并登录同一账号，一条命令即可在 **Mac、Windows、浏览器、Android** 之间安全跑通 Argus 全部能力。

## 原理

```mermaid
flowchart LR
  subgraph remote["你的手机 / 另一台电脑（同一 Tailnet）"]
    browser["浏览器 / Android App"]
  end
  subgraph host["你的 Mac / Windows（零公网暴露）"]
    serve["tailscale serve (自动受信任 HTTPS/WSS)"]
    argus["Argus 单进程 127.0.0.1:18943<br/>Web UI + 内嵌 E2EE Relay /ws + DeviceRuntimeHub"]
    serve --> argus
  end
  browser -->|"WireGuard + TLS (https://*.ts.net)"| serve
```

- **零公网服务器**：AgentLink 中继（`/ws`）、Desktop Web、多端并发 `DeviceRuntimeHub` 全部合一运行在本机 `127.0.0.1:18943`。
- **免费可信 HTTPS / WSS**：由 `tailscale serve` 自动签发 Let's Encrypt 证书（`https://<machine>.<tailnet>.ts.net`），浏览器 WebCrypto 与 Android 9+ 均可直接信任，**不对公网开放**（仅限你自己的 Tailnet）。
- **默认端到端加密（E2EE）**：即使已经在 Tailscale WireGuard 内，默认模式仍要求通过一次性配对码建立 X25519 + AES-256-GCM 配对通道，配对确认后自动写入权限并即时上线，无需手动编辑 `desktop-capabilities.json`。

---

## 3 步一把跑通

### 第 1 步：确认 Tailscale 已启用 MagicDNS 与 HTTPS

在 [Tailscale Admin Console → DNS](https://login.tailscale.com/admin/dns) 开启：
- **MagicDNS**
- **HTTPS Certificates**

（只需开一次，永久生效。）

### 第 2 步：在被控电脑（Mac 或 Windows）运行一条命令

```bash
cd agentlink
bun install --frozen-lockfile
bun run desktop:build
bun run tailscale:up
```

也可以通过 daemon CLI 启动：

```bash
bun run daemon tailscale up
```

首次运行（当前无已授权设备时）会自动生成一次性配对码并打印：
- **Web（E2EE 配对模式）**：`https://<你的机器>.<tailnet>.ts.net/?transport=paired&relay=wss://...&code=NNNN-XXXXXX`
- **Android 配对链接**：`argus://pair?code=NNNN-XXXXXX&relay=wss://<你的机器>.<tailnet>.ts.net/ws`

### 第 3 步：在手机或另一台电脑打开连接

- **浏览器（Windows / Mac / iPad / 手机浏览器）**：直接打开终端打印的 Web 链接，中继地址和配对码会自动填好，点 **连接** 即可（之后再次打开自动选中已配对设备，一键重连）。
- **Android App**：输入终端显示的 `wss://<你的机器>.<tailnet>.ts.net/ws` 与配对码（或打开 `argus://pair?...` 链接）。
- **后续新增其他设备**：随时加 `--pair` 再配一台：

```bash
bun run tailscale:up --pair
```

---

## 常用选项

| 命令 / 参数 | 说明 |
| --- | --- |
| `bun run tailscale:up` | 一键启动（默认 E2EE 配对模式；无已授权设备时自动开启配对） |
| `bun run tailscale:up --pair` | 启动并额外生成一个新配对码 |
| `bun run tailscale:up --https-port 8443` | 如果 443 端口已被你本机其他 Tailscale Serve 服务占用，改用 8443（绝不会覆盖现有服务） |
| `bun run tailscale:up --direct-web` | 允许你自己的 Tailscale 账号免配对直接打开 `https://<host>.ts.net/`，并支持下方零 VPS 跨机协作 MCP（强制校验 Tailscale 注入的 `Tailscale-User-Login` 为本机所属账号） |
| `bun run tailscale:up --app-view` | 为新配对设备同时开启原窗口视图能力（`view.read` / `view.control`） |
| `bun run tailscale:status` | 查看 Tailscale 状态、Serve 端口映射与已授权设备 |
| `bun run tailscale:down` | 仅关闭 Argus 占用的 `tailscale serve` HTTPS 端口，不影响其他服务 |

---

## 零云服务器跨机协作（Mac ↔ Windows MCP）

在 Mac 和 Windows 上分别运行：

```bash
bun run tailscale:up --direct-web
```

终端会自动探测同一 Tailnet 下在线的桌面节点，并打印可直接使用的 `ARGUS_COLLAB_DEVICES` 环境变量（例如）：

```bash
export ARGUS_COLLAB_DEVICES='[
  {"id":"mac","name":"my-mac","upstream":"http://127.0.0.1:18943"},
  {"id":"win","name":"my-win","upstream":"https://my-win.tail1234.ts.net"}
]'
```

将其配置到 Codex / Claude Code 的 MCP Server（命令：`bun run agentlink/packages/desktop-bridge/dist/collaboration-mcp.js`）即可在两台设备间直接使用：
- `argus_devices` / `argus_projects` / `argus_start_task`
- `argus_agents` / `argus_delegate_agent`
- `argus_handoff_sync` / `argus_handoff_pull`（SHA-256 校验脏工作区跨机交接）
- `argus_alerts` / `argus_fleet_status`

无需任何云主机、SSH 隧道或网关配置文件。

---

## 安全边界

1. Argus 本地进程始终只监听 `127.0.0.1`，绝不绑定 `0.0.0.0`，也绝不调用 `tailscale funnel`（不会暴露到公网）。
2. 默认模式下，Tailscale 域名入口仅提供静态配对页面与 `/ws` 密文中继；所有 `/api/*` 直接接口在 Tailscale 域名上返回 `403`。
3. 显式开启 `--direct-web` 时，每次请求都强制校验 `Tailscale-User-Login` 与本机 Tailscale 账号一致（由 `tailscaled` 剥离客户端伪造头后注入），写操作额外要求 `https://` 严格同源与随机 `X-Argus-Token`。
4. 若目标 HTTPS 端口已被其他 `tailscale serve` 服务占用，启动器会直接拒绝并提示换用 `--https-port 8443`，绝不静默覆盖。
