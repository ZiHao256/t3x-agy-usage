[简体中文](README.md) | **English**

# Antigravity usage via CLI

Reads Antigravity limits for T3's usage panel with the official CLI's `/usage` command. Each T3 Antigravity instance uses its own sign-in; the command sends no message and spends no tokens, and nothing reads your token file or calls Google's internal API with a spoofed client header. T3 Code 0.1.13 doesn't read Antigravity limits itself, so without this extension the panel has none. From 0.1.14 on, T3 reads them itself with the official CLI's `agy usage` (CLI 1.5.22 or newer), and you can hand reading back to T3 in the settings. On 0.1.12, installing it stops T3's own token-based reader.

![T3's usage panel showing the Antigravity limits of two instances read through the CLI](docs/usage-panel.png)

An extension for [T3 Code Extensions](https://github.com/ZiHao256/t3code-extensions), an unofficial extension host for [T3 Code](https://github.com/pingdotgg/t3code).

## Settings

Settings → Extensions → Antigravity usage via CLI → Settings:

- Who reads the limits: this extension (the default) or T3 itself. Once T3 reads them, the extension stops running the CLI, the options below are hidden, and the usage panel shows what T3 reads. T3 0.1.13 doesn't read them, so choosing T3 there leaves the panel without Antigravity limits; 0.1.12 goes back to its own token-based reader.
- Status: when each Antigravity instance was last read and how many limits it returned, or why it failed.
- Read now: skips the one-minute cache and reads again with the CLI; the usage panel shows the result on its next refresh.
- Resume: if a read may have spent tokens, the extension stops that CLI and a Resume button appears here; click it once you've checked the CLI.
- Show in the usage panel: turn individual limits on or off (for example, weekly limits only); at least one stays on.
- Limit names follow T3's UI language: in English they read "Gemini · Weekly" and "Claude & GPT (shared) · 5-hour".

![Settings: the last read of two instances, Read now, and which limits to show in the usage panel](docs/settings.png)

## Install with an agent

Paste this to Claude Code, Codex or another coding agent:

```text
Install the T3 Code extension "Antigravity usage via CLI" (https://github.com/ZiHao256/t3x-agy-usage) on this Mac.
1. Check that T3 Code Extensions is installed: v0.11.0 or later for T3 Code 0.1.14, v0.6.0 – v0.10.0 for 0.1.13, v0.4.0 – v0.5.0 for 0.1.12 (`git describe --tags` in its checkout; if it was updated inside the app, go by Settings → Extensions). If it is missing or older, install or update it first by following the "Install with an agent" section of https://github.com/ZiHao256/t3code-extensions/blob/main/README.en.md, and ask me before quitting T3 Code.
2. Open ~/Applications/T3 Code Extensions.app, go to Settings → Extensions → Browse, and install "t3x-agy-usage" from the community list, or paste https://github.com/ZiHao256/t3x-agy-usage into the link field and click Add. In the confirmation dialog, check that the source is ZiHao256/t3x-agy-usage before confirming. It runs in T3's background, so the dialog notes background permission; that is expected.
3. In the Installed tab, make sure it is enabled and tell me its version.
If you can't operate the app's UI, do step 1, then tell me exactly what to click for steps 2 and 3.
```

## How it works

- A background extension (`apiVersion` 6, `permissions: ["ui", "server"]`): reading runs inside T3's backend with your user permissions, and the settings panel (`web.js`) asks the background script for status and changes settings through `host.server.call`. Settings live in the extension's data folder and are deleted on uninstall.
- For each instance it runs the CLI that T3 resolved for that instance: `<cli> -p /usage --output-format json --print-timeout 20s`. `HOME` points to a per-instance shadow folder whose `.gemini/antigravity-cli` links to T3's sign-in folder for that instance, so every instance reads its own account. Variables that switch the sign-in method (`GEMINI_API_KEY`, `GOOGLE_*`, …) are removed; auto-update and the browser are disabled.
- The instance's MCP config is not linked: otherwise the CLI starts every configured MCP server on each read.
- Safeguards against `/usage` being sent to the model: CLI older than 1.1.11 is refused (the version is rechecked whenever the CLI file changes); a result counts only if it is the `usage` command with 0 turns and every token count 0; until a CLI has passed once, only one read runs at a time; if a read may have spent tokens, that CLI is not run again until the extension is re-enabled or the CLI changes. These limit the damage to at most one message, they can't make it impossible.
- It has no timer of its own: it reads whenever T3 would read Antigravity limits itself, mainly on T3's provider health checks (Settings → Providers → Advanced → Health check interval; 0 turns the periodic checks off) and when you open the usage panel.
- Results (and errors) are reused for 60 seconds per instance, unless the sign-in file changes; concurrent reads share one run. Each run takes about 6–9 seconds; a run that doesn't finish in 45 seconds is killed.
- While the extension reads, T3's own Antigravity reading is not used, not even as a fallback. Hand reading back to T3 in the settings, or disable or uninstall the extension, to get it back. On T3 0.1.14, switching readers triggers a fresh read right away instead of waiting for the next health check.

Only instances signed in with Google (`oauth-*`) are handled; others keep T3's behavior. The CLI is told to read the sign-in file in the instance folder, so a business sign-in kept only in the system keychain shows as signed out.

## Development

- `npm test` runs the tests (Node 22+, no dependencies; a fake CLI, no network).
- To try changes: Settings → Extensions → Add local extension, pick this folder, then click refresh on its card after each edit.

## Community

This project takes part in and recognizes the [LINUX DO community](https://linux.do).

## License

MIT
