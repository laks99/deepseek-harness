# Agent Note: Electron shell carrier for the dsh web UI

Status: implemented

English | [中文](2026-08-14-electron-shell-carrier.zh.md)

## Problem

dsh ships a localhost Web UI (`dsh web`) but no desktop application. A user who wants a persistent, dock-visible, native-feeling window today must keep a terminal running `dsh web` open and a browser tab pointed at its printed URL — there is no single launchable app, no native window chrome, and no menu bar integration.

A full native rewrite — an in-process Electron main process that boots the harness's Cordis tree directly, without spawning a separate `dsh web` process — is out of scope for a first carrier: it would duplicate the CLI's boot, shutdown, and port-selection logic inside a second entry point before that logic has a single native consumer to validate it against.

## Decision

`apps/electron` (`@deepseek-ai/dsh-app-electron`) is a private, unpublished, unsigned developer-preview Electron shell that wraps the *existing* product instead of reimplementing any of it: on launch it spawns this checkout's own `dsh web --port 0` source launcher (`node --import tsx/esm apps/cli/src/bin.ts web --port 0`, mirroring the root `dsh` pnpm script) as a child process, scans its stdout for the `dsh web: <url>` readiness line, and opens a `BrowserWindow` there. Closing the window, quitting the app, or a process-level `SIGTERM`/`SIGINT` (a supervisor, `pkill`, or a terminal Ctrl+C) all route through one graceful-drain path: SIGTERM the child and wait up to five seconds for the launcher's own documented drain before SIGKILL.

Every decision this shell makes — readiness-line parsing, the spawn command, waiting for and stopping the launcher child, the same-origin and external-URL navigation checks, window security options, and the menu template — is a pure function in `src/launch.ts`, unit tested independently of Electron. `waitForReadyUrl` and the child-stop controller (`createChildStopper`) take a minimal `ChildProcessLike` interface rather than a real `child_process.ChildProcess`, so their tests drive a fake process through chunk-boundary readiness lines, timeouts, exits, errors, and concurrent/repeated stop calls without spawning anything real. `main.ts` only wires those functions to Electron's lifecycle events (`app.requestSingleInstanceLock`, `whenReady`, `window-all-closed`, `before-quit`, `SIGTERM`/`SIGINT`, child process events) and carries no decision logic of its own.

Electron cannot execute TypeScript directly, and its CLI does not reliably forward Node's `--import` loader flag to the bundled Node runtime it launches. `bootstrap.mjs` — the package's `main` entry — calls tsx's programmatic `tsx/esm/api` `register()` before dynamically importing `main.ts`, the officially documented way to embed tsx's loader inside a host process that does not expose CLI-flag control.

### Window security

The window loads a live, network-facing page whose content includes rendered agent/model output, which is not fully trusted. The renderer runs with `contextIsolation`, no Node integration, and Chromium's sandbox, and the `webContents` denies by default everywhere Electron grants by default: `setWindowOpenHandler` refuses every popup, `will-navigate` and `will-redirect` share one guard that keeps top-level navigation on the loaded `dsh web` origin (a redirect answering a same-origin navigation never fires `will-navigate` again, so guarding only that event would let the redirect target load in the shell window), and the window session's permission-request handler refuses every camera, microphone, geolocation, and notification request.

Refused targets go to the OS browser, but only through `isSafeExternalUrl`, which admits `http:` and `https:` and nothing else. `shell.openExternal` hands any other scheme to whatever the OS registered for it, so an unfiltered `file:`, `smb:`, or custom-scheme link in page content would read a local file, mount a remote share, or launch a third-party app; those targets are dropped with one line on stderr instead.

### Fatal paths and quit

`reportFatal` is the single fatal path: it writes the reason to stderr unconditionally, arms a bounded `app.exit(1)` deadline, starts the child's drain, and only then shows the error dialog. That order is the whole guarantee. `dialog.showErrorBox` has no dismissal callback and blocks until dismissed, and an open native dialog can defer `app.quit()` indefinitely on macOS, so a deadline armed after the dialog would not begin counting until someone dismissed it — exactly the case it exists to cover — and a drain started after it would leave the launcher child running for as long as the dialog stood unattended. `app.exit()` is used rather than `app.quit()` for the same reason.

Symmetrically, a quit is never reported as a failure. Quitting mid-boot SIGTERMs the launcher child, which rejects the pending readiness wait and the pending `loadURL`; the boot-failure path, the post-boot child-exit handler, and the outermost `whenReady().then(boot).catch(...)` all check the same `quitting` flag first, so a clean quit ends in neither an error dialog nor a non-zero exit.

### Release-family membership

`apps/*` is globbed wholesale by the `dsh` release family, so a private carrier package is otherwise discovered as a publishable member and fails `release:pack` on the payload policy — publishing source, no `files` field — rather than on the reason it does not belong. `ReleaseFamily.members()` drops every manifest declaring `"private": true`, which needs no allowlist to explain it: npm cannot publish a private package at all. `scripts/check-workspace-constraints.ts` owns the converse and remains the loud gate for it — a package that *should* publish may not declare itself private — through its named `privateAppPackages` allowlist.

## Alternatives considered

**Boot the harness in-process inside Electron's main process.** Rejected for v1: it requires the Electron main process to mount the same Cordis tree, port-selection, and shutdown logic the CLI already owns, without an existing second native consumer to justify factoring that logic out of `apps/cli` first. Recorded as deferred work in `apps/electron/README.md`.

**Point Electron's `main` field directly at `main.ts` and rely on `NODE_OPTIONS=--import tsx/esm` or `electron --import tsx/esm .` to load it.** Rejected: whether Electron's main process forwards Node's `--import` flag (via argv or `NODE_OPTIONS`) to its bundled Node runtime is version-dependent — Electron's own docs cover `"type": "module"` main-process ESM support but not TypeScript loading. `tsx/esm/api`'s programmatic `register()` is documented specifically for embedding tsx in a host process without CLI-flag control, removing that dependency entirely, and is verified working.

**Ship a bundled build (tsc/esbuild output) instead of running TypeScript source directly.** Rejected for v1: this is a developer-preview carrier for a checkout that already requires `pnpm install` and `pnpm run build` for its own frontend `dist/`; adding a second, Electron-specific bundling pipeline before there is a packaged, signed distributable to justify it is premature. `bootstrap.mjs` keeps the shell running from source, consistent with the CLI's own source-execution path.

**Let `window-all-closed` follow the macOS convention of leaving the app running in the dock.** Rejected: this shell has exactly one window and no background purpose once it closes, and nothing reopens a window on dock activation. Quitting on `window-all-closed` avoids an unrecoverable headless process.

**Spawn the launcher via `process.execPath` with `ELECTRON_RUN_AS_NODE=1` instead of the bare command `'node'` resolved from `PATH`.** Not taken here, but no longer refuted: on Electron 33 this failed on evidence, because that line embeds Node v20.18.3, below this repository's `^22.19.0 || >=24.0.0` engines requirement. Electron 43 embeds v24.18.1, which satisfies it, so the substitution would now remove the `PATH` risk below rather than trade it for a version-compatibility one. It is deferred rather than folded into the version bump: changing what interpreter runs the harness is a behavior change that deserves its own smoke evidence, not a side effect of a devDependency range.

**Name `@deepseek-ai/dsh-app-electron` in a release-family exclusion list, mirroring `check-workspace-constraints.ts`'s `privateAppPackages`.** Rejected: an allowlist of names has to be maintained against every future private carrier and says nothing about *why* the package is excluded. `"private": true` already carries that fact in the manifest, and npm enforces it, so the family reads the manifest instead.

**Keep `waitForReadyUrl` and the child-stop logic inline in `main.ts`.** Rejected on review: this is exactly where the dialog/quit hang and a stdout-listener leak on the timeout path lived, undiscovered because nothing in `main.ts` is unit tested. Extracted behind the `ChildProcessLike` interface into `src/launch.ts` so both are directly testable with a fake process; the listener leak (the timeout branch did not call the shared cleanup the exit/error/success paths did) was caught by a test asserting zero listeners remain after a timeout fires, not by inspection.

## Consequences

`src/launch.ts` carries the whole testable surface — `parseWebUrlLine`, `dshSpawnArgs`, `windowOptions`, `menuTemplate`, `waitForReadyUrl`, `createChildStopper`, `isSameOrigin`, `isSafeExternalUrl` — at 100% statement, branch, line, and function coverage, measured locally rather than by a gate, since `apps/` is outside the enforced `packages/*/*/src` coverage gate. `main.ts` has no unit tests by design: every line in it is a lifecycle wiring or a call into those helpers.

What that leaves unpinned is the part only a real display can exercise. Opening a window is a manual boot smoke (`pnpm run demo:mac`), verified at process level: the launcher child appears in the process list, its OS-assigned port answers HTTP 200 with the real app shell, an `Electron Helper (Renderer)` process confirms a real `BrowserWindow`, and a `SIGTERM` to the Electron process takes the whole tree down — launcher child included, no orphan — inside one second, well within the five-second grace window. No headless-display CI lane exists, so this is re-run by hand after changes to `main.ts` or the window and menu helpers.

The shell depends on `node` being resolvable on `PATH` from the spawned child's environment, since `dshSpawnArgs` returns the literal command `'node'`. A machine with `node` installed only through a version manager that does not export it to a GUI-launched Electron process's `PATH` fails the spawn with a clear but late error, after the window-open attempt. This is acceptable for a dev-only shell whose users already run `pnpm install`/`pnpm run build` from a terminal, and the `ELECTRON_RUN_AS_NODE` substitution above now removes it whenever it is taken up.

The Electron binary is a ~100 MB per-platform download the postinstall fetches, which CI never needs — no job opens a window — so CI sets `ELECTRON_SKIP_BINARY_DOWNLOAD`. Locally that download has one known failure worth recognizing: `install.js` trusts a cached archive in `~/Library/Caches/electron` without re-verifying it, so a zip truncated by an earlier interrupted download is silently reused on every rerun, exiting 0 without ever writing `dist/version` or `path.txt` — the two files Electron's own loader needs. The symptom is `Error: Electron failed to install correctly`; purging that cache entry and reinstalling is the fix, recorded in `apps/electron/README.md`.
