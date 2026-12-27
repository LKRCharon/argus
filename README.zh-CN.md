<div align="center">

<img src="docs/assets/argus-icon.png" width="84" alt="Argus" />

# Argus

**让 ChatGPT 做规划，让 Codex 在本机执行，让手机随时接管。**

[![Platform](https://img.shields.io/badge/platform-macOS%2013%2B-black?logo=apple)](https://www.apple.com/macos/)
[![Language](https://img.shields.io/badge/Swift-AppKit%20%2B%20IOKit-orange?logo=swift)](https://swift.org)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Status](https://img.shields.io/badge/status-v0.7.3-yellow)](CHANGELOG.md)

<!-- i18n-langbar -->
[English](README.md) · [한국어](README.ko.md) · **中文** · [日本語](README.ja.md) · [Español](README.es.md)


</div>

---

## [API 工作台 · 第一版公开预览](docs/workbench-preview.md)

同时运行两个 Codex 终端，一个用 Claude，一个用 DeepSeek。只切换其中一个终端，另一个继续工作。可按项目或会话查看用量，设置日预算和月预算。

[![一分钟演示 · 两个 Codex 会话分别选模型，检查工具调用、用量与回滚](site/poster.jpg)](site/argus-60s.mp4)

[视频下载](https://raw.githubusercontent.com/LKRCharon/argus/agent/workbench-launch/site/argus-60s.mp4) · [中文字幕](site/zh.vtt) · [交互演示页面](site/README.md) · [Mac 菜单栏切换与后台运行](docs/desktop-workbench.md) · [真实 API 验收提示词](docs/live-api-check.md)

[下载与两分钟体验指南](docs/workbench-preview.md) · 默认进入离线演示。独立工作台无需安装 macOS 菜单栏应用。真实兼容性检查会单独确认，最多发送 5 次可能计费的生成请求。

## 在一个窗口管理四个编程工具

**在同一条 Codex 会话里，从 OpenAI 切到 Claude，再切到 DeepSeek。** 首次在 Argus 工作台接入本机网关并重新加载一次配置。之后无需重启客户端，下一次请求就会走新上游。正在生成的回复继续由原供应商完成。

Codex、Claude Code、Antigravity CLI（agy）和 DeepSeek Harness（dsh）都能使用网关。支持在 Responses、Messages、Chat Completions 和 Gemini 之间转换文本对话与函数工具。新供应商可能收到对话历史与工具结果，图片、托管工具和私有推理状态有[兼容限制](agentlink/packages/desktop-bridge/docs/workbench.md)。使用期间请保持 Argus 运行。

支持设置每月请求上限、估算费用、配置备用供应商和回滚。也可以保留直连，按工具分发 MCP、Skills 和提示词。

准备好 [Bun](https://bun.sh) 1.3.14，在本分支仓库根目录运行以下命令。

```sh
cd agentlink
bun install --frozen-lockfile
bun run workbench:demo
```

打开终端打印的本机链接。演示在临时目录里运行，使用示例数据库、模拟供应商和设备。

1. 在「供应商」选择「从 CC Switch 导入」，勾选需要的配置。
2. 在「API 网关」选择 Codex，接入 OpenAI 并点击「模拟请求」。
3. 依次热切换到 Anthropic 和 DeepSeek，每次都模拟一次请求。观察左侧的 Responses 入口保持不变，右侧的上游协议和模型随之变化。
4. 也可以在「测速与切换」设置备用，点击「模拟故障」，再从「备份与回滚」恢复。

正式使用请退出演示，运行 `bun run workbench`。在 macOS 上，装好 agentlink 依赖后重新构建 Argus，即可从菜单栏打开独立的「API 工作台」窗口。请先看[配置与恢复指南](agentlink/packages/desktop-bridge/docs/workbench.md)，手机没有工作台的密钥管理权限。

## 试一次两轮复核

第一组 1 次尝试命中 1 次，第二组 9 次尝试全部未命中。报告里写的总体命中率是 **50%**。问题出在哪？

![ChatGPT 负责规划和复核，Codex 在本机执行。下方展示本地模拟的两轮结果。](docs/assets/argus-review.svg)

准备好 [Bun](https://bun.sh) 1.3.14 和 Git，在本分支仓库根目录运行以下命令。

```sh
cd agentlink
bun install --frozen-lockfile
bun run chatgpt demo
```

第一轮按组取平均，复核失败。第二轮改成按全部尝试计算，10 次里命中 1 次，得到 **10%**。复核端重新读取当轮文件和测试回执，最后验证撤权生效。

演示在本机模拟双方，实际走 OAuth 和 MCP，无需账号或公网地址。要接入网页版 ChatGPT，运行 `bun run chatgpt install` 并按[中文接入指南](agentlink/packages/chatgpt/README.zh-CN.md)完成授权。感谢 [Codex with ChatGPT](https://github.com/XiaoDuoYa/codex-with-chatgpt) 提供底层实现。

| 想做什么 | 从这里开始 |
| --- | --- |
| 让 ChatGPT 读项目并审查修改 | [配置只读工作区](agentlink/packages/chatgpt/README.zh-CN.md) |
| 在手机上跟进电脑上的任务 | [Tailscale 连接指南](agentlink/packages/desktop-bridge/docs/tailscale.md) |
| 在 Mac 和 Windows 之间接力 | [跨设备协作](agentlink/packages/desktop-bridge/docs/collaboration.md) |

如果有哪一步卡住了，欢迎[开 Issue](https://github.com/LKRCharon/argus/issues/new)。觉得有用，也欢迎给 [Argus](https://github.com/LKRCharon/argus) 点个 Star。

## Mac 应用亮点

- **合盖也保持唤醒。** 一个开关就能让 Mac 合上盖子后也不睡眠 —— 无需终端命令,也不必每次切换都输入密码。
- **感知工作,而非进程。** 仅当编程代理*正在实际产出*时才保持唤醒;代理一停下,Mac 就能重新睡眠。
- **开箱即用支持 5 个代理** —— Claude Code、Codex、Cursor、opencode、Antigravity —— 还可以自行添加其他代理。
- **会随情况调整的安全防护。** 当电量或温度越过危险线时自动睡眠。
- **感知远程活动。** 当你通过 SSH、屏幕共享或 Tailscale 使用时不会睡眠 —— 远程构建也不会中断。
- **可选的远程访问。** Mac 保活、手机查看会话和 ChatGPT 读取项目可以分别使用。启用远程功能前，请核对授予的权限和可读范围。

---

## 功能

**没有云服务器？用 Tailscale 一条命令一把跑通**：见
[Tailscale 零云服务器指南](agentlink/packages/desktop-bridge/docs/tailscale.md)（`cd agentlink && bun run tailscale:up`），
单进程内嵌 E2EE 中继与 Desktop Web，自动配置 `tailscale serve` 私有 HTTPS/WSS、一键配对授权，并支持零 VPS 的 Mac ↔ Windows 协作 MCP。
从宿主机终端打开「本机配对管理」，即可用浏览器或 Android 扫码连接、在线添加设备和撤销授权。只想用手机看进度时，运行 `bun run tailscale:up --role viewer`，本次启动新增的设备只能查看。请将管理链接留在宿主机上。

需要跨设备（Web、Android、Mac/Windows）远程控制与协作开发，可使用集成的
[Argus Desktop Web](agentlink/packages/desktop-bridge/README.md)、
[统一配对通道](agentlink/packages/desktop-bridge/docs/unified-device.md)与
[设备间协作 MCP](agentlink/packages/desktop-bridge/docs/collaboration.md)：
支持多端并发 E2EE 配对流式增量更新、多 Coding Agent 统一适配（Codex / Claude Code / Qoder / Cursor / Antigravity）、
Codex IPC 版本漂移探测、SHA-256 校验的跨设备脏工作区隔离交接、交互式审批与卡死告警中心（可选 Telegram 按钮回调），
以及跨设备 Fleet 状态与 Codex 额度总览面板。

目标是让你的代理**安全地**、不被打断地持续工作。下面的一切都为此服务。

### 代理感知的保持唤醒


道理很简单:让你的代理不被打断地持续工作。

所以这个开关跟踪的是代理*此刻是否在工作*,而不是进程是否存在。工作期间 Mac 保持唤醒;一旦停下,保持就会释放(**Strict** 模式)。也提供只要进程存活就保持唤醒的 **Lax** 模式。

**默认检测(5 个):** Claude Code · Codex · Cursor · opencode · Antigravity。

**在 Customize 中启用(默认关闭):** Aider · Cline · Roo Code · OpenHands · Hermes · Openclaw。

未列出的代理也能添加 —— 提供一个 glob 模式,或在 `~/.config/argus/traces.d/*.json` 中放入一个声明文件即可。

默认情况下,代理通过轮询其会话日志来检测(~5 秒,锁屏时 ~30 秒),所以刚启动的代理可能要过几秒才出现。Claude、Codex 和 Hermes 在安装(可选的)hook 后可被即时检测。

### 安全防护


在合盖(clamshell)模式下把 Mac 放进包里跑重负载,是有发热风险的。Argus 会盯着温度和电量,情况危险时就让 Mac 睡眠:

- **电量** —— 阈值取决于你的配置:合盖且无外接显示器时为 30%,否则为 10%(可调)。微弱或不稳定的交流供电按电池计。
- **发热** —— 把 macOS 的信号与一个更敏感的内部信号结合,以更快做出反应。
- **最长时长** —— Desktop 模式(接电 + 开盖 + 外接显示器)会完全跳过上限。
- **低电量模式** —— 把两个标准各收紧一档(电量 +10 个百分点,发热一档)。

当拔掉电源、合上盖子放进包里时,它会更谨慎地判断,情况恢复安全后自动解除。你也可以选择在它让 Mac 睡眠时收到通知。

### 远程活动感知


当你远程使用这台 Mac 时,Argus 不会让它睡眠。它能检测 SSH、屏幕共享、Tailscale 以及已知的远程控制 App。默认很简单:只要你还连着就保持唤醒。

### Telegram 通知(默认关闭)

连接你自己的 Telegram 机器人,当代理停止或 Mac 进入睡眠时,你会收到一条提醒 —— 附带电量百分比、温度和主机名。

### 其他

- **CLI + 命名会话** —— 直接从终端操作(见 [Usage](#usage))。
- **可选的代理 hook** —— 安装后会在 Claude / Codex / Hermes 的配置中注入一个活动信号 hook,卸载时还原。
- **退出时保证恢复睡眠** —— 三重保障:退出时同步恢复、一个 SIGTERM 处理器,以及 App 崩溃时的 20 秒看门狗。
- **合盖 VPN 锁屏防护(可选)。** 在没有外接显示器的电池供电下,合上盖子通常会*锁屏* —— 这会让 FortiClient SSL VPN 掉线(重连需要重新进行 SAML 登录)。一块隐形的虚拟显示器会锚定会话,于是屏幕不再锁定,隧道得以保留。**仅熄屏**动作也拆分为 **Dim**(变暗但对 VPN 安全,默认)和 **Sleep**,并可选地发送 VPN 断开通知。
- **稳健的 helper 设置** —— 不会从被隔离(quarantine)的下载副本或临时(translocated)位置注册后台 helper(macOS 会在这些位置阻止它),而是引导你把 App 移到 Applications。设置 → 通用会标记重复副本和版本不一致,`argus repair` / **Reinstall Helper** 可恢复卡住的注册。

## 安装

```bash
brew install --cask LKRCharon/tap/argus
open /Applications/Argus.app
```

在 **System Settings → General → Login Items & Extensions** 中开启 **Argus Helper**。

## Usage

**点击**菜单栏图标打开菜单。

图标是一个蛤壳,有三种状态:空壳(睡眠中)、实心壳 + 闪电(你正手动保持唤醒)、实心壳 + 远程标记(代理、远程会话或安全防护正在自动保持唤醒)。

### 菜单

| 项目 | 动作 |
|---|---|
| 状态标题 | 一眼看清当前状态(例如 “空闲时睡眠”、“唤醒 — 直到我退出”、“唤醒 — 远程会话”) |
| **保持 Mac 唤醒**(⌘K) | 切换保持唤醒 |
| **监视代理** ▸ | 启用/停用要检测的代理(检测到活动时显示 “ • 活动中”);底部有 **自定义…** |
| **仅熄屏 — 继续工作** | 熄灭显示器但让 Mac 和代理继续运行 |
| **设置…**(⌘,) | 打开设置 |
| **退出**(⌘Q) | 退出(退出前先恢复睡眠) |

### CLI

Homebrew cask 会创建一个 `$HOMEBREW_PREFIX/bin/argus` 符号链接。

```
argus on [--for <dur>] [--forever]   # keep awake; default 2h, then the helper auto-releases (no GUI needed, survives reboot)
argus off
argus status [--json]                 # also flags a quarantined/outside-Applications app, a failed helper, and duplicate copies
argus repair                          # recover a wedged/unreachable helper (relaunches the app; guides you to sfltool resetbtm as a last resort)
argus keep --while <pid>
argus watch <agent> [--grace s] [--check-interval s] [--max min] [--json]
argus session start <name> [--message <text>] / stop <name> / list [--json]
argus chatgpt demo
argus chatgpt setup -w <project> [--tunnel]
argus chatgpt status|unpair|stop -w <project>
argus debug [agents] [--json]
argus help
```

**退出码:** `0` 成功 · `1` 参数错误 · `2` helper 不可达 · `3` 需要授权 · `4` 用户取消。

## 安全与隐私

- Mac 保活与远程访问可以独立启用。本机辅助程序校验 XPC 调用方。
- 手机端能访问哪些会话和操作取决于授权。开启 ChatGPT 复核后，所选项目中允许读取的内容可经 MCP 返回给已授权的客户端。
- 连接前检查 `.c2cignore`。请勿在 Issue 中贴出配对链接、凭证、配置 JSON 或私人日志。
- 要断开网页复核，先对该项目运行 `unpair`，再运行 `stop`。手机设备的授权需要另行管理。

详情见[安全与隐私](docs/security.md)。

## 注意事项 / 已知限制

- **没有 hook 时检测可能延迟几秒。** 未安装 hook 的代理通过轮询其会话日志来检测(~5 秒,锁屏时 ~30 秒)。Claude / Codex / Hermes 在你安装其 hook 后即时生效。
- **仅用 CLI 时没有安全防护。**
- **请从 Applications 运行。** 若从 Downloads 或仍处于隔离(quarantine)状态的副本启动,macOS 不会让后台 helper 启动 —— 请把 Argus 移到 Applications 文件夹后重新打开。
- **嵌入 VS Code 的代理**(Cline / Roo Code)没有独立进程,因此 Lax 模式检测受限。
- **仅支持 Apple Silicon**,macOS 13+ (Ventura)。

## 技术栈

- **语言 / UI:** Swift + AppKit(`NSStatusItem`、`LSUIElement` 菜单栏 App —— 无 Dock)。
- **电源控制:** IOKit SPI —— 通过 `@_silgen_name` 绑定调用 `IOPMSetSystemPowerSetting("SleepDisabled")`。
- **权限分离:** 一个 `SMAppService` 守护进程,通过 `NSXPCConnection`(mach service)与 App 通信。
- **构建:** 直接 `swiftc`(无 SwiftPM),**无外部依赖**。
- **目标:** arm64,macOS 13+ (Ventura)。

## Build from source

```bash
./scripts/build.sh            # app + helper + hook binaries (Developer ID signed)
open build/Argus.app
```

- 直接调用 `swiftc`,目标 `arm64-apple-macos13.0`。快速的临时本地构建可设置 `ARGUS_SIGN_ID=-`。
- 包布局:`Contents/MacOS/{Argus, ArgusHelper, argus-hook}` + `Contents/Library/LaunchDaemons/com.kairong.argus.helper.plist`。
- 发布版本经 Developer ID 签名并由 Apple 公证(由 `release.sh` staple)。

## 版本历史

近期版本 —— 完整历史见 [CHANGELOG.md](CHANGELOG.md):

- **0.6.3** —— 修复:启用合盖锁屏防护后,接入真实外接显示器不再打乱你保存的「内置 + 外接」排列。真实显示器一出现,隐形锚点便立即让位(不再重新镜像),让 macOS 恢复你保存的布局;移除外接显示器后锚点会自动回归。合盖无头锁屏防护保持不变。
- **0.6.2** —— 合盖 VPN 锁屏防护(可选):在没有外接显示器的电池供电下,合盖不再锁屏,于是 FortiClient SSL VPN 得以保留而非掉线 —— 一块隐形的虚拟显示器锚定会话。**仅熄屏**动作现在可选 **Dim**(对 VPN 安全,默认)或 **Sleep**,并可选开启 VPN 断开通知。
- **0.6.1** —— 诚实的 helper 状态:已死却仍注册的 helper 不再错误显示为「已启用」。`argus status` 会将其报告为 `unreachable`(退出码 2),App 在重新启动时自我修复,新增的 `argus repair` 命令与菜单栏警告会加以呈现,`argus status` 现在也会报告开机自启状态。
- **0.6.0** —— 开机自启、应用内更新通知、唤醒历史、国际化(English · 한국어 · 中文 · 日本語 · Español)、单击切换、菜单栏图标主题、远程空闲策略、Telegram 状态通知、Developer ID 签名 + 公证。

更早:代理感知检测与 `watch` / `session` CLI(0.5.x)、状态条件下的电池 / 温度 / 定时安全防护(0.4.x)、远程活动感知与首个 CLI(0.3.x)。

## 渊源

Argus 源自 [jadhvank/eclam](https://github.com/jadhvank/eclam)（Electronic Clam）的 fork，后经更名与扩展。感谢原作者打下的基础。

## 许可证

[MIT](LICENSE)。

---

<sub>`README.zh-CN.md`、`README.ja.md` 和 `README.es.md` 由本文件通过 `/translate` 命令生成 —— 请勿手动编辑。`README.ko.md` 由人工维护。</sub>
