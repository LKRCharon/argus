# Argus 本机 Codex 验收提示词

把下面整段交给能访问本机终端的 Codex。若主提示词给了提交 SHA，以它为准。验收分成两段。第一段用真实客户端连接模拟上游，第二段需要已有 API 凭据和明确的单次费用授权。只分享脱敏结论。

```text
请验收 LKRCharon/argus 的 Codex 跨协议热切换，重点检查不重启、不换线程、历史上下文、流式输出和跨供应商工具结果回传。直接执行有条件完成的部分。不要开 PR、推送、替换已安装 App、改个人客户端配置或改变任何现有服务。不要使用真实代码仓库作为模型输入。

一、锁定代码和本机环境

1. 阅读仓库根目录的 AGENTS.md。在独立临时目录获取官方仓库 agent/workbench-launch。若已提供 SHA，核对它属于该分支，在该提交上创建 detached worktree 或使用临时克隆。保留原仓库所有文件、分支及运行中的进程。记录提交 SHA、OS/架构、Bun 和已安装 CLI 版本。依赖使用 Bun 1.3.14 和 agentlink/bun.lock。安装和离线阶段不向子进程继承任何真实密钥、登录态、个人配置或 .env。
2. 在 agentlink 执行 bun install --frozen-lockfile、bun run typecheck、bun test packages/desktop-bridge/test/workbench*.test.ts、bun run preview --check。对已安装的每个 CLI 分别执行 bun run workbench:verify --scoped --cross <codex|claude|agy|dsh>，每次只传实际工具名。Codex 另跑 bun run workbench:verify --scoped --tool-turn。以上只证明本机回环测试。缺失的非必要 CLI 单列 SKIP。若 Codex 或核心离线检查失败，先停止付费阶段，保留脱敏复现结论。

二、一次性确认外部请求

3. 仅检查已明确授权给此次测试的 OPENAI_API_KEY、ANTHROPIC_API_KEY、DEEPSEEK_API_KEY 是否存在，切勿输出值、片段、哈希或长度。模型分别取 ARGUS_OPENAI_MODEL、ARGUS_CLAUDE_MODEL、ARGUS_DEEPSEEK_MODEL 或我明确选定的名称。不读取登录 Cookie、OAuth、钥匙串或个人配置，不复用其他项目凭据。如需补充，告知我如何在本机安全注入环境变量，不让我在聊天里发密钥。
4. 仅允许以下三组协议、基址与最终 POST 路径。禁止自动换供应商、第三方代理、重定向、自动重试及后台探测。
   OpenAI    responses   https://api.openai.com/v1    /v1/responses
   Anthropic anthropic   https://api.anthropic.com    /v1/messages
   DeepSeek  chat        https://api.deepseek.com/v1  /v1/chat/completions
   确认实际可用模型和最新计价，包含输入、输出、推理和工具成本。先列出拟用模型、合成输入、最多 6 次上游生成请求、各请求输入上界和输出上限、最坏预估费用与停止条件。没有已授权美元总额时，汇总缺项和预算一次性询问，等待确认。缺密钥、费率不明、无法限制输出或预计会超预算时不发请求。不要购买额度或放宽预算。缺一家可以列出可运行的子集，获得授权后仅测该子集，不能声称三家全过。

三、隔离并实跑

5. 只在临时副本里编写一次性 TypeScript 验收程序。以 agentlink/scripts/workbench-verify.ts 的同进程 JSON-RPC 流程为基础，使用 packages/desktop-bridge/src/workbench 下真实的 Workbench、roots、LocalApi、instance。使用 0700 临时目录、规范化路径、空 workspace、隔离 HOME 和 CODEX_HOME、临时密钥库。不要打开真实工作台设置或改个人配置。用 bun --no-env-file 运行。测试程序从父进程内存取已批准的密钥。供应商档案可用占位令牌，在 LocalApi 的 invoke(url, init, profile) 最后一步校验目标，再替换为对应真实凭据。真实密钥不得进入磁盘、argv、子进程环境或日志。Codex 只能拿到本机路由的临时令牌。
6. 在 invoke 实际发包前，逐个核对当前预期的 profile、精确 HTTPS URL、请求方法、协议、模型、认证头类型和序号，拒绝多余请求。只放行合成上下文。清除非必需的个人路径和主机信息，不允许真实项目、文件、隐藏指令、个人标识或外部资源。客户端仅能访问回环网关，关闭遥测、插件、MCP、更新和网络工具。不要向模型提供可执行的 shell、文件访问或审批能力。将允许的工具限制为下文纯函数。按各协议强制设置经过确认的输出上限，记录对原始请求做过的任何测试限制。按保守上界逐次预留预算，发送前扣调用次数，超时或断流也计入，限制超时，禁用传输层重试和重定向，无有效计量则停止下一次请求。计费以来自供应商的实际记录为准。禁止运行 UI 里的额外兼容性检查。
7. 创建 review、build 两条独立 Codex scope。review 初始走 OpenAI，build 固定 Anthropic。按名字找 scope 和 profile ID。只通过 scope-switch 切换 review，并断言 plan.paths 为空、build 的路由不变。用 instance 给一个全新的 codex app-server 配置 review，会话采用 ephemeral、read-only、project_doc_max_bytes=0 和不允许执行命令的策略，只注册一个纯动态函数 argus_fixture({n:7})。所有付费步骤保持同一个进程、同一个 thread 和同一个本机网关地址，禁止重开对话救场。
8. 每步严格核验后再继续。最多六次真实 POST。
   ① OpenAI 记住临时随机标记并按要求输出一个短确认。
   ② 切到 Claude，不重复提供标记，要求复述第一轮标记。
   ③ 切到 DeepSeek，要求再次复述，确认流式首字与完成事件。
   ④ 切回 OpenAI，确认之前的上下文仍然存在。
   ⑤ 切到 Claude，只请求一次 argus_fixture，严格校验唯一 tool 名和 n=7。拒绝任何其他工具、宿主命令或权限请求。
   ⑥ 在向 Codex 回传结果之前切到 DeepSeek。只返回本机内存生成的一次性随机结果，检查转换后调用 ID 与结果配对、DeepSeek 能复述该结果、原 thread 正常结束。不得把答案写进要求复述的提示词。
   核对上游实际请求、响应与客户端事件，不能只看 UI。预期的模型别名与实际模型分开记录。统计网关用量和费用是否对应。build 只查路由状态，不额外付费；未实跑第二进程就明确写出。禁止回放失败请求。任何异常先熔断外发再清理。

四、交付

9. 用 finally 停止自己启动的进程，关闭网关并清理临时配置和测试密钥。核验原生客户端文件及原仓库未被此次测试改动。失败时保留最小脱敏结论，不打印原始异常对象、请求头、请求体、响应正文、管理 URL、真实路径、任何标识符或完整日志。
10. 只在本机输出版本、提交 SHA 和两张表，分别列离线与真实结果。真实表逐项包含路由、模型、HTTP 状态、首字延迟、总耗时、用量、预估费用、同 PID / thread 判断、工具往返、错误阶段及 PASS / FAIL / BLOCKED / SKIP。汇总已发送次数、预留与估算费用、未知费用、清理结果。明确哪些是模拟、哪些经过真实上游，标注未覆盖范围。仅输出可安全贴回 GitHub 的英文摘要草稿，不自行上传。
```
