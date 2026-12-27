# Changelog

All notable changes to Argus (formerly Electronic Clam) are documented here.

## [Unreleased]

### ChatGPT review and local Codex execution

- Run `bun run chatgpt demo` in AgentLink for a local two-round coverage review. It exercises ten read-only MCP tools, two isolated workspaces, OAuth pairing and revocation.
- Install the Codex Skill with `bun run chatgpt install`. The Mac CLI accepts `argus chatgpt` and `argus c2c`. See the [connection and privacy guide](agentlink/packages/chatgpt/README.md) before allowing access to a project.

### Zero-VPS Tailscale One-Shot Deployment
- **Local device pairing** — open the private loopback link printed by `tailscale:up` to issue or cancel five-minute browser and Android QR invitations, see active sessions and revoke individual grants live. `--role viewer` limits new grants to read-only access. Existing invitations from older hosts still work. The launcher builds missing browser bundles on first use.
- **Reliable first connection** — the embedded relay waits for the host before acknowledging a browser or Android join. This prevents the first handshake from being lost without buffering online-only commands.
- **`bun run tailscale:up` / `agentlink tailscale up`** — all-in-one zero-cloud-server mode that runs Desktop Web, an embedded AgentLink E2EE Relay (`/ws`), and multi-peer `DeviceRuntimeHub` in a single `127.0.0.1` loopback process, publishes it privately over `tailscale serve` (trusted `https://<machine>.<tailnet>.ts.net` + `wss://.../ws`, never clobbering existing ports), auto-grants capabilities on confirm-verified pairing, auto-fills relay/code in Desktop Web `?transport=paired`, and enables direct Tailscale HTTPS Mac ↔ Windows collaboration MCP via `ARGUS_COLLAB_DEVICES` (with fail-closed `Tailscale-User-Login` owner verification in `--direct-web` mode). See `agentlink/packages/desktop-bridge/docs/tailscale.md`.

### Unified Device & E2EE Protocol
- **Pairing confirm gate fix** — both TypeScript (`@agentlink/wire`) and Android (`PairingResponder.kt` / `RelayClient.kt`) now require explicit confirm verification before disclosing pairing identity, serialize async handlers, and fail closed on protocol errors.
- **Multi-peer `DeviceRuntimeHub` & live patch streaming** — a single daemon process now concurrently serves multiple paired peers over independent two-endpoint E2EE relay channels while sharing one `DesktopBridge`, `Deliveries`, `DeviceJournal`, and `AppViewDeviceAdapter`. Replaced 1-second paired snapshot polling with `desktop.subscribe` / `desktop.unsubscribe` + pushed `device-event` incremental patches (with 8 MiB bounded chunking and legacy host fallback).
- **Android unified protocol alignment** — added `UnifiedDeviceClient.kt` (wire parity for typed capability operations, bounded chunk reassembly, live patch projection, and native approval actions) and auto-negotiation in `RelayClient.kt` / `ArgusApp.kt` with graceful legacy fallback.
- **Codex active-writer delivery & fork fallback** — integrated active-writer thread delivery and paginated resume/fork fallback from `codex/fix-codex-paginated-resume`.

### Multi-Agent Runtime & IPC Resilience
- **Codex IPC compatibility probe** — added read-only `probeDesktopIpc()` (`/api/probe`, `desktop.probe`) and explicit `ipc-stream-version-drift` alerts so schema drift degrades gracefully to read-only app-server history instead of failing silently.
- **Multi-Agent adapter registry** — unified read/status adapters across Codex Desktop, Claude Code (plus headless `claude -p` / `--resume` / `interrupt`), Qoder, Cursor, and Antigravity (`/api/agents*`, `agents.*` typed device ops, and `argus_agents` / `argus_delegate_agent` MCP tools).

### Cross-Device Collaboration, Alert Hub & Fleet Dashboard
- **Verified dirty-workspace handoff** — added SHA-256 content-addressed dirty workspace capture, isolated git worktree / isolated-files staging, verified result diff capture, and safe apply back across Mac/Windows (`argus_handoff_sync`, `argus_handoff_status`, `argus_handoff_pull`, `argus_handoff_cleanup`).
- **Interactive Approval & Alert Hub** — added `AlertHub` (pending approval tracking with opaque one-shot expiring action tokens, turn stall detection, completion/failure & IPC drift alerts), opt-in `TelegramInteractiveBridge` (inline keyboard Allow/Deny/Stop callbacks with fail-closed chat verification), `/api/alerts*`, `desktop.alerts` / `desktop.alert.action`, and `argus_alerts` MCP tool.
- **Cross-device telemetry, quota & Fleet dashboard** — added `/api/telemetry` (Codex rollout quota snapshot parity with `CodexQuota.swift`, macOS 7-day awake summary, IPC health, multi-Agent counts), authenticated Gateway `/api/fleet`, `argus_fleet_status` MCP tool, and the responsive **Fleet & Alerts** drawer in Desktop Web.

## [0.7.0] — 2026-07-29

- **Renamed: Electronic Clam is now Argus** — the app (`Argus.app`), the CLI (`argus`), the background helper (`ArgusHelper`, `com.kairong.argus.helper`), on-disk paths, and the Homebrew cask (`jadhvank/tap/argus`) are all renamed.
- **Automatic data migration** — existing state in `~/Library/Application Support/eclam` and custom agent declarations in `~/.config/eclam/traces.d` are moved to the new `argus` locations on first launch; no action needed.
- **Relay and agentlink paths now default to empty** — they are no longer pre-filled with the old `eclam` locations; configure them manually if you use these features.

## [0.6.3] — 2026-07-02

- **Fix: attaching an external display no longer disturbs your saved arrangement** — with the clamshell lock guard turned on, the invisible anchor used to fight the topology change when you plugged in a real monitor, which could re-shuffle your saved built-in + external layout. It now steps aside immediately — no re-mirror — as soon as a real display appears, so macOS restores the arrangement you set, and the anchor returns automatically when you unplug the external. Headless clamshell lock protection is unchanged.

## [0.6.2] — 2026-07-01

- **Clamshell VPN lock guard (opt-in, off by default)** — with no external display on battery, closing the lid normally locks the screen, which drops a FortiClient SSL VPN and forces a fresh sign-in to reconnect. When you turn this on, Electronic Clam anchors the session to an invisible virtual display so the screen never locks and the tunnel survives. There's no backlight, so it draws essentially no power, and it needs no extra hardware or power adapter. It's a deliberately deep setting, off unless you go looking for it.
- **Blank screen — Dim or Sleep** — the "blank the displays" action now splits in two: **Dim** darkens the screen without locking it (VPN-safe, and the new default), while **Sleep** powers the display fully off and may lock the screen (you're warned before choosing it).
- **Optional VPN-disconnect notification** — if the VPN drops anyway, Electronic Clam can send a local notification and a Telegram message that a re-login is needed. Pick your VPN service from a dropdown; it only tells you — it never reconnects on its own.
- **More resilient helper setup** — Electronic Clam no longer tries to register its background helper from a quarantined download or a temporary (translocated) location where macOS would block it; instead it guides you to move the app into Applications first. Settings flags duplicate copies and version mismatches, and `eclam repair` recovers a helper that's wedged or unreachable.

## [0.6.1] — 2026-06-25

- **Honest helper status** — if the background helper that keeps your Mac awake is registered but isn't actually running, Electronic Clam now says so instead of reporting a false "On." `eclam status` reports it as `unreachable` (exit code 2), the menu bar shows a warning, and the app repairs itself the next time it launches.
- **`eclam repair`** — a new command-line command that recovers a wedged or unreachable helper.
- `eclam status` now also reports the "Open at login" state.

## [0.6.0] — 2026-06-23

- **Open at login** — optional setting to launch Electronic Clam automatically when you log in (Settings → General). Off by default.
- **Update notifications** — checks GitHub for new releases and tells you when one is available (Settings → General; auto-check is on, opt out anytime). It only notifies and opens the download page — it never installs anything on its own.
- Stability: detection polling now runs off the main thread (fixes a rare crash under load), and the app detects and warns when an outdated helper is still running after an upgrade.

## [0.5.0] — 2026-06-15

First public release.

- Menu-bar toggle that keeps macOS awake — including with the lid closed — while work is live, and lets it sleep when conditions get risky
- Agent-aware activity detection for Claude Code, Codex, and other AI dev tools (extensible via `~/.config/eclam/traces.d/`)
- State-conditioned battery and thermal safety guards
- `eclam` command-line interface (`on` / `off` / `watch`) and remote-control activity awareness
- Multi-language UI: English, 한국어, 日本語, 简体中文, Español
- Opt-in Telegram status notifications (off by default)
- Developer ID signed + Apple notarized; install via Homebrew
