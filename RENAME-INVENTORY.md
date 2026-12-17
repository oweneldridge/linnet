# Where the name lives

Basalt was renamed to **Linnet** (the old name clashed with `erikjuhani/basalt`,
an Obsidian TUI that also installs a `basalt` command through Homebrew). This
tracks what was migrated, aliased, or preserved across the rename on branch
`rename-linnet`.

## Compatibility & migrations

Each of these carries a migration, an alias, or stays unchanged:

| What | Where | Status |
|---|---|---|
| Bundle identifier `dev.basalt.desktop` → `md.linnet.app` | `src-tauri/tauri.conf.json`, `src-tauri/src/lib.rs` | Switched to `md.linnet.app`; first launch copies existing `dev.basalt.desktop` WebView storage if `md.linnet.app` data does not exist yet |
| `.basalt/` → `.linnet/` in vaults | `linnet-core` (plugins, snippets, writes) | Reads `.linnet/` and falls back to `.basalt/` (`.linnet/` takes precedence on ID/name collision) |
| `.basalt-tmp-*` → `.linnet-tmp-*` temp files | `atomic_write`, `sweep_temps` | Writes `.linnet-tmp-*`; sweeps both prefixes and accepts both in chunked attachment validation |
| ```` ```basalt-query```` → ```` ```linnet-query```` | `src/editor/query.ts`, `ReadingView.tsx`, `plugins.ts` | Accepts both languages |
| `require("basalt")` → `require("linnet")` | `src/lib/plugins.ts`, `linnet-core`, `plugins/*` | Bundled plugins use `require("linnet")`; host and module wrapper (`__linnetRequire` / `__basaltRequire`) answer both |
| `basalt://` → `linnet://` deep links | `src-tauri/tauri.conf.json`, `src-tauri/src/lib.rs`, `src/lib/deeplink.ts`, `cli/core.mjs` | CLI emits `linnet://open`; app and parser handle both schemes |
| `basalt` CLI → `linnet` CLI | `package.json` `bin`, `cli/linnet.mjs`, `cli/core.mjs` | Command renamed to `linnet`; `$LINNET_VAULT` falls back to `$BASALT_VAULT`; vault discovery checks `.obsidian`, `.linnet`, `.basalt` |
| `BASALT_*` → `LINNET_*` env vars | `linnet-server` (`LINNET_AUTH`, `LINNET_VAULT`, `LINNET_HOST`, `LINNET_PORT`, `LINNET_WEB_DIR`, `LINNET_ALLOWED_HOSTS`) | Reads `LINNET_*` first and falls back to `BASALT_*` with a stderr deprecation notice |
| Spectre deployment | `/opt/arrstack/basalt/basalt-server`, homelab-fleet docs | Separate host deploy; not part of this repo branch (compose service/container in `linnet-server/` renamed to `linnet-web`) |
| `WRITE_CONFLICT` ("Changed on disk since Linnet last read it") | `linnet-core/src/lib.rs`, `src/lib/vault.ts` | Updated on both sides together; `vault.test.ts` checks they match |
| Browser `localStorage` keys (`basalt.*` / `basalt-*` → `linnet.*` / `linnet-*`) | `src/lib/storage.ts`, `public/theme-init.js`, `src/` | Read-and-promote migration from legacy keys on first read |
| IndexedDB snapshots DB (`basalt-snapshots`) | `src/lib/snapshots.ts` | Intentionally kept as `"basalt-snapshots"` so existing version history survives without an IDB migration |

## Internal & user-facing rename (completed)

- Rust workspace crates renamed to `linnet-core`, `linnet-server`, and `linnet-desktop` (`linnet_lib` + binary `linnet`); npm package renamed to `"linnet-md"`.
- Tauri plugin scheme & constants renamed to `linnet-plugin://` / `http://linnet-plugin.localhost` and `APP_NAME = "Linnet"` (`src/lib/appName.ts`, `linnet-core`).
- DOM hooks renamed to `data-linnet-*`, `linnet-mermaid-*`, `linnet:` custom events, and `application/x-linnet-*` drag MIME types.
- Dev/test env vars: `LINNET_E2E_BIG_VAULT` (with `BASALT_E2E_BIG_VAULT` fallback).
- Desktop and web finch icons regenerated from `/Users/oweneldridge/projects/linnet-site/src/app/icon.svg`; docs, release workflow, and tests updated.
