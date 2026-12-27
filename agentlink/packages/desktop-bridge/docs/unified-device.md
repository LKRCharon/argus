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

Set `AGENTLINK_PEER` explicitly when more than one pairing exists. Start the
existing watch command with its usual isolated `AGENTLINK_HOME`, relay URL and
test desktop socket. Do not run it against the production pairing while the
production watch process owns that endpoint. This iteration serves one selected
peer per watch process; it does not implement concurrent multi-device ownership.
Do not work around that by raising the two-endpoint relay limit or launching
multiple processes against the same journal/AppView.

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
The browser decrypts bounded chunks for large snapshots/history; each reply is
limited to 8 MiB. Larger replies return an explicit error instead of timing out.
Snapshot refresh currently polls at one second rather than streaming patches.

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

Outstanding acceptance: native Android typed-device UI/transport, concurrent
multi-peer runtime, real device/window focus and delayed capture callback tests,
production-like browser login/WSS routing, full Android APK compilation on this
Mac, and measured sustained latency/bandwidth under slow media connections.
Do not deploy this development branch as a completed replacement yet.
