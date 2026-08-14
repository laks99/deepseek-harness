# `@deepseek-ai/dsh-app-electron`

English | [中文](README.zh.md)

An unsigned, developer-preview Electron shell that opens the `dsh web` UI in a native macOS window. It does not run its own copy of the harness: on launch it spawns this checkout's `dsh web --port 0` source launcher as a child process, waits for the printed ready URL, and opens a `BrowserWindow` there. Closing the window or quitting the app stops that child. An in-process host boot (no spawned child) is a recorded follow-up, not this package.

This package is private and unpublished — a carrier for local development, not a distributable app.

## Run

From the repository root, with a full checkout:

```sh
pnpm install
pnpm run build   # builds packages/*/*/lib and the apps/web frontend dist
pnpm run demo:mac
```

`pnpm run build` is required: the launcher serves the built `apps/web` frontend `dist/`, and fails loud with its own error (`web-app: frontend dist not built; run pnpm run build from the repository root first`) if it is missing. This package adds no dist-presence check of its own — the launcher already owns that failure.

`pnpm run demo:mac` runs `pnpm --dir apps/electron start`, which runs `electron .`. Electron's main process cannot execute TypeScript directly, so `bootstrap.mjs` (the package's `main` entry) registers `tsx`'s ESM loader hook in-process before loading `main.ts` — see the comment in `bootstrap.mjs` for why this differs from the `node --import tsx/esm` invocation the CLI and its tests use.

### Install troubleshooting: `Electron failed to install correctly`

If `pnpm run demo:mac` fails immediately with `Error: Electron failed to install correctly, please delete node_modules/electron and try installing again`, the postinstall's binary download landed a truncated zip in the local `@electron/get` cache (`~/Library/Caches/electron` on macOS). `install.js` trusts a cached archive without re-verifying it, so every rerun silently reuses the truncated file and exits 0 without ever writing `dist/version` or `path.txt` — the two files Electron's own loader needs and the exact symptom that error message names. Purge the cache entry and reinstall:

```sh
rm -rf ~/Library/Caches/electron
pnpm --dir apps/electron install
```

CI never downloads the binary at all — no job opens a window — so its workflow sets `ELECTRON_SKIP_BINARY_DOWNLOAD`.

## Status

Unsigned developer shell, macOS only. There is no code-signing identity, no notarization, and no packaged `.app` distributable — this runs only from a source checkout via `electron .`.

## Security

The window loads a live, network-facing `dsh web` page whose content includes rendered agent/model output, which is not fully trusted. `windowOptions()` disables Node integration, isolates the preload context, and enables Chromium's renderer sandbox (see Testing). `main.ts` additionally denies every `window.open`-style popup, restricts top-level page navigation to the loaded `dsh web` origin — a same-origin check the page's own `loadURL` call is exempt from, since only in-page navigation after that (a link click, a script setting `location.href`) can target somewhere else — and applies that same check to `will-redirect`, since a redirect answering a same-origin navigation never fires `will-navigate` again. The window session also denies every permission request (camera, microphone, geolocation, notifications), which Electron otherwise grants by default.

Anything refused opens in the OS browser instead of replacing the shell window's content, but only when it is an `http:` or `https:` URL. `shell.openExternal` hands any other scheme to whatever the OS registered for it, so a `file:`, `smb:`, or custom-scheme link in page content would read a local file, mount a remote share, or launch a third-party app; those are dropped with one line on stderr.

## Testing

`src/launch.ts` holds every decision this shell makes (readiness-line parsing, the launcher spawn command, waiting for and stopping the launcher child, the same-origin and external-URL navigation checks, window and menu configuration) as pure, unit-tested functions — `pnpm vitest run apps/electron` covers them at 100% statement/branch/line/function coverage. That number is measured locally, not enforced by a gate: CI's coverage gate covers `packages/*/*/src`, and `apps/` sits outside it. `main.ts` only wires those helpers to Electron lifecycle events and carries no logic of its own to unit test.

Actually opening a window (the `pnpm run demo:mac` boot smoke) needs a real display and the downloaded Electron binary, so it is **not** part of any automated gate — verify it manually after changes to `main.ts` or the window/menu helpers: confirm the launcher child appears in the process list, its port answers over HTTP, an `Electron Helper (Renderer)` process exists, and a `SIGTERM` to the Electron process takes the whole tree down (including the launcher child — plain `child_process` does not propagate signals to an orphan on parent exit) within its five-second graceful-drain window. The helper unit tests are the CI-verifiable surface for this package.

## Known Limitations and Deferred Work

- No code signing or notarization — needs a paid Apple Developer certificate; unrelated to this package's code.
- No in-process host boot — every launch spawns the CLI's source launcher as a child process rather than mounting the harness's Cordis tree directly in the Electron main process.
- No auto-update mechanism.
- No dock badge or native notifications.
- No packaged, distributable `.app` — source-checkout only (`electron .`), consistent with the unsigned-shell status above.
- The boot smoke is manual (see Testing) — no headless-display CI lane exercises a real `BrowserWindow` yet.
