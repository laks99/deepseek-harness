/**
 * Pure, unit-tested decisions for the Electron shell: parsing the source
 * launcher's readiness line, resolving its spawn command, and the window and
 * menu configuration. `main.ts` wires these to Electron's lifecycle events;
 * nothing in this module touches an Electron API or has a side effect beyond
 * the one-time {@link REPO_ROOT} computation.
 * @module @deepseek-ai/dsh-app-electron/launch
 */
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BrowserWindowConstructorOptions, MenuItemConstructorOptions } from 'electron'

/**
 * Root of the repository checkout this shell runs from, resolved from this
 * module's own file location rather than the process's current working
 * directory. `dshSpawnArgs` resolves the launcher script under this root,
 * and the caller must spawn it with `cwd: REPO_ROOT` — `tsx/esm` resolves as
 * a bare specifier relative to the spawned process's working directory, the
 * same way the root `dsh` pnpm script resolves it.
 */
export const REPO_ROOT: string = fileURLToPath(new URL('../../../', import.meta.url))

/**
 * Extracts the URL from the `dsh web` source launcher's readiness line
 * (`dsh web: <url>`, optionally followed by a ` (LAN: <url>)` suffix —
 * see `packages/bundle/web-app/src/index.ts`'s `printUrl`). Returns
 * undefined for any line that does not carry that exact prefix followed by
 * an `http(s)://` URL, including partial/buffered output and unrelated log
 * lines.
 * @param line - One line of the launcher child's stdout, with or without a trailing newline.
 * @returns The primary URL, or undefined if `line` is not a readiness line.
 */
export function parseWebUrlLine(line: string): string | undefined {
  return /^dsh web: (https?:\/\/\S+)/.exec(line)?.[1]
}

/**
 * Resolves the command that runs this checkout's own `dsh web` source
 * launcher — the same `node --import tsx/esm apps/cli/src/bin.ts` entry the
 * root `dsh` pnpm script runs, with the `web` alias and `--port 0` (an
 * OS-assigned port; see `packages/bundle/web-app/src/startup.ts`) appended —
 * so the shell runs the checkout it ships from instead of requiring a global
 * `dsh` install.
 * @returns The subprocess command and argv for `child_process.spawn`; the caller must pass `cwd: REPO_ROOT`.
 */
export function dshSpawnArgs(): { command: string; args: string[] } {
  const bin = join(REPO_ROOT, 'apps/cli/src/bin.ts')
  return {
    command: 'node',
    args: ['--import', 'tsx/esm', bin, 'web', '--port', '0'],
  }
}

/**
 * Default `BrowserWindow` configuration for the shell window: a fixed
 * 1280x800 dev-preview size, macOS's inset traffic-light title bar, and the
 * three `webPreferences` a renderer that loads a live, network-facing
 * `dsh web` page must have — no Node integration, an isolated preload
 * context, and Chromium's OS-level renderer sandbox.
 * @returns Options passed directly to `new BrowserWindow(...)`.
 */
export function windowOptions(): BrowserWindowConstructorOptions {
  return {
    width: 1280,
    height: 800,
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  }
}

/** Lifecycle actions the built menu template dispatches to. */
export interface MenuActions {
  /** Reload the shell window's current page. */
  reload(): void
  /** Open the harness's on-disk configuration/profile directory. */
  openConfig(): void
}

/**
 * Builds the application menu template: an App menu (About, Preferences,
 * Quit — Preferences opens the harness config directory via `openConfig`),
 * a standard Edit menu, a View menu (Reload, Toggle DevTools — Reload
 * dispatches to `reload`), and a standard Window menu.
 * @param appName - Label for the first (App) menu, shown in the macOS menu bar.
 * @param actions - Handlers the App menu's Preferences item and the View menu's Reload item dispatch to.
 * @returns A template for `Menu.buildFromTemplate`.
 */
export function menuTemplate(appName: string, actions: MenuActions): MenuItemConstructorOptions[] {
  return [
    {
      label: appName,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Preferences…', accelerator: 'Cmd+,', click: () => { actions.openConfig() } },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => { actions.reload() } },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
  ]
}
