# 让 ChatGPT 审查，让 Codex 在本机执行

你可以让网页版 ChatGPT 读项目、提方案、查 Git diff 和测试回执。Codex 在本机改文件、跑测试。Argus 通过只读 MCP 把两边连起来。你可以随时撤销项目授权。

[English](README.md) · [完整协作流程](SKILL.md) · [C2C 原项目](https://github.com/XiaoDuoYa/codex-with-chatgpt/tree/535a07dbb7aee887924c53767d985c09d405319d)

![上方是实际分工，下方是两轮本地演示的结果](../../../docs/assets/argus-review.svg)

## 先在本机跑两轮

准备好 Git 和 [Bun](https://bun.sh) 1.3.14。在仓库根目录运行以下命令。

```sh
cd agentlink
bun install --frozen-lockfile
bun run chatgpt demo
```

安装依赖需要联网。演示本身只访问本机回环地址，无需登录 ChatGPT、准备 API Key 或配置域名。它会建立两个临时项目，通过 OAuth 和 PKCE 走完授权，逐一调用 10 个只读工具。

| 轮次 | 报告 | 复核 |
| --- | --- | --- |
| 第一轮 | 一组 1 次命中 1 次，另一组 9 次命中 0 次，按组取平均得到 50% | 目标是全部尝试的命中率，分母错了 |
| 第二轮 | 10 次尝试命中 1 次，得到 10% | 重新读取数据、报告、当轮随机编号和测试回执，核对通过 |
| 结束 | 撤销授权并关闭两个项目 | 同一凭证再次读取时被拒绝 |

演示用固定程序模拟执行和复核。它验证真实的 MCP 通信、文件读取、跨项目隔离和撤权。要让网页模型实际提出方案，还需要完成下面的连接。

## 安装一次

在 `agentlink/` 里运行 `bun run chatgpt install`，再打开新的 Codex 会话，选中要处理的项目，输入下面这段话。

> $argus-chatgpt 请让 ChatGPT 先读当前工作区，找到覆盖率统计里分母可能算错的地方，给出最小修复方案。Codex 在本机实现并运行测试。修改后让 ChatGPT 重新读 diff 和当轮测试回执，给出 DONE、下一轮 PLAN 或具体阻塞原因。

默认位置为 `~/.agents/skills/argus-chatgpt`。旧版环境或独立 Codex 目录可用 `bun run chatgpt install --codex-home`，优先使用 `CODEX_HOME`，未设置时使用 `~/.codex`。安装器保留已有独立 C2C 和 Codex 沙箱配置。更新会先备份受管的旧版，遇到不属于 Argus 的同名目录则停止。

| 使用场景 | 命令前缀 |
| --- | --- |
| 在源码目录 `agentlink/` 中 | `bun run chatgpt` 或 `bun run c2c` |
| 用这版源码编译的 Mac 应用，已安装上述 Skill | `argus chatgpt` 或 `argus c2c` |
| 已安装的独立入口 | `bun --no-env-file --no-install "<Skill 目录>/scripts/chatgpt.js"` |

无需全局安装 `c2c`、Node 或 pnpm。运行时保留 Bun。所有项目命令都有 `-w`，建议填写绝对路径，避免意外选中 Argus 自己。

## 连接网页版 ChatGPT

首先核对你的账号和工作区是否允许添加自定义 MCP，参考 [OpenAI 接入说明](https://developers.openai.com/apps-sdk/deploy/connect-chatgpt/)。可用时让 Codex 操作浏览器，也可以按下面的步骤手动连接。请自行完成登录、二次验证和权限确认。

1. **选项目**。建议专门选一个无敏感数据的小仓库。凡是允许读取的源码、图片、diff、回执和输出，都可能传给所连接的服务。在启动前用 `.c2cignore` 排除私有目录和文件。不要只依赖 `.gitignore`。
2. **选连接方式**。默认 `setup -w "/项目绝对路径"` 只在本机监听。要用 C2C 的临时公网地址，先安装 [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/)，再执行下方两条命令。若自有 Cloudflare 域名，可用 `tunnel login` 和 `tunnel choose --mode named --zone 域名` 配置固定地址。临时 URL 重启后可能会变。
3. **建立授权**。在 [ChatGPT 插件页](https://chatgpt.com/plugins) 添加自定义 MCP，填写终端返回的 HTTPS 地址，保留末尾 `/mcp`，使用 OAuth。只在对应授权页输入一次性配对码。过期可在本机运行 `pair -w "/项目绝对路径"` 重新签发。不要把配对码、完整配置或令牌发到聊天和 Issue。
4. **验证连接**。在目标对话选中该项目的连接器，让 ChatGPT 调用 `workspace_info` 并读取一个你指定的无敏感信息文件。用 `workspace -w "/项目绝对路径" --json` 比对项目 ID。支持保存单个会话，或按项目绑定 ChatGPT Project。
5. **结束共享**。先 `unpair` 撤销授权，再 `stop` 停服务，最后 `status` 检查。只停进程会保留已有授权。

```sh
bun run chatgpt tunnel choose -w "/项目绝对路径" --mode quick
bun run chatgpt setup -w "/项目绝对路径" --tunnel
```

```sh
bun run chatgpt unpair -w "/项目绝对路径"
bun run chatgpt stop -w "/项目绝对路径"
bun run chatgpt status -w "/项目绝对路径" --json
```

## 网页端能做什么

| 能力 | 只读工具 |
| --- | --- |
| 项目信息、目录、文本、图片、搜索 | `workspace_info`、`list_directory`、`read_file`、`read_image`、`search_workspace` |
| 查看代码变动 | `git_status`、`git_diff` |
| 核验本地执行结果 | `test_status`、`execution_summary`、`execution_output` |

`test_status` 只能读本地登记的回执。执行权仍在本机。命令输出需显式选择后才提供，自动脱敏有局限，摘要、标签与输出都要事先检查。桌面控制、跨设备派发和审批入口与这 10 个工具独立。手机配对权限与 ChatGPT 授权也要分别管理。

需要手动衔接时，用 `message init` 生成任务消息，本机执行后用 `record` 登记真实结果，再用 `message executed` 核对最新回执。CLI 只生成短消息，浏览器负责发送。中途退出后用 `session get` 恢复断点。换新对话可用 `message handoff`，核实完成后用 `session set --state DONE --clear-checkpoint`。完整参数见 [Skill](SKILL.md)。

`doctor` 默认只检查，按需使用 `--fix` 修复已获授权的连接。状态目录默认为 `~/.agentlink/chatgpt`，也可用 `ARGUS_CHATGPT_HOME` 指向工作区外的私有位置。卸载前逐个项目撤销并停止，仅删除安装的 `argus-chatgpt` 目录。历史记录和备份由你保管。

本功能基于 XiaoDuoYa/codex-with-chatgpt 的固定提交，保留 [C2C 的 MIT 许可和署名](C2C-LICENSE)。[Argus 许可证](../../../LICENSE) 同样为 MIT。
