# Argus Workbench product page

The bilingual page includes a local two-session simulator, a silent one-minute demo captured from Preview 1, English and Chinese captions and a source installation guide. It uses local assets and no analytics. The simulator changes only its in-memory state. The film uses simulated upstreams and sample rates.

## Preview

From the repository root with Bun 1.3.14, run

```sh
bun --no-env-file site/build.ts
```

Open `build/Argus-Product-Preview.html` directly. It embeds the script, CSS, icon, video and both caption tracks. To test a web host, serve only `build/site/` from a static HTTP server. Relative paths support a repository subdirectory. The default language is English. Use `?lang=zh` to start in Chinese. A language button is also available.

The [launch workflow runs](https://github.com/LKRCharon/argus/actions/workflows/ci.yml?query=branch%3Aagent%2Fworkbench-launch) include two temporary artifacts. Extract **Argus-Product-Preview** for the single HTML file or **Argus-Website** for the deployable directory. Sign-in may be required.

## Publication checklist

1. Verify the English and Chinese quick start against the intended preview commit. When a durable release exists, replace the temporary Actions links and pin the installation instructions to the public tag. Check the source path, video links and screenshots on both READMEs.
2. Verify the first switch, request receipt, undo stack, command copy, language toggle, captions and five chapter jumps. Check a phone viewport, keyboard navigation and reduced motion. Confirm the simulator sends no requests.
3. Review [live validation](../docs/live-api-check.md). Label any unsupported provider or feature. Do not present fixture output as real provider compatibility.
4. After review and merge, choose **GitHub Actions** as the Pages source and run **Publish the Argus product page** on `main` when ready. The deploy job is manual. It ships only `build/site`. A PR push never deploys. Check the resulting environment URL in a signed-out browser before sharing.
5. For a rollback, rebuild the previous reviewed assets on a new reviewed commit, then dispatch the same workflow. The app updater and preview packages are independent of this site.

## Launch copy

**Two Codex sessions. Two providers. One local gateway.**

Let Claude keep building while you send the next review to DeepSeek. Argus Workbench lets you switch a single session, check tool calls, compare estimated costs and undo the last change. Try the one-minute walkthrough or start the offline demo without an API key. The preview UI is in Chinese. Live provider requests can send conversation history and incur charges.

**两个 Codex 会话，各自选模型。**

让 Claude 继续构建，把下一次代码审查交给 DeepSeek。Argus 工作台支持单独切换一个会话、检查工具调用、比较预估费用和撤销切换。先看一分钟演示，或直接试用无需密钥的离线版。接入真实 API 后，历史对话可能发给新供应商，并产生费用。
