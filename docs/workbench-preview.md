# Argus Workbench · Public Preview 1

在同一个 Codex 终端里换用 Claude 或 DeepSeek，也可以让两个终端各自使用不同的供应商。第一版预览聚焦本机 API 工作台。界面为中文，默认是离线演示。无需 API 密钥、编程客户端或手机。

**Try it offline.** Run the executable in a terminal and open the private loopback URL it prints. The default demo uses temporary files and synthetic data. This is a standalone preview of the API workbench. The macOS menu bar, phone companion and ChatGPT integration are separate components in the [Argus repository](https://github.com/LKRCharon/argus/tree/agent/argus-public-preview-1).

## 启动

从 [预览分支的 CI](https://github.com/LKRCharon/argus/actions/workflows/ci.yml?query=branch%3Aagent%2Fargus-public-preview-1) 下载匹配系统和架构的 Argus-Workbench-Preview-1 压缩包并解压。GitHub 下载工作流产物可能要求登录，产物有保存期限。包内 `SHA256SUMS` 用于核对文件完整性。预览版未使用 Apple Developer ID 签名和公证，也没有 Windows 发布者签名。若系统限制运行，可使用下方 Bun 方式。

在解压目录打开终端。macOS 和 Linux 用户执行以下命令。

```sh
chmod +x ./argus-preview
./argus-preview --check
./argus-preview
```

Windows 用户在 PowerShell 中运行 `.\argus-preview.exe --check`，然后运行 `.\argus-preview.exe`。也可以用 [Bun](https://bun.sh) 1.3.14 执行包内的独立脚本，无需安装其他依赖。

```sh
bun --no-env-file --no-install ./argus-preview.js demo
```

从源码体验可使用以下命令。

```sh
git clone --single-branch --branch agent/argus-public-preview-1 https://github.com/LKRCharon/argus.git
cd argus/agentlink
bun install --frozen-lockfile
bun run preview --check
bun run preview
```

打开终端打印的完整链接。链接包含本机管理令牌，请勿分享。关闭标签页不会停止网关。按 Ctrl+C 退出，演示数据随进程退出清理。演示中请勿输入真实凭据。

## 用两分钟体验

1. 在「项目与会话」选择 Codex，新建 `review` 和 `write`，项目目录留空。选择两个不同的供应商。
2. 各点一次「模拟请求」。仅把 `review` 热切换到 DeepSeek，再发一次请求。观察入口协议保持不变、两条路由各自计数。
3. 在「测速与切换」找到「兼容性检查」，点「模拟检查」。查看短文本、流式首字、多轮回忆、函数参数和结果回传。演示结果是样例。
4. 在「API 网关」给正在使用的配置设置费率。在「用量与预算」设置日预算和单次预留，再模拟几次请求。切换项目、工具、供应商和模型查看费用。
5. 要体验默认配置切换，先在「API 网关」接入 Codex，再切换上游。去「备份与回滚」撤销最近一次切换。

## 连接真实客户端

退出演示，使用 `./argus-preview start`。Windows 将命令前缀替换为 `.\argus-preview.exe`，便携版使用 `bun --no-env-file --no-install /absolute/path/argus-preview.js`，源码版在 agentlink 目录使用 `bun run preview` 作为前缀。服务运行期间请保持终端开启。

先导入一份信任的供应商配置。推荐先试独立路由，创建会话 `review` 后，在另一个终端运行以下命令。替换为本机可执行文件的绝对路径。客户端需要自行安装且可从 PATH 启动。

```sh
/absolute/path/argus-preview run codex --session review
```

同样支持 `claude`、`agy` 和 `dsh`。客户端参数放在 `--` 后面。项目路由要在对应目录内启动，省略 `--session review`。独立路由使用专用配置，不能继承所有客户端设置。启动器不会拦截直接启动的客户端。

使用默认配置接入网关时请先核对预览和备份，首次需重新加载客户端。热切换对下一次请求生效。新供应商可能收到之前的对话、代码和工具结果。需要退出网关的用户应先在工作台恢复直连或解除接入，再停止服务并重新加载客户端。独立路由可直接撤销，客户端历史仍保留在本机。

## 已知限制与反馈

- 仅验证了真实 CLI 连接本机模拟上游。真实供应商行为可能随模型和版本变化。真实兼容性检查需要逐次确认，可能产生费用。检查结果无法保证完整客户端功能。
- 跨协议支持文本和函数工具。图片、托管工具、服务端会话和私有推理状态有限制。切换后遇到不兼容，可切回原供应商或开新对话。
- 预算依据本机估价和预留控制后续请求，单次实际费用可能超出预留。仅统计本机网关和兼容性检查。未报告的用量单独展示。
- 更多信息见[配置和恢复指南](https://github.com/LKRCharon/argus/blob/agent/argus-public-preview-1/agentlink/packages/desktop-bridge/docs/workbench.md)。[反馈问题](https://github.com/LKRCharon/argus/issues/new)时请注明 Preview 1、操作系统与架构、客户端版本、入口和上游协议、脱敏后的最小复现步骤。请勿上传链接、密钥、真实提示词、配置文件或项目路径。
