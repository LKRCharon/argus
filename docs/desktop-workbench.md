# Desktop Workbench

## Quick switch on macOS

This feature belongs to the Argus menu bar app. Install Bun 1.3.14, run `bun install --frozen-lockfile` in `agentlink` and build the macOS app from this branch. The separate Preview 1 CLI has no menu bar. Running two services against one home can cause a port conflict. Stop the standalone service first.

1. Open **API Workbench** from the menu. Attach a default client or create a project or named session. For an isolated Codex instance run `argus workbench run codex --session review` after creating `review`. A default client must reload once after attachment.
2. Choose **API routing** from the menu bar. Choose a route, inspect its current provider and select a new one. Check the destination before confirming. History and tool output can travel to the next provider. In-flight calls finish on the original route.
3. Undo the last change from Workbench history. Direct native edits and new client attachments still require a Workbench preview.

The parent and child communicate over private pipes. The menu receives names, model IDs, hosts, protocols, opaque IDs and a revision. It cannot import keys or write client settings. A stale revision or an unbound route is rejected. Full project paths and upstream tokens stay out of the menu.

## Background lifetime

Closing the panel releases its web view. Attached routes retain the server, which resumes when Argus launches. **Keep Workbench running in the background** also keeps the service ready with no routes. Use **Settings → General → Open at login** for login startup. The host retries failed background starts after 1, 3 and 9 seconds and resets the retry count after a stable minute. Check the menu for an offline state. Open Workbench to retry manually. Quitting Argus ends the service. Restore direct connections before quitting if you need them.

## Signed release updates

The ordinary source build and ad-hoc previews keep the GitHub update notifier. Only a Developer ID distribution built with Sparkle has the optional **Install signed updates on quit** setting. The user must enable installation. Turning off checks turns off automatic installation. Do not quit during active tasks.

For release maintainers using the official repository:

1. Use the [Sparkle 2.11.1 distribution](https://github.com/sparkle-project/Sparkle/releases/tag/2.11.1), verify its provenance and unpack it outside `build/`. Use the framework and tools from the same distribution. Follow [Sparkle publishing](https://sparkle-project.org/documentation/publishing/) to provision the release key in the signing keychain once. Keep its private part out of the repository and environment.
2. Set `ARGUS_SPARKLE_DIR` to the distribution root and `ARGUS_SPARKLE_PUBLIC_KEY` to the expected public key. Set `ARGUS_SIGN_ID` to the project's actual Developer ID Application identity. The release script verifies the public key against `bin/generate_keys -p` before building. No key is provisioned by CI.
3. Bump both bundle versions monotonically, review the target commit and test the signed app and feed with two successive builds on a disposable Mac. Include the workbench dependencies. Continue supplying the same update key on subsequent releases.
4. When publishing a stable signed version, `scripts/release.sh` notarizes and staples the app, generates a signed appcast from the final ZIP and uploads both assets to that version. The app checks the repository's latest release asset `appcast.xml`. Do not point the feed at unsigned previews or publish a new stable tag without an appcast.

CI exercises the menu model, service pipe, recovery, ordinary app build and Sparkle adapter type checking. Release signing, notarization and a live upgrade require the maintainer's keychain and a second version.
