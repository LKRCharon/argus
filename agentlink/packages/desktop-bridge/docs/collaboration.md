# 设备间协作

协作 MCP 在受信任网关上运行，通过配置中的回环地址访问 Mac 和 Windows Desktop Bridge。Codex 使用 SSH 的 stdio 通道启动 MCP；不新增公网监听端口，也不读取或保存 OJ 密码。网关和两条反向 SSH 隧道仍处于可信路径中。

设备端运行 Desktop Bridge。目标任务可在该设备已登记的项目目录中创建新会话，也可通过 `argus_handoff_sync` / `argus_handoff_pull` 在设备间安全同步未提交的脏工作区（SHA-256 内容寻址校验，目标端默认落盘为隔离 git worktree 或隔离目录，不覆盖目标设备现有本地修改），并支持通过 `argus_delegate_agent` 直接委派 Claude Code 等本地 Coding Agent。

## 安装与连接

构建并安装 0.4.0 网关后，确认每台发起设备都能以自己的 SSH 配置非交互登录网关，并且主机公钥已验证。专用的设备反向隧道账号通常禁止远程命令，不能直接用于启动 MCP；不要放宽该账号的限制。

在发起设备使用其 Codex CLI 注册 MCP。下面示例的 `myten` 和路径需与实际 SSH 别名及网关安装位置一致：

```bash
codex mcp add argus_peers -- ssh -T -o BatchMode=yes -o ConnectTimeout=15 myten /home/ubuntu/.bun/bin/bun run /home/ubuntu/argus-desktop-gateway/current/packages/desktop-bridge/bin/collaboration-mcp.js
```

Mac 和 Windows 各自配置一次。`codex mcp list` 可检查配置；已运行的客户端何时载入新工具取决于其会话生命周期。不要复制另一台设备的私钥或凭据。

## 工具

- `argus_devices`：查询已配置设备及其 App 连接状态。
- `argus_projects`、`argus_threads`、`argus_read_thread`：读取目标设备的项目、会话和有界历史。
- `argus_start_task`：使用目标设备 ID、项目 ID、任务内容和唯一 `requestId` 新建并投递任务。
- `argus_task_status`：按同一 `requestId` 查询状态、目标会话和最近的助手结果。
- `argus_interrupt_task`：使用已观察到的回合 ID 请求停止运行中的委派任务。
- `argus_agents` / `argus_delegate_agent`：查询目标设备上的多 Agent 运行时（Codex、Claude Code、Qoder、Cursor、Antigravity）及其会话，并支持按唯一 `requestId` 委派 Claude Code 无头任务。
- `argus_handoff_sync` / `argus_handoff_status` / `argus_handoff_pull` / `argus_handoff_cleanup`：将源设备项目的未提交修改做 SHA-256 内容寻址打包并在目标设备暂存为隔离 git worktree（或隔离目录），执行完成后校验并回拉差异（默认 dryRun 预览，显式 `apply=true` 才安全写回）。
- `argus_alerts`：聚合查询所有已配置设备上的待处理审批、超时卡死任务与系统告警。
- `argus_fleet_status`：聚合查看所有设备的在线状态、Codex IPC 兼容性、多 Agent 活跃数、Codex 额度快照与 macOS 防休眠 7 日摘要。

任务编号先写入网关私有 SQLite 日志，绑定设备、项目和任务正文的 SHA-256；日志不保存正文。相同编号与相同内容只查询已有状态，不会再次投递；相同编号对应不同内容会被拒绝。网络中断时状态可能为 `unknown`，应先查询原编号，不要用新编号自动重试。目标设备仍保留其原有的 Full Access 发送默认值。

MCP 返回的设备连接状态不等于模型回合已经开始。只有任务状态报告 `started` 或后续状态，才能确认目标桥接已接受投递；中断请求也应再次查询状态确认结果。

查询任务时优先使用目标桌面 App 的实时回合快照。历史接口可能在回合运行时暂时显示中断；如果实时流不可用且历史显示中断，协作工具返回 `unknown`，应稍后使用同一任务编号查询，不要重复发送。
