# Argus Desktop Web

## 0.4.1

- Reworked the controller around a compact device switcher, project navigation, grouped conversations, and a smaller composer based on the installed Codex desktop design tokens.
- Refined phone portrait and landscape layouts and aligned the login page with the controller.

## 0.4.0

- Added an SSH-launched MCP server for device discovery, project and conversation reads, task delegation, progress checks, and interruption.
- Journaled request identifiers and prompt hashes before dispatch so uncertain results can be checked without automatic duplicate execution.
- Reconciled corrected target states using the target delivery timestamp, including after a process restart.
- Prefer the desktop's live turn state over a stale interrupted history; report an unconfirmed interruption as unknown when the live stream is unavailable.

## 0.3.0

- Reworked the device, project, and conversation controls for desktop and Android browsers.
- Added responsive navigation, touch-sized controls, and system light and dark themes.
- Redirected an expired gateway session to the login page on the first request.
- Served authenticated desktop assets from the gateway while retaining compatibility with 0.2.0 device bridges.
