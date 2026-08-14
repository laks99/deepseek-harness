/**
 * Pure, unit-tested decisions for the Electron shell: parsing the source
 * launcher's readiness line, resolving its spawn command, waiting for and
 * stopping the launcher child, the same-origin and external-URL navigation
 * checks, and the window and menu configuration. `main.ts` wires these to
 * Electron's lifecycle events; nothing in this module touches an Electron API
 * or has a side effect beyond the one-time {@link REPO_ROOT} computation.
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
 * The subset of `node:child_process`'s `ChildProcess` (or
 * `ChildProcessByStdio<null, Readable, Readable>`, what `dshSpawnArgs`'s
 * result is actually spawned with) that {@link waitForReadyUrl} and
 * {@link createChildStopper} depend on. Narrow enough to exercise with a
 * fake process in tests; a real spawned child satisfies it without a cast.
 */
export interface ChildProcessLike {
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  readonly stdout: {
    on(event: 'data', listener: (chunk: Buffer) => void): void
    off(event: 'data', listener: (chunk: Buffer) => void): void
  }
  once(event: 'exit', listener: (code: number | null) => void): void
  once(event: 'error', listener: (error: Error) => void): void
  off(event: 'exit', listener: (code: number | null) => void): void
  off(event: 'error', listener: (error: Error) => void): void
  kill(signal: NodeJS.Signals): void
}

/**
 * Waits for the child's stdout to print a `dsh web` readiness line, buffering
 * partial chunks across a line boundary. Every settlement path (a parsed URL,
 * an early exit, a spawn/runtime error, or the timeout) removes all three
 * listeners this function attached, so a settled promise never leaks a
 * listener onto a child the caller keeps using afterward.
 * @param child - The spawned launcher process.
 * @param timeoutMs - How long to wait for the readiness line before giving up.
 * @returns The URL parsed from the readiness line.
 * @throws If the child exits, errors, or does not become ready within `timeoutMs`.
 */
export function waitForReadyUrl(child: ChildProcessLike, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffered = ''
    const settle = (): void => {
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
    }
    const onData = (chunk: Buffer): void => {
      buffered += chunk.toString()
      // Only the text up to the last newline is complete lines; anything
      // after it is a partial line still waiting on more chunks.
      const lastNewline = buffered.lastIndexOf('\n')
      if (lastNewline === -1) return
      const completeLines = buffered.slice(0, lastNewline).split('\n')
      buffered = buffered.slice(lastNewline + 1)
      for (const line of completeLines) {
        const url = parseWebUrlLine(line)
        if (url !== undefined) {
          settle()
          resolve(url)
          return
        }
      }
    }
    const onExit = (code: number | null): void => {
      settle()
      reject(new Error(`dsh web exited before printing its ready line (code ${String(code)})`))
    }
    const onError = (error: Error): void => {
      settle()
      reject(error)
    }
    const timer = setTimeout(() => {
      settle()
      reject(new Error(`dsh web did not print its ready line within ${String(timeoutMs)}ms`))
    }, timeoutMs)
    child.stdout.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

/** Handle returned by {@link createChildStopper}. */
export interface ChildStopper {
  /**
   * SIGTERMs the child and waits up to the controller's configured grace
   * period for it to exit on its own, escalating to SIGKILL after. Every
   * call — concurrent or repeated — joins the same in-flight or already
   * settled stop, so triggering it from two lifecycle events in a row (for
   * example `window-all-closed` followed by `before-quit`) still stops the
   * child exactly once.
   */
  stop(): Promise<void>
}

/**
 * Creates a one-shot, idempotent stop controller for a launcher child. A
 * child that is undefined, or has already exited or already been signaled,
 * is treated as already stopped — `stop()` resolves immediately without
 * sending a signal.
 * @param child - The process to stop, or undefined if none was ever spawned.
 * @param graceMs - How long to wait for the child's own graceful drain after SIGTERM before escalating to SIGKILL.
 * @returns A controller whose `stop()` performs the SIGTERM/SIGKILL sequence at most once.
 */
export function createChildStopper(child: ChildProcessLike | undefined, graceMs: number): ChildStopper {
  let stopping: Promise<void> | undefined
  return {
    stop(): Promise<void> {
      if (stopping !== undefined) return stopping
      if (child === undefined || child.exitCode !== null || child.signalCode !== null) {
        stopping = Promise.resolve()
        return stopping
      }
      stopping = new Promise((resolve) => {
        const forceKill = setTimeout(() => { child.kill('SIGKILL') }, graceMs)
        child.once('exit', () => { clearTimeout(forceKill); resolve() })
        child.kill('SIGTERM')
      })
      return stopping
    },
  }
}

/**
 * Whether a navigation or window-open target shares the shell window's own
 * loaded origin (the local `dsh web` server) rather than pointing elsewhere.
 * An unparseable target is never same-origin.
 * @param targetUrl - URL a `will-navigate` or `setWindowOpenHandler` call is requesting.
 * @param loadedUrl - The shell window's own loaded URL, as returned by {@link waitForReadyUrl}.
 * @returns Whether both URLs share a scheme+host+port origin.
 */
export function isSameOrigin(targetUrl: string, loadedUrl: string): boolean {
  try {
    return new URL(targetUrl).origin === new URL(loadedUrl).origin
  } catch {
    return false
  }
}

/**
 * Whether a URL taken from page content may be handed to the OS via
 * `shell.openExternal`. Only `http:` and `https:` qualify: `openExternal`
 * hands any other scheme to whatever the OS has registered for it, so a
 * `file:`, `smb:`, or custom-scheme target turns a link in rendered
 * agent/model output into a local file read, a remote share mount, or a
 * third-party app launch. An unparseable URL is never safe.
 * @param url - Navigation or window-open target from the loaded page.
 * @returns Whether the URL is an `http(s)` URL safe to open in the OS browser.
 */
export function isSafeExternalUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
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
