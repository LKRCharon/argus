# Argus Workbench

The workstation runs separately from the phone, gateway and read-only ChatGPT MCP.
Run `bun install --frozen-lockfile` in `agentlink/`, then choose `bun run workbench:demo`
for a disposable home with synthetic devices or `bun run workbench` for real settings.
Open the full URL from your terminal on the same computer. Keep the URL private, close
the tab and stop the process with Ctrl+C when finished. The UI is in Chinese.
The demo never contacts providers or starts coding agents.

On macOS, install the Bun dependencies **before** building Argus. The app
then bundles the UI and server, with Bun required at runtime. Select **API
Workbench** in the menu bar. The private window owns its service and checks.
Closing it stops both. The CLI also supports `argus workbench --demo` and
`argus workbench --check`. A minimal keep-awake build can omit the bundle.

The **CC Switch** button previews compatible API profiles from a read-only
local SQLite connection. Select the profiles you want to copy. In **测速与切换**,
measure catalog response times, select one standby of the same protocol and
review the exact request destinations and file changes. Opt-in lasts only for
this service session. Three consecutive transient failures plus a healthy
standby trigger a single backed-up configuration change. Existing requests
are never forwarded or replayed.

## 配置与恢复

工作台只监听 `127.0.0.1` 的随机端口。终端链接携带本次运行的访问令牌，页面加载后移到当前标签页的会话存储。不要分享链接、转发此端口或将其接入 Tailscale Serve。手机接管在[原有授权通道](tailscale.md)进行。网页版规划和复核见[ChatGPT 接入](../../chatgpt/README.zh-CN.md)。

### macOS 菜单栏

使用 Bun 1.3.14，在仓库根目录运行以下命令。工作台会在签名前打入 App 的 Resources 目录。若构建时没有 Bun 或依赖，保活应用仍能单独构建，工作台入口会提示补齐依赖再构建。

```sh
(cd agentlink && bun install --frozen-lockfile)
ARGUS_SIGN_ID=- ./scripts/build.sh
./build/Argus.app/Contents/MacOS/Argus workbench --check
open ./build/Argus.app
```

菜单栏选择「API 工作台」打开独立窗口。Argus 从已有的 AgentlinkBunPath 配置、`~/.bun/bin/bun` 或常用 Homebrew 路径查找 Bun。窗口关闭、App 退出或宿主管道断开后，服务和自动监测会停止。最小化窗口可继续监测。浏览器版由终端托管，关闭标签页不停止它，请用 Ctrl+C 退出。

### 从 CC Switch 导入

在「供应商」选择「从 CC Switch 导入」。默认读取 `~/.cc-switch/cc-switch.db`，使用其他目录时可在启动终端服务前设置 `ARGUS_CC_SWITCH_DB` 为数据库绝对路径。工作台用只读连接查询 providers 表。若数据库处于 WAL 模式，SQLite 可能需要同目录的共享内存和日志文件。无需粘贴密钥或上传数据库。

预览按工具、模型和主机列出候选项。重复配置、无明确 API 凭据或地址的记录、仅登录的账号、格式不兼容的记录会跳过。确认时重新检查来源，再把勾选项写入本机密钥库。来源或工作台发生变化时需重新预览。导入不切换路由，不覆盖原生文件。范围仅含供应商配置，不迁移 OAuth、路由规则、用量历史、MCP、Skills 或提示词。格式参照 [CC Switch 的 providers 数据结构](https://github.com/farion1231/cc-switch/blob/02362c868a523ab7ddf09df0c0e8df419b28674d/src-tauri/src/database/dao/providers.rs)。

### 测速与自动切换

单项测速和批量测速都会先展示请求目的地。确认后，工作台只向相应供应商发送携带该配置密钥的 GET 请求，禁止跟随重定向。测速结果是取回和读取模型列表的耗时，无法推断实际生成速度。目标模型出现在返回列表中也不能保证真实推理成功。只在你信任的端点启用。手动测速不计入连续故障次数。

| 协议 | 目录请求 | 认证 |
| --- | --- | --- |
| Responses / Chat Completions | 配置的 API 基地址加 `/models` | Bearer |
| Anthropic Messages | `/v1/models`，避免重复 v1 | x-api-key 或配置的 Bearer |
| Gemini | `/v1beta/models` | x-goog-api-key |

在「测速与切换」选择已关联的工具，再指定一个同协议备用配置。逐一核对两端地址、模型、原生文件和潜在费用，确认后立即检查一次，之后每轮结束约 60 秒再检查。自动监测不会跨服务重启保留。

- 主用连续 3 次超时、连接失败、HTTP 429 或 5xx，并且备用在同轮返回了目标模型，才按预览自动备份并写入一次。单次超时为 6.5 秒。鉴权失败、重定向、格式不支持、模型未列出都不计为可切换的故障。
- 备用目录未列出目标模型时保留主用。未遍历分页，列表不全时也不会冒险切换。网络恢复后不会自动切回。原工具可能需要重启，DSH 可能需要重新选中模型。当前请求和已有对话不会被转发。
- 可随时停止监测。工作台配置版本或主用供应商改变后规则会暂停。提交时如果原生内容偏离预览，工作台拒绝覆盖。一次切换后监测结束，可在历史中回滚。需要继续监测时重新启用。
- 只在 `bun run workbench:demo` 的隔离环境提供「模拟故障」，可立即演练三次 503 和完整回滚，不调用供应商。

### 供应商

1. 选择工具，点击「读取配置」导入已写入原生文件的直接 API 凭据。也可用「添加供应商」手动录入或粘贴下面格式的 JSON 数组。工作台不会为导入而读取 OAuth 登录、执行密钥助手、展开外部环境变量或请求供应商。导入不切换配置。
2. 点「切换」检查文件清单、模型和地址。只接受 HTTPS 和回环 HTTP 地址。请勿把密钥放进名称、模型或 URL。确认后，工具原生配置可能包含明文密钥。写入后重新启动工具，并在原工具内检查实际路由。工作台识别的是文件内容，项目、进程环境和启动参数仍能覆盖它。
3. 若要轮换密钥，可导入新配置、切换后再移除旧配置。移除工作台记录不会撤销供应商密钥，也不会清空已有备份。需要撤销时请在供应商端操作。

```json
[
  { "name": "Example", "protocol": "responses", "url": "https://api.example.org/v1", "model": "example", "key": "example-only" }
]
```

| 工具 | 可用协议 | 写入范围 |
| --- | --- | --- |
| Codex | `responses` | `~/.codex/config.toml` 的默认模型和 `model_providers.argus_workbench`，使用 `experimental_bearer_token`。不改 `auth.json` |
| Claude Code | `anthropic` | `~/.claude/settings.json` 的 model 与 env 中的模型、地址和鉴权。`auth` 默认 `apiKey`，可选 `token` |
| Antigravity CLI | `genai`、`chat` | 共享 `~/.gemini/config/config.json` 的 gateway 和 models 整块，包括请求头与模型列表 |
| DeepSeek Harness | `chat`、`responses`、`anthropic` | `~/.dsh/profiles/{web,desktop}/cordis.patch.yml` 和已有 acp、headless 补丁中的 argus 节点，密钥写入 `.credentials.yaml` 的 `refs.ARGUS_DSH_KEY` |

支持 `CODEX_HOME`、`CLAUDE_CONFIG_DIR` 和 `DSH_HOME`。DSH 的 Argus 槽位独立于系统默认模型，首次使用及模型变更后需在原生选择器选中它。禁用 credentials 的 headless 环境需要单独配置密钥来源。遇到覆盖供应商的 DSH 主目录补丁、未知 TOML 结构、链接或无法安全解析的配置，先在原工具中处理。不同版本对这些字段的支持可能不同。

### 共享资源

管理范围是用户级设置。工具仍可能扫描其他公共目录。Argus 只维护资源库登记的同名内容，发现文件冲突会停止。取消勾选后同步可撤下对应副本。删除资源会同时撤下已部署的副本。不要在提示词、技能、地址或命令参数中填写密钥。

| 类型 | 内容与目标 |
| --- | --- |
| MCP | `{"command":"example","args":["serve"]}` 或 `{"url":"https://example.org/mcp"}`。分别使用 Codex config.toml、Claude ~/.claude.json、agy mcp_config.json、DSH profile 的 insert |
| Skill | 各自配置目录的 `skills/<name>/SKILL.md`。仅管理单文件，需要同名 name 和 description 前置字段 |
| 提示词 | Claude 使用 CLAUDE.md，其余工具使用 AGENTS.md。只维护具名标记段落 |

启用前请检查来源。工作台只写设置，原生客户端可能在下次启动时自动执行 MCP 程序或加载指令。不要从不受信任的项目启动管理工具。

### 备份与回滚

切换、资源更新前记录原文件内容。历史按栈保留最近 15 次操作。按逆序恢复，外部改动会阻止覆盖。写入使用单文件临时替换，跨文件通过预写记录恢复，文件权限在 Unix 上收紧为 0600。避免其他客户端同时改写。回滚恢复内容，不恢复旧权限和空目录。工具可能重排 YAML 或更新被替换节点的注释。

本机 `~/.agentlink/workbench/` 的 `vault.v1` 用 AES-256-GCM 加密，密钥文件 `key` 在同一目录。保护整个用户目录及系统备份。能读取这两个文件的同一用户进程能解密数据。Windows 依赖用户目录的 ACL。此机制不等于系统钥匙串。原生客户端文件及 SQLite 任务状态不在这个加密范围内。

进程异常退出时，先停止所有工作台进程，核对 `write.lock` 中的 PID 确实已退出，再备份该目录和受影响配置。只移走残留的 `write.lock`，保留原密钥与 vault。重启工作台将尝试按写前记录恢复。若检测到外部修改，保留副本并逐个核对。不要删除密钥或强行覆盖第三方改动。

### 执行设备

复用[跨设备协作](collaboration.md)的 `ARGUS_COLLAB_DEVICES`，或读取 `ARGUS_GATEWAY_HOME/config.json` 的 devices。未设置时默认查找 `~/argus-desktop-gateway/config.json`。仅配置可信的回环或 Tailscale HTTPS 执行端。示例端口须换成实际 desktop bridge 的端口。

```sh
ARGUS_COLLAB_DEVICES='[{"id":"mac","name":"Mac","upstream":"http://127.0.0.1:8740"}]' bun run workbench
```

- 设备页每 30 秒更新。Codex 使用两个窗口中较低的剩余额度。设备遥测超过 90 秒、额度快照超过 30 分钟、已过重置时间、无可用额度、有待批或停滞任务，都会阻止自动派发。
- API 服务没有统一余额接口。可以由自己的计费工具更新本机 `~/.agentlink/workbench/budgets.json`，键为设备 ID，内容为 `{"mac":{"remainingPercent":72,"capturedAt":"2026-12-27T10:00:00Z"}}`。示例时间需换成实际 UTC 采样时间。这是用户报告的设备预算，优先于该设备的 Codex 快照。无可用快照时，只有明确勾选后才允许未知额度参与。
- 派发需要精确且唯一的项目名称，先按剩余比例，再按活跃会话数排序。请核对预览中的设备、项目 ID 和将发送的内容。确认后再次验证，失败或结果未知时不会自动改派。可在当前标签页查询最近一次 Codex 请求状态。
- 迁移会在确认时采集指定相对路径的未提交变更。不要选择凭据、私密文件或未获授权的内容。目标须为 Git 项目，文件暂存到独立 worktree。不会移动对话、进程或未选中的文件，也不会停止源任务。基线或清单不匹配时需手动检查。只有填写接手指令且校验一致时才会启动 Claude Code。派发和接手可能消耗真实额度。

### Verification

`bun test packages/desktop-bridge/test/workbench*.test.ts` covers isolated file formats, interrupted writes, external edits, scoped distribution, planning, device selection, simulated handoff and the authenticated HTTP server. These checks do not exercise paid provider endpoints, a live phone or four installed vendor binaries. Verify the active provider in your CLI before relying on it.

Format references include [Codex](https://developers.openai.com/codex/config-advanced/), [Claude Code](https://code.claude.com/docs/en/settings), [Antigravity](https://antigravity.google/docs/mcp/?tab=cli) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md).
