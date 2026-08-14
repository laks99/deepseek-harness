# Agent Note: Electron shell carrier for the dsh web UI

Status: proposed

English | [中文](2026-08-14-electron-shell-carrier.zh.md)

## Problem

dsh ships a localhost Web UI (`dsh web`) but no desktop application. A user who wants a persistent, dock-visible, native-feeling window today must keep a terminal running `dsh web` open and a browser tab pointed at its printed URL — there is no single launchable app, no native window chrome, and no menu bar integration.

A full native rewrite — an in-process Electron main process that boots the harness's Cordis tree directly, without spawning a separate `dsh web` process — is out of scope for a first carrier: it would duplicate the CLI's boot, shutdown, and port-selection logic inside a second entry point before that logic has a single native consumer to validate it against.

## Proposal

Add `apps/electron`, a private, unpublished, unsigned developer-preview Electron shell (`@deepseek-ai/dsh-app-electron`) that wraps the *existing* product instead of reimplementing any of it: on launch it spawns this checkout's own `dsh web --port 0` source launcher (`node --import tsx/esm apps/cli/src/bin.ts web --port 0`, mirroring the root `dsh` pnpm script) as a child process, scans its stdout for the `dsh web: <url>` readiness line, and opens a `BrowserWindow` at that URL. Closing the window or quitting the app SIGTERMs the child and waits for the launcher's own documented five-second graceful drain before SIGKILL.

Every decision this shell makes — readiness-line parsing, the spawn command, window security options, and the menu template — is a pure function in `src/launch.ts`, unit tested independently of Electron. `main.ts` only wires those functions to Electron's lifecycle events (`app.requestSingleInstanceLock`, `whenReady`, `window-all-closed`, `before-quit`, child process events) and carries no decision logic of its own.

Electron cannot execute TypeScript directly, and its CLI does not reliably forward Node's `--import` loader flag to the bundled Node runtime it launches. `bootstrap.mjs` — the package's `main` entry — works around this by calling tsx's programmatic `tsx/esm/api` `register()` function before dynamically importing `main.ts`, the officially documented way to embed tsx's loader inside a host process that does not expose CLI-flag control (as Electron's main process does not).

## Alternatives considered

**Boot the harness in-process inside Electron's main process.** Rejected for v1: it requires the Electron main process to mount the same Cordis tree, port-selection, and shutdown logic the CLI already owns, without an existing second native consumer to justify factoring that logic out of `apps/cli` first. Recorded as deferred work in `apps/electron/README.md`.

**Point Electron's `main` field directly at `main.ts` and rely on `NODE_OPTIONS=--import tsx/esm` or `electron --import tsx/esm .` to load it.** Rejected: whether Electron's main process forwards Node's `--import` flag (via argv or `NODE_OPTIONS`) to its bundled Node runtime is version-dependent and unverified in this environment — Electron's own docs cover `"type": "module"` main-process ESM support but not TypeScript loading. `tsx/esm/api`'s programmatic `register()` is documented specifically for embedding tsx in a host process without CLI-flag control, removing that dependency entirely.

**Ship a bundled build (tsc/esbuild output) instead of running TypeScript source directly.** Rejected for v1: this is a developer-preview carrier for a checkout that already requires `pnpm install` and `pnpm run build` for its own frontend `dist/`; adding a second, Electron-specific bundling pipeline before there is a packaged, signed distributable to justify it is premature. `bootstrap.mjs` keeps the shell running from source, consistent with the CLI's own source-execution path.

**Let `window-all-closed` follow the macOS convention of leaving the app running in the dock.** Rejected: this shell has exactly one window and no background purpose once it closes, and nothing reopens a window on dock activation. Quitting on `window-all-closed` avoids an unrecoverable headless process.

## Acceptance criteria

- `apps/electron/src/launch.ts` exports `parseWebUrlLine`, `dshSpawnArgs`, `windowOptions`, and `menuTemplate` as pure functions with unit tests covering the readiness-line format (including the LAN suffix) and garbage input, the resolved spawn command and script path, the three security-relevant `webPreferences`, and the menu's structure and action dispatch.
- `pnpm run demo:mac` (`pnpm --dir apps/electron start`) opens a window at the launcher's printed URL after a successful `pnpm install && pnpm run build`, and quitting or closing the window stops the spawned `dsh web` child within its five-second graceful-drain window.
- `apps/electron/README.md` states the build prerequisite, the unsigned-shell status, and Known Limitations and Deferred Work (no signing/notarization, no in-process host boot, no auto-update, no dock badge/notifications, manual boot smoke).

## Risks

The shell depends on `node` being resolvable on `PATH` from the spawned child's environment, since `dshSpawnArgs` returns the literal command `'node'` rather than a resolved interpreter path; a machine with `node` installed only through a version manager that does not export it to a GUI-launched Electron process's `PATH` would fail the spawn with a clear but late (post-window-attempt) error. This is acceptable for a dev-only shell whose users already run `pnpm install`/`pnpm run build` from a terminal, but it is a real gap the in-process host boot (deferred above) would remove entirely.

`bootstrap.mjs`'s programmatic tsx registration is unverified end-to-end in this environment: the sandbox could not complete `pnpm install` for the newly added `electron` devDependency (network-restricted postinstall binary download), so the boot smoke (`pnpm run demo:mac` actually opening a window) has not been run. The pure-helper unit tests are unaffected and pass; `apps/electron/README.md` records the manual-verification gap.
