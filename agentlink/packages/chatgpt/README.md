# ChatGPT review for Argus

ChatGPT can inspect the selected project and review a change while Codex runs the commands locally. The conversation carries short task messages. The read-only MCP serves evidence on request. It has no tool for editing, shell access, desktop control or approvals.

[中文使用指南](README.zh-CN.md) · [Run the example](#run-the-example) · [Upstream C2C](https://github.com/XiaoDuoYa/codex-with-chatgpt/tree/535a07dbb7aee887924c53767d985c09d405319d)

![ChatGPT plans, Codex edits locally, and ChatGPT reads evidence through MCP](../../../docs/assets/argus-review.svg)

## Run the example

From the repository root, with Git and [Bun](https://bun.sh) 1.3.14 on PATH, run

```sh
cd agentlink
bun install --frozen-lockfile
bun run chatgpt demo
```

The installer needs network access for dependencies. The demo runs on loopback using two disposable workspaces. It needs no ChatGPT login, API key, tunnel, global C2C install or changes to Codex settings. The demo uses a local program for both roles. A successful demo verifies the bridge and its read-only tools. Live browser access requires a separate connection.

The two groups have 1 hit in 1 attempt and 0 hits in 9 attempts. Averaging the group percentages gives 50%. The question asks for the percentage of **all attempts** that hit. One hit in ten attempts gives **10%**. After each round the reviewing client reads the live report, a per-round receipt and the reported test result. It verifies isolation from a second project and checks the old token fails after revocation.

## Install once

From `agentlink/` run `bun run chatgpt install`. Reopen Codex, select the intended project, and ask

> $argus-chatgpt Check the coverage calculation in this project. Have ChatGPT inspect the relevant files and suggest a regression test. Apply the approved change locally, run the tests, and ask ChatGPT to verify the diff and result.

The installer compiles a self-contained Skill, CLI and MCP into `~/.agents/skills/argus-chatgpt`. Bun remains the runtime. Use `install --codex-home` for a custom `CODEX_HOME/skills` or legacy `~/.codex/skills` location. The installer backs up a prior managed installation under the selected home's `argus-backups/` and refuses to replace an unrelated directory. It leaves other skills and sandbox settings in place. Update via the reviewed Argus checkout and repeat the install. No global `c2c`, pnpm or separate upstream checkout is required.

| Where | Command prefix |
| --- | --- |
| Argus source, inside `agentlink/` | `bun run chatgpt` or `bun run c2c` |
| Mac, CLI built from this branch and skill installed | `argus chatgpt` or `argus c2c` |
| Installed skill, any project | `bun --no-env-file --no-install "<skill directory>/scripts/chatgpt.js"` |

Use an absolute project path after `-w`. A relative path resolves against the current directory of the CLI. A source invocation runs from AgentLink. The desktop control server, relay and Tailscale do not need to be running.

## Connect the actual web reviewer

A real session needs an account and workspace that allow custom MCP servers, a supported browser flow or manual setup, and a reachable endpoint. Read [OpenAI's connection guide](https://developers.openai.com/apps-sdk/deploy/connect-chatgpt/). Before connecting a private project, review the files that may leave the machine.

1. Start with the local demo. For a local-only client use `bun run chatgpt setup -w "/absolute/project"`. A loopback URL is private to the host. Stop it with `bun run chatgpt stop -w "/absolute/project"` when finished.
2. For a public endpoint install [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/). Use the commands below only for a project you intend to share. The temporary address may change on restart. For a stable domain use `tunnel status`, `tunnel login` and `tunnel choose --mode named --zone YOUR_DOMAIN` with a Cloudflare zone you control.
3. Add a custom MCP server in [ChatGPT Plugins](https://chatgpt.com/plugins). Use the HTTPS URL ending in `/mcp`, OAuth and the chosen project name. Review the permissions. Enter the short-lived code only on the corresponding authorization page. Generate a fresh code with `pair -w "/absolute/project"` if needed.
4. Attach the connector in the chat. Ask for `workspace_info` and a known harmless file. Compare the workspace ID with `workspace -w "/absolute/project" --json`. For subsequent tasks the Skill can use the authorized browser or guide you manually. It can bind a Project or a single chat to the workspace.
5. When the review ends, revoke access with `unpair` and close the listener with `stop`. Verify with `status`. Stopping alone leaves grants on disk.

```sh
bun run chatgpt tunnel choose -w "/absolute/project" --mode quick
bun run chatgpt setup -w "/absolute/project" --tunnel
```

```sh
bun run chatgpt unpair -w "/absolute/project"
bun run chatgpt stop -w "/absolute/project"
bun run chatgpt status -w "/absolute/project" --json
```

## Inspect the workflow

The Skill sends messages using a browser when available. The CLI can also prepare them for manual delivery. Run `message init -w ROOT --task unique_id --goal "short goal"`. The reviewer replies with PLAN. After local execution use `record -w ROOT --task unique_id --iteration 1 --tests "actual summary" --changed-files 2 --exit-status ok` with real results. Use `failed` or `blocked` where appropriate. Then `message executed -w ROOT --iteration 1` checks the latest receipt and prints a short message. The reviewer can request another round or return DONE or BLOCKED.

`session get -w ROOT --json` shows the checkpoint. After a restart check the visible chat before sending again. Use `message handoff -w ROOT` for a replacement chat. Mark a verified completion with `session set -w ROOT --state DONE --clear-checkpoint`. The CLI does not send browser messages or execute remote plans by itself. See [the installed workflow](SKILL.md) for the complete sequence, repair and media import.

| Access | MCP tools |
| --- | --- |
| Project and files | `workspace_info`, `list_directory`, `read_file`, `read_image`, `search_workspace` |
| Git | `git_status`, `git_diff` |
| Local receipts | `test_status`, `execution_summary`, `execution_output` |

## What leaves the machine

A public tunnel exposes an OAuth-protected endpoint. Its address and discovery metadata can be public. An authorized client may read allowed material across the selected project. Requested text, images, diffs and released output go to the connected service. Keep confidential material outside the project or add patterns to `.c2cignore` before starting. A Git ignore rule alone is insufficient. Review renamed files, history in diffs, private URLs, command labels, notes and test summaries. Never share the setup JSON. Command output is optional and must be reviewed before release. Automatic redaction cannot recognize every secret.

- The bridge uses C2C's OAuth flow with PKCE. Its local state defaults to `~/.agentlink/chatgpt`. Override with `ARGUS_CHATGPT_HOME` outside any shared workspace. The separate upstream C2C state is left alone.
- Setup requires a single explicit project. Argus blocks home roots and key state directories, denies direct access to Git metadata and common local configuration folders, and disables external Git diff helpers. Use trusted projects. A read-only view still discloses content.
- `doctor -w ROOT --json` inspects without repairing. Use `--fix` only for a previously authorized connection. `sandbox-allow` is a separate explicit Codex configuration change. A sandbox warning on its own need not prevent reading a project.
- `update-check` compares the pinned commit to upstream without installing code. To uninstall, revoke and stop each connected project, then remove only the managed `argus-chatgpt` skill directory. Local history and backups are retained.

## Credits

Built on [XiaoDuoYa/codex-with-chatgpt](https://github.com/XiaoDuoYa/codex-with-chatgpt/tree/535a07dbb7aee887924c53767d985c09d405319d), MIT, copyright 2026 codex-with-chatgpt contributors. Argus pins the source tarball and lockfile integrity, adapts host defaults at build time, and includes the upstream license in the installed bundle. See [C2C-LICENSE](C2C-LICENSE) and the [Argus license](../../../LICENSE).
