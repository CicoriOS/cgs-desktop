# CGS Desktop

[中文](./README.md) | English

This is a **Cicori Open Source** project.

Use **Cicori — we only sell good models** and enjoy worry-free coding service. Sign in with GitHub right now: [Cicori Good Service](https://ai.cicori.com)

CGS Desktop is the graphical client of Cicori Good Service. Built on Oh-My-Pi, it is a conversational coding-agent interface that connects seamlessly to the Cicori AI gateway and lets you use the models the gateway offers.

## What it is

- **Desktop language.** Under Settings → General → Language, choose System (default), 简体中文 or English. Desktop remembers your preference; the web app follows the browser.
- **One interface, two ways to use it.** The same Vite + React + TypeScript code is packaged as a Windows / Linux desktop app and also built as a deployable web version (PWA) for operating your own devices remotely. The web version is already available on the Cicori website.
- **The desktop app brings its own local service.** The desktop app is an Electron shell that only handles the window and system integration. On first launch it installs and manages the local command-line core `cgs` (`@cicori/cgs`), which runs conversations and tools on your machine. When a newer core is available, the settings page tells you, and you decide when to upgrade.
- **The web version is remote-only.** It has no settings page and no desktop-only features; it connects to paired devices through the custom component cgsconnect.
- **Instant free chat.** When the site offers Instant, it is the default for new users. The remaining percentage and next refresh appear separately from the wallet. If the free quota runs out, you can wait or explicitly confirm a switch to the Main Agent for the current conversation only. Web search and model-based safety review are billed separately.
- **Friendly to long conversations.** History loads in pages, content before a compaction point can be expanded on demand, and a reconnect only fetches what is missing.

## Download

Installers are published on this repository's [Releases](https://github.com/CicoriOS/cgs-desktop/releases):

| Platform | File |
|---|---|
| Windows x64 | `CGS-Desktop-Setup-<version>.exe` |
| Linux x64 | `CGS-Desktop-<version>-x86_64.AppImage` |

Make the Linux AppImage executable and run it directly. Startup leaves desktop launchers and caches untouched. A working CLI needs no separate Bun install. If the CLI needs the bundled Bun, Desktop installs it to a stable path first.

Desktop asks before taking over an incompatible CLI daemon. Takeover interrupts its sessions; Cancel leaves it running. Use Desktop and CLI versions that both support this handoff.

## Development

Requires [Bun](https://bun.sh).

```sh
bun install
bun run desktop            # Vite (hot reload) + an Electron window, using the in-memory demo backend
bun --bun run test         # tests
bun --bun run typecheck    # type check
bun --bun run build        # build the web version
```

Plugin host smoke test: run `bun run build:desktop && bun run smoke:desktop-plugins` in a Linux container with `xvfb-run`. It loads only bundled fixtures. To verify Git/Bun installation and real Bubblewrap isolation using temporary state and local fixtures, run `CGS_TEST_REQUIRE_PLUGIN_SANDBOX=1 bun --bun run test test/desktop/plugin-installer.test.mjs`.

See the [SDK](./packages/desktop-plugin-sdk/index.d.ts) for the desktop plugin API. Once the session migration plugin is enabled, open it from Settings → System → Sessions. Importing adds new local sessions without replacing existing files or modifying the source history.

Packaging: on the matching OS run `bun run dist:win` (NSIS) or `bun run dist:linux` (AppImage). Pushing a tag such as `v0.3.0` makes GitHub Actions build the packages and create a Release.

`bun run dist:linux:whale` builds a local AppImage under `dist-desktop/whale/` from the sibling `cgs-whale-musume` checkout or `CGS_WHALE_DIR`. It packages the Linux x64 Bun used to build it without downloading another runtime. It defaults to `https://api.cicori.com`; `CGS_BASE_URL` overrides the default. Open Settings → Desktop experience plugins → Whale Musume → Settings and choose Always show to test the pet outside DeepSeek sessions.

Layout:

| Directory | Contents |
|---|---|
| `src/` | All of the UI (React), shared by desktop and web |
| `src/desktop/` | UI that belongs to the desktop version only; not included in the web build |
| `desktop/` | Electron main process and preload; no UI here |
| `bridge/` | Local development bridge: starts `cgs --mode rpc-ui` in a container and serves the static page and the RPC WebSocket |

`bridge/` listens on the loopback address only by default; anyone who can reach that port can control the agent, so do not expose it to the public internet.

## Related projects

- `cgscli`: the command-line core and cgsconnect (the device-side protocol and remote connection).
- `cgs-client-docs`: design documents for architecture, protocol and release process; design decisions are governed by it.

## License

Licensed under AGPL-3.0 (see [LICENSE](./LICENSE)). Distribution must retain the Cicori Good Service attribution and its website; the additional terms are in [NOTICE](./NOTICE).
