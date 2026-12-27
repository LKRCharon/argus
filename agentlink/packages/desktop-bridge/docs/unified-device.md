# Paired device integration (isolated development)

The unified transport uses the existing AgentLink identity, pairing store,
per-peer long-term key and relay channel. DesktopWeb's paired mode performs
encryption in the browser; neither the HTTP gateway nor relay receives plaintext
operations. The gateway still distributes executable client code and must be
trusted. Browser keys remain in the existing localStorage store, accessible to
same-origin scripts. This is not protection against malicious client updates or
XSS. Existing deployments have not been changed.

## Host configuration

On a separately approved test instance, set `ARGUS_DEVICE_CAPABILITIES` to a
private JSON file with this shape (replace the placeholder with the actual
paired fingerprint):

```json
{"peers":{"PAIRED-FINGERPRINT":["desktop.read","desktop.control","desktop.approve","view.read","view.control"]},"appView":true}
```

Set `AGENTLINK_PEER` explicitly to serve a single paired peer, or omit
`AGENTLINK_PEER` to run `DeviceRuntimeHub` in concurrent multi-peer mode. In
multi-peer mode, a single `watch` process shares one `DesktopBridge`, one
SQLite `Deliveries` ledger, one `DeviceJournal`, and one `AppViewDeviceAdapter`,
while opening an independent two-endpoint encrypted relay channel per granted
peer (with per-peer exponential backoff reconnection). The two-endpoint relay
invariant is never weakened; each peer stays cryptographically isolated on its
own channel and session lease. Do not launch multiple processes against the same
journal or AppView instance.

Unified mode disables the legacy Agent control/transcript path on that connection,
even if legacy flags were enabled. It does not migrate old grants silently: an
owner must opt into capabilities. Without this configuration, legacy behavior is
unchanged. Mesh keeps its separate existing signed-resource policy; a device
capability does not grant Mesh operations. Removing a pairing or capability is
checked before every operation and again before a mutation is dispatched.

## Client and runtime

Open DesktopWeb's `?transport=paired` route, choose an existing browser pairing or
pair using a code, and use the same conversation interface. Ordinary HTTP routes
remain for migration compatibility. Paired mode never falls back to HTTP on a
transport failure. Device fingerprints namespace drafts and pending delivery UI.
The browser decrypts bounded chunks for large snapshots/history and pushed events;
each reply or event is limited to 8 MiB. Larger payloads return an explicit error
instead of timing out. Paired clients use `desktop.subscribe` / `desktop.unsubscribe`
to receive real-time incremental `device-event` patches (with automatic resync on
revision mismatch, and automatic 1-second snapshot polling fallback only against
legacy hosts that do not support `desktop.subscribe`).

The Android companion (`android/app/src/main/java/com/kairong/argus/data/UnifiedDeviceClient.kt`,
`RelayClient.kt`, and `ArgusApp.kt`) implements the same typed protocol, bounded
8 MiB chunk reassembly for `device-reply` and `device-event`, live patch
projection, and native `desktop.approval` / `desktop.alert.action` handling while
remaining backwards compatible with legacy daemons.

Multi-Agent runtime adapters (`agents.list`, `agents.sessions`, `agents.read`,
`agents.start`, `agents.input`, `agents.interrupt`), Codex Desktop IPC
compatibility probing (`desktop.probe`), interactive approval/stall alerts
(`desktop.alerts`, `desktop.alert.action`), and host telemetry/quota reporting
(`desktop.telemetry`) are exposed over the same capability-checked channel.

All new requests bind peer, host, capability, session generation, request ID and
deadline. The device journal records mutations before dispatch; ambiguous results
remain unknown. Existing DesktopBridge SQLite delivery/creation ledgers and native
App ownership remain authoritative. Reconnection does not replay operations.
Existing-thread sends inherit native permissions; new chats use native defaults.
The transport adds no model override. Local Codex config was gpt-6-astra/high;
configuration alone does not establish the model serving this conversation.

AppView uses a single controller lease, window generation, demand-driven JPEG,
bounded frame fetch and local input expiry. Old capture-generation callbacks are
discarded. Oversized JPEGs are downsampled on demand to fit 140000 bytes before
encryption/framing. Media and unified control frames are marked online-only;
slow relay receivers drop them rather than retain an offline backlog. This is a
bounded shared transport, not a separate media socket/QoS implementation.
Keyboard/text input requires a positive AX window-number and foreground match;
if the OS/App does not expose that attribute, input is refused. No guessed
title/geometry fallback is used. The lease does not prevent the local user from
changing windows: a generation/focus change rejects remote input. Mouse buttons
are released on disconnect/lease expiry, with a two-second native watchdog.

## Pairing gate and verification

The old TS state machine could finish from an identity packet without verifying
confirm. Local tests reproduce that path. Completion now requires confirm, errors
terminate the state machine, asynchronous handlers are serialized, and both
implementations withhold identity until confirm verification. v1 DH/KDF,
transcript and persistent identity formats are unchanged; stored pairings are not
rewritten. No evidence of historical exploitation or compromised existing keys
was established. This remains a code-authenticated DH protocol, not a PAKE;
offline dictionary resistance has not been established.

Run `bun test`, `bun run typecheck`, and `bun run desktop:build` in agentlink.
`scripts/pairing-interop.ts` compiles the actual Android crypto/responder sources
with cached Kotlin compiler/JDK17 and runs a TS/JVM exchange. It expects JSON
20240303 and BouncyCastle 1.78.1 jars in `build/kotlin-interop/`. It does not compile
the Android application or exercise Android Keystore/UI. AppView's build script
produces an isolated signed app without installing it.

Outstanding acceptance: real-device Android APK build & verification (requires
Android SDK API 35 + Gradle cache on an Android build host; unit tests were
authored in `UnifiedDeviceClientTest.kt`), real device/window focus and delayed
capture callback tests, production-like browser login/WSS routing, and measured
sustained latency/bandwidth under slow media connections. Do not replace
existing production LaunchAgents without staging verification first.
