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
bun run tailscale:up
```

首次启动时，若缺少浏览器或配对页面的脚本，启动器会自动构建两者。后续更新源码后运行 `bun run desktop:build` 可重新构建。使用 `ARGUS_WEB_ASSETS` 时，请自行提供两套页面资源，启动器不会改写自定义目录。

也可以通过 daemon CLI 启动：

```bash
bun run daemon tailscale up
```

首次启动且没有已授权设备时，终端会显示一枚有效期五分钟的配对码。默认配对允许发送指令、停止任务和处理审批。如果只想用手机看进度，请在启动时选择只读模式。

```bash
bun run tailscale:up --role viewer
```

### 第 3 步：在手机或另一台电脑打开连接

1. 在宿主机上打开终端打印的 **本机配对管理** 链接。该链接包含本次进程的管理凭证，请勿转发或截屏分享。页面打开后会清除地址栏中的凭证，刷新后请从终端重新打开。
2. 选择 **浏览器**，用手机相机扫码，或将「复制配对链接」得到的链接发送给自己的另一台电脑。核对中继地址和预填配对码，点击「连接」。使用 Android 原生客户端时，请切换到 **Android 应用**，用 Argus 内置扫码功能读取二维码。
3. 回到管理页核对设备名、指纹和权限。每个码只能完成一次配对。服务运行期间可继续添加设备，无需重启。若想更换待配对设备的权限，请先取消当前码，再按所需权限生成新码。

二维码在本机生成。浏览器链接形如 `https://<host>/?transport=paired&relay=…#code=NNNN-XXXXXX`，配对码放在 URL 片段中，浏览器请求页面时不会把它发送给 HTTP 服务。旧版 `?code=…` 链接也可以使用。Android 继续使用 `argus://pair?code=…&relay=…`。两种二维码都包含一次性配对码，只应提供给预期设备。

### 管理已授权设备

| 操作 | 生效范围 |
| --- | --- |
| 只读 | 可以阅读所有可见会话、设备状态、配额和告警。浏览器可以订阅更新，不会切换宿主机前台会话。 |
| 控制与审批 | 可以查看、发送、中断和审批。只授权给可信设备。 |
| 重新配对 | 同一身份重新配对会替换原权限，从控制改为只读也会移除旧的控制和审批权限。 |
| 撤销授权 | 立即撤销该身份在当前权限文件中的设备授权，并关闭这条配对通道。其他设备和已经开始的任务继续运行。 |

设备列表的「已连接」表示存在有效的设备会话。网络异常后，状态可能要等心跳超时才更新。撤销不会删除共享的 AgentLink 配对密钥，也不会关闭单独启用的 `--direct-web`、其他独立服务或设备上已保存的内容。需要隔离只读设备时，请保持默认配对入口，避免为该设备同时提供直连权限。

真机验证时，可先用浏览器连接一台可控制设备，再从本机页面添加一台只读手机。两端打开同一会话，确认都能看到更新。撤销手机后，在第一台设备刷新会话，确认它仍可继续工作。

---

## 常用选项

| 命令 / 参数 | 说明 |
| --- | --- |
| `bun run tailscale:up` | 一键启动（默认 E2EE 配对模式；无已授权设备时自动开启配对） |
| `bun run tailscale:up --pair` | 启动并额外生成一个新配对码 |
| `bun run tailscale:up --role viewer` | 限制本次启动中新配对的设备只能查看，保留已有设备授权。已有设备时可加 `--pair` 立即出码 |
| `bun run tailscale:up --no-pair` | 本次运行禁止签发配对码，仍可查看和撤销已有授权 |
| `bun run tailscale:up --https-port 8443` | 如果 443 端口已被你本机其他 Tailscale Serve 服务占用，改用 8443（绝不会覆盖现有服务） |
| `bun run tailscale:up --direct-web` | 允许你自己的 Tailscale 账号免配对直接打开 `https://<host>.ts.net/`，并支持下方零 VPS 跨机协作 MCP（强制校验 Tailscale 注入的 `Tailscale-User-Login` 为本机所属账号） |
| `bun run tailscale:up --app-view` | 只读设备额外可观看已选窗口，控制设备还可操作窗口。需要本机已启用 AppView |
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
5. 仅 Tailscale 启动器提供本机配对管理页。它复用现有回环端口，管理请求需要本机同源和独立的随机凭证。Tailscale 域名、登录网关和普通 Desktop Web 令牌均无管理权限。
