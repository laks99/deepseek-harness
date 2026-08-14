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

## Status

Unsigned developer shell, macOS only. There is no code-signing identity, no notarization, and no packaged `.app` distributable — this runs only from a source checkout via `electron .`.

## Testing

`src/launch.ts` holds every decision this shell makes (readiness-line parsing, the launcher spawn command, window and menu configuration) as pure, unit-tested functions — `pnpm vitest run apps/electron` covers them at 100% statement/line/function coverage. `main.ts` only wires those helpers to Electron lifecycle events and carries no logic of its own to unit test.

Actually opening a window (the `pnpm run demo:mac` boot smoke) needs a real display and the downloaded Electron binary, so it is **not** part of any automated gate — verify it manually after changes to `main.ts` or the window/menu helpers. The helper unit tests are the CI-verifiable surface for this package.

## Known Limitations and Deferred Work

- No code signing or notarization — needs a paid Apple Developer certificate; unrelated to this package's code.
- No in-process host boot — every launch spawns the CLI's source launcher as a child process rather than mounting the harness's Cordis tree directly in the Electron main process.
- No auto-update mechanism.
- No dock badge or native notifications.
- No packaged, distributable `.app` — source-checkout only (`electron .`), consistent with the unsigned-shell status above.
- The boot smoke is manual (see Testing) — no headless-display CI lane exercises a real `BrowserWindow` yet.
