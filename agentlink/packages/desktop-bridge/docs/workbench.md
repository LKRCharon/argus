# Argus Workbench

The workbench and its optional local inference gateway run separately from
the phone, remote desktop gateway and read-only ChatGPT MCP.
Run `bun install --frozen-lockfile` in `agentlink/`, then choose `bun run workbench:demo`
for a disposable home with synthetic devices or `bun run workbench` for real settings.
Open the full URL from your terminal on the same computer. Keep the URL private, close
the tab and stop the process with Ctrl+C when finished. The UI is in Chinese.
The demo never contacts providers or starts coding agents.

**Concurrent terminals** — In 项目与会话, create a named session for each
independent terminal, or a project route for an absolute local directory.
From your project run `bun --no-env-file /path/to/argus/agentlink/scripts/workbench-run.ts codex --session review`.
Omit `--session review` to use the nearest configured ancestor. Pass client options
after `--`. No match stops the launch. Workbench must stay open. See below for
profile isolation and client-specific limitations.

On macOS, install the Bun dependencies **before** building Argus. The app
then bundles the UI and server, with Bun required at runtime. Select **API
Workbench** in the menu bar. Closing the window keeps the service available
while a client is attached. Quit Argus to stop it. The CLI also supports `argus workbench --demo` and
`argus workbench --check`. A minimal keep-awake build can omit the bundle.

The **CC Switch** button previews compatible API profiles from a read-only
local SQLite connection. Select the profiles you want to copy. In **测速与切换**,
measure catalog response times, select a standby and
review the exact request destinations and file changes. Opt-in lasts only for
this service session. Three consecutive transient failures plus a healthy
standby trigger a single backed-up configuration change. Existing requests
are never forwarded or replayed.

Under **API 网关**, select a tool and attach a trusted provider. Reload its
settings once, then use **热切换** to direct the next request to another
profile. Open streams keep
their original destination. A client may send conversation history to the
next provider. Use a fresh conversation if its server-side IDs or reasoning
state are incompatible. **恢复直连** puts the current upstream key back in the
native client configuration and requires another reload. When the upstream
cannot be used directly, **解除接入** restores the pre-attachment files after
checking for local edits.

The gateway converts visible text, function definitions, calls and results
between Responses, Anthropic Messages, Chat Completions and Gemini. JSON and
incremental SSE are supported. Tool calls are only released after validation.
Translated requests use a single candidate and at most 8,192 output tokens.
Provider-hosted tools, namespaces, private reasoning and cache hints are
omitted. Unsupported operations such as remote compaction, image input,
server-side history references and structured output are rejected before
dispatch. Use the matching native protocol for provider-specific features.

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

菜单栏选择「API 工作台」打开独立窗口。Argus 从已有的 AgentlinkBunPath 配置、`~/.bun/bin/bun` 或常用 Homebrew 路径查找 Bun。已有工具接入网关时，关闭窗口会隐藏工作台并保留服务与监测，下次启动 App 时尝试恢复本机网关。未接入且没有在途请求时，关闭窗口会停止服务。退出 App 或宿主管道断开会停止服务。浏览器版由终端托管，关闭标签页不停止它，请用 Ctrl+C 退出。

### API 网关与热切换

1. 在「供应商」添加或导入 API 配置。在「API 网关」选择工具和第一份配置，点击「接入」，核对上游、模型及原生文件后确认。只用 Claude 或 DeepSeek 时，也可以直接把它选作 Codex 的第一个上游。
2. 首次让客户端重新加载配置，必要时重启一次。DSH 选择 `argus` 下的模型。发一个小请求，确认网关计数增加。如果计数未动，检查项目配置、启动参数、环境变量及所用的 DSH profile。
3. 点击第二份配置的「热切换」。客户端入口、专用令牌和本地模型名保持原样。下一次请求使用新上游的地址、密钥和模型。工作台右侧显示实际目标。回滚这一操作也只改变路由。
4. 使用期间保持 Argus 或工作台终端运行。原生支持当前上游时，「恢复直连」把真实密钥写回工具。无法直连时，「解除接入」会检查外部改动并恢复接入前的文件。两种操作都需要重新加载工具。旧版接入没有独立的原文件备份时，先切到支持直连的上游再解除。

| 工具 | 首次接入写入的本机路径 | 客户端原生协议与接口 |
| --- | --- | --- |
| Codex | `/codex/v1` | Responses，包括 compact 和 input_tokens，禁用 WebSocket |
| Claude Code | `/claude` | Anthropic Messages、count_tokens |
| agy | `/agy` | Gemini generateContent、streamGenerateContent、countTokens 或 Chat Completions |
| dsh | `/dsh/v1` 或 Messages 使用的 `/dsh` | Chat Completions、Responses 或 Messages |

网关使用独立的 `127.0.0.1` 端口，接入后持久化。端口被占用时不会自动改写工具地址，请先检查已有工作台实例。只运行一个工作台。每个工具有独立的本机令牌，它能消耗对应供应商的额度，请保护工具配置。控制台令牌与工具令牌互不通用。不要公开监听端口。仅接受指定 HTTP 路径和未压缩的 JSON 请求体，最大 32 MiB。流式返回使用 SSE，上游连续 180 秒无数据将中止。不会跟随重定向。

每次请求开始时固定上游。切换不会打断旧流，也不会把旧请求重放到新供应商。后续请求可能包含历史对话、代码或工具结果，切换前请确认接收方。所有走同一工具入口的生成请求都映射到当前选中的模型，包括工具的辅助调用。OAuth 登录、任意文件接口和双向 WebSocket 不在支持范围内。

### Codex 使用 Claude 和 DeepSeek

在「添加供应商」分别建立以下配置，模型 ID 以你的账户实际可用列表为准。每份配置使用对应供应商的 API 密钥。

| 上游 | 在工作台选择的协议 | 接口地址示例 |
| --- | --- | --- |
| Claude | Messages（`anthropic`） | `https://api.anthropic.com` |
| DeepSeek | Chat Completions（`chat`） | `https://api.deepseek.com/v1` |
| OpenAI | Responses（`responses`） | `https://api.openai.com/v1` |

在「API 网关」选 Codex，接入第一份配置。Codex 始终使用本机 `/codex/v1/responses`。在不同上游之间点「热切换」，可以在同一进程继续提问。首次接入的上游协议与工具不匹配时，Codex 本地模型别名为 `gpt-5.4`，Claude Code 为 `claude-sonnet-4-6`。别名用于客户端选择接口行为，实际调用和用量按右侧的上游配置归属。

| 转换范围 | 行为 |
| --- | --- |
| 普通对话 | 从每轮请求重建系统指令和可见文本，支持 JSON 与 SSE。每次转换最多输出 8192 Token，转换响应上限 32 MiB。 |
| 函数工具 | 保留工具名、参数、调用 ID 和返回值。按序组装分段参数，等上游完整结束后才交给客户端。Argus 不执行这些工具，也不替用户审批。 |
| 专有功能 | 不传递私有推理块、缓存标记、供应商托管工具、命名空间工具及专用采样参数。DeepSeek 官方 Chat 上游在转换时关闭思考模式，避免依赖上游的私有思考记录。 |
| 明确拒绝 | 图片等非文本输入、结构化输出、引用服务端会话、远程压缩和跨协议计数请求不会转发。上游返回截断的工具参数或流式错误时停止，不生成虚假的成功事件。 |

新上游不一定支持原模型的上下文长度、工具定义或签名要求。遇到不兼容时，先切回匹配协议的配置，或用新对话重试。相同协议走原生转发路径。

### 用量与预算 / Usage and budgets

Use **费率与上限** to set USD per million input and output tokens per provider profile. In **用量与预算**, review this UTC month's usage by project, named session, client, profile or model. Set a global budget and optionally a tighter one per project or session. Reservations are admission controls. A completed call can cost more than its reservation. Use upstream spend controls when an absolute ceiling is required.

「费率与上限」按配置汇总本机四个工具和兼容性检查的流量。每个 UTC 自然月可限制生成请求次数，失败和中断也计次。模型目录和计数接口不计次。输入输出单价按每百万 Token 美元填写，只影响之后的请求。使用量或费率缺失时显示未估价。缓存、推理和阶梯价格可能造成差异。直连流量与其他设备不在本机账本中。

「用量与预算」支持全局、项目、命名会话三种范围。同一项目目录下各工具共享预算，相同名字的独立会话按路由标识分开。兼容性检查使用全局预算。转发前同时检查日限额、月限额和配置的请求上限。本机拒绝返回 HTTP 429，不转发，不触发故障切换。

- 单次预留应按常见任务成本设置。多项预算适用时选最大的预留值。余额不足或启用预算后未配置费率，停止转发。
- 用量返回后用估价替换预留，实际费用可能超出预留。缺失用量时保留预留到周期结束。跨日请求计入启动日，日期以 UTC 为准。未启用预算时的未知费用无法追补。
- 两个限额都清空即可解除对应预算。历史不会清零。回滚路由不会回滚独立预算或改写费用。
- `~/.agentlink/workbench/gateway-usage.sqlite` 存放日期、工具、配置 ID、会话 ID 或项目路径摘要及汇总计数。账本不记录原始路径、正文、工具参数和密钥。旧版月度记录保留为「升级前」分组，计入月限额，不能分摊到每天。撤销路由或移除配置后，无法解析的名称会显示为标识符。

### 复验热切换

在 `agentlink` 目录运行 `bun test packages/desktop-bridge/test/workbench-gateway.test.ts`。该套件只启动本机测试服务器，覆盖同一 TCP 连接换上游、跨切换的 SSE、回滚、并发限额与失败处理。

以下命令分别检查 12 个跨协议方向、实际 CLI 的连续五轮对话，以及 Codex 在工具调用进行中切换上游。后两条需要本机已安装对应 CLI。测试使用临时工作区和本机模拟上游。

```sh
bun test packages/desktop-bridge/test/workbench-translation.test.ts
bun run workbench:verify --cross codex claude agy dsh
bun run workbench:verify --tool-turn
bun run workbench:verify --scoped --tool-turn
```

最后一项让模拟 Messages 上游分段返回一个专用测试函数的参数。Codex 请求调用时，脚本把路由切到 Chat Completions，再发回固定测试结果。新上游核对调用 ID、参数和结果后才返回回复。该测试不会执行 shell 命令或批准任何权限请求。

如要验证实际安装的客户端，在 PATH 准备好所需的 CLI 后，运行 `bun run workbench:verify codex claude agy dsh`，也可只传其中一个。此命令不安装软件。它依次启动所选 CLI，用临时用户目录、空工作区、测试令牌和两个模拟上游，在同一进程的同一对话中检查两次回复。Codex 用 app-server，Claude Code 和 agy 用流式 JSON，DSH 用 ACP。每个 CLI 限时 45 秒。此项检查依赖本机 CLI 版本和运行环境，不验证真实供应商服务、账单或登录态。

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

在「测速与切换」选择已关联的工具，再指定一个备用配置。网关允许跨协议备用，直连要求同协议。逐一核对两端地址、模型、原生文件和潜在费用，确认后立即检查一次，之后每轮结束约 60 秒再检查。自动监测不会跨服务重启保留。

- 主用连续 3 次超时、连接失败、HTTP 429 或 5xx，并且备用在同轮返回了目标模型，才按预览自动备份并写入一次。单次超时为 6.5 秒。鉴权失败、重定向、格式不支持、模型未列出都不计为可切换的故障。
- 已接入网关时，连续 3 次生成请求出现上游 429、5xx 或连接故障也会触发备用检查。备用健康时只调整以后请求的路由，不重试原请求。直连模式会改写原生文件，可能需要重启或在 DSH 重新选择模型。
- 备用目录未列出目标模型时保留主用。未遍历分页，列表不全时也不会切换。网络恢复后不会自动切回。
- 可随时停止监测。工作台配置版本或主用供应商改变后规则会暂停。提交时如果原生内容偏离预览，工作台拒绝覆盖。一次切换后监测结束，可在历史中回滚。需要继续监测时重新启用。
- 只在 `bun run workbench:demo` 的隔离环境提供「模拟故障」，可立即演练三次 503 和完整回滚，不调用供应商。

### 兼容性检查 / Compatibility checks

In **测速与切换**, use **检查兼容性** for one saved provider. Review its destinations and confirm. This is separate from catalog timing, automatic standby probes and routing. Each run can incur charges for up to five generation calls, each requesting up to 128 output tokens. It tests the provider's selected API directly. Demo responses are synthetic. A passing sample does not establish a maximum context length or guarantee client-specific features.

普通测速只读模型目录。兼容性检查由用户逐次确认，向选定端点发送合成请求，最多 1 次目录读取和 5 次生成。可能产生费用，计入本机限制。四种协议均使用网关的请求编码与响应解析。检查内容如下。

- 短文本必须准确返回随机短码。流式检查还要求 SSE 文本和完整结束事件，首字耗时按第一段可见内容计算。
- 多轮回忆在约 4 KB 的模拟上下文开头放入短码，最后一轮要求复述。这里测的是该样本的回忆能力。
- 工具调用要求返回唯一的 `argus_echo` 和匹配的 JSON 参数。回传使用新的随机结果，验证模型能准确读出。不会执行命令、访问 MCP、读取文件或发送已有对话。
- 若服务没有模型目录，仍可验证生成。上游限流、生成鉴权失败、超时或触发本机限制会跳过余下检查。每次生成最多等待 15 秒，不跟随重定向，不重试。界面只保留本次运行的状态码、结论和时间，累计用量保存在本机。

### 项目与会话

在「项目与会话」中分别建立 `review` 和 `write`，选不同供应商。两个终端分别运行下方命令。

```sh
bun --no-env-file /path/to/argus/agentlink/scripts/workbench-run.ts codex --session review
bun --no-env-file /path/to/argus/agentlink/scripts/workbench-run.ts codex --session write
```

填写已有目录创建项目路由后，从该目录或其子目录运行同一命令，省略 `--session 名称`。按启动时实际目录匹配，嵌套项目优先。显式会话优先于目录，匹配失败会退出。客户端参数放在 `--` 之后，不要用参数改写工作目录或连接配置。也可把工具替换为 `claude`、`agy` 或 `dsh`。DSH 建议使用 `-- --profile headless` 或 ACP，图形界面需要选择 Argus 模型。

同一路由共享独立的客户端配置目录 `~/.agentlink/workbench/instances/<id>`、本机令牌和切换操作。启动器不会复制全局历史、登录信息或共享资源。agy 子进程的 HOME 也会变化。仅在可信项目中使用，客户端仍可读取项目设置并执行本地程序。此功能隔离路由，不提供系统沙箱。直接启动的工具不受影响。自动备用规则仅针对默认路由。撤销会让令牌失效，回滚可重新启用。关闭客户端后可自行清理不用的独立目录。

可选验证命令 `bun run workbench:verify --scoped --cross` 会在临时目录用已安装的四个真实 CLI 连接回环模拟服务，不需要付费密钥。

### 供应商

1. 选择工具，点击「读取配置」导入已写入原生文件的直接 API 凭据。也可用「添加供应商」手动录入或粘贴下面格式的 JSON 数组。工作台不会为导入而读取 OAuth 登录、执行密钥助手、展开外部环境变量或请求供应商。导入不切换配置。
2. 在直连模式点「切换」检查文件清单、模型和地址。只接受 HTTPS 和回环 HTTP 地址。请勿把密钥放进名称、模型或 URL。确认后，工具原生配置可能包含明文密钥。写入后重新启动工具，并在原工具内检查实际路由。工作台识别的是文件内容，项目、进程环境和启动参数仍能覆盖它。
3. 若要轮换密钥，可导入新配置、切换后再移除旧配置。移除工作台记录不会撤销供应商密钥，也不会清空已有备份。需要撤销时请在供应商端操作。

```json
[
  { "name": "Example", "protocol": "responses", "url": "https://api.example.org/v1", "model": "example", "key": "example-only" }
]
```

| 工具 | 直连可用协议 | 写入范围 |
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
