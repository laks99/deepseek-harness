/**
 * Electron main-process lifecycle for the `dsh web` dev shell: enforce a
 * single instance, spawn the repository's own source launcher, open a
 * `BrowserWindow` at its printed URL, and manage the child process through
 * shutdown. Decision-shaped logic (URL parsing, spawn argument resolution,
 * window and menu configuration) lives in `src/launch.ts` and is unit
 * tested there; this file only wires Electron's lifecycle events to those
 * pure helpers, so it carries no test coverage of its own — see
 * `apps/electron/README.md`'s testing note.
 * @module @deepseek-ai/dsh-app-electron/main
 */
import type { ChildProcessByStdio } from 'node:child_process'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { app, BrowserWindow, dialog, Menu, shell } from 'electron'
import { dshSpawnArgs, menuTemplate, parseWebUrlLine, REPO_ROOT, windowOptions } from './src/launch.ts'

/** The launcher child's process type for `stdio: ['ignore', 'pipe', 'pipe']` — no stdin, piped stdout/stderr. */
type LauncherProcess = ChildProcessByStdio<null, Readable, Readable>

/** How long to wait for the launcher's `dsh web: <url>` readiness line before giving up. */
const READY_TIMEOUT_MS = 30_000
/** Grace period for the launcher's documented graceful drain (SIGTERM) before escalating to SIGKILL. */
const SHUTDOWN_GRACE_MS = 5_000

/**
 * Waits for the child's stdout to print a `dsh web` readiness line, buffering
 * partial chunks across a line boundary.
 * @param child - The spawned launcher process.
 * @returns The URL parsed from the readiness line.
 * @throws If the child exits, errors, or does not become ready within {@link READY_TIMEOUT_MS}.
 */
function waitForReadyUrl(child: LauncherProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffered = ''
    const timer = setTimeout(() => {
      reject(new Error(`dsh web did not print its ready line within ${String(READY_TIMEOUT_MS)}ms`))
    }, READY_TIMEOUT_MS)
    const onData = (chunk: Buffer): void => {
      buffered += chunk.toString()
      const lines = buffered.split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        const url = parseWebUrlLine(line)
        if (url !== undefined) {
          clearTimeout(timer)
          settle()
          resolve(url)
          return
        }
      }
    }
    const onExit = (code: number | null): void => {
      clearTimeout(timer)
      settle()
      reject(new Error(`dsh web exited before printing its ready line (code ${String(code)})`))
    }
    const onError = (error: Error): void => {
      clearTimeout(timer)
      settle()
      reject(error)
    }
    const settle = (): void => {
      child.stdout.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
    }
    child.stdout.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  let mainWindow: BrowserWindow | undefined
  let child: LauncherProcess | undefined
  let stopping: Promise<void> | undefined

  /** Opens the harness's on-disk configuration/profile directory in the OS file manager. */
  function openConfig(): void {
    void shell.openPath(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  }

  /**
   * SIGTERMs the launcher child and waits up to {@link SHUTDOWN_GRACE_MS} for
   * its documented graceful drain, escalating to SIGKILL after. Idempotent —
   * concurrent and repeated calls (window-all-closed followed by
   * before-quit) join the same in-flight stop.
   */
  function stopChild(): Promise<void> {
    if (stopping !== undefined) return stopping
    const dying = child
    if (dying === undefined || dying.exitCode !== null || dying.signalCode !== null) {
      stopping = Promise.resolve()
      return stopping
    }
    stopping = new Promise((resolve) => {
      const forceKill = setTimeout(() => { dying.kill('SIGKILL') }, SHUTDOWN_GRACE_MS)
      dying.once('exit', () => { clearTimeout(forceKill); resolve() })
      dying.kill('SIGTERM')
    })
    return stopping
  }

  async function boot(): Promise<void> {
    const { command, args } = dshSpawnArgs()
    const proc = spawn(command, args, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] as const })
    child = proc
    proc.stderr.on('data', (chunk: Buffer) => { console.error(chunk.toString()) })

    let readyUrl: string
    try {
      readyUrl = await waitForReadyUrl(proc)
    } catch (error) {
      // A quit requested during boot (stopChild already in flight) SIGTERMs
      // this same child, which surfaces here as a rejection; that is the
      // shutdown already in progress, not a boot failure, so it gets no dialog.
      if (stopping !== undefined) return
      dialog.showErrorBox('DeepSeek Harness failed to start', error instanceof Error ? error.message : String(error))
      app.quit()
      return
    }

    proc.on('exit', (code) => {
      if (stopping !== undefined) return
      dialog.showErrorBox('DeepSeek Harness stopped unexpectedly', `The web server exited with code ${String(code)}.`)
      app.quit()
    })

    const window = new BrowserWindow(windowOptions())
    mainWindow = window
    window.once('closed', () => { mainWindow = undefined })
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(app.name, {
      reload: () => { window.webContents.reload() },
      openConfig,
    })))
    await window.loadURL(readyUrl)
  }

  app.on('second-instance', () => {
    if (mainWindow === undefined) return
    mainWindow.restore()
    mainWindow.focus()
  })

  // A single-window dev shell has nothing left to do once its one window
  // closes; unlike a document-based app, there is no empty-state to persist
  // in the dock for.
  app.on('window-all-closed', () => { app.quit() })

  // Cancel the default quit once to run the launcher's graceful-drain window
  // first (child_process does not propagate signals to an orphan on parent
  // exit), then let the repeat call through.
  let quitReady = false
  app.on('before-quit', (event) => {
    if (quitReady) return
    event.preventDefault()
    void stopChild().then(() => {
      quitReady = true
      app.quit()
    })
  })

  void app.whenReady().then(boot).catch((error: unknown) => {
    console.error('dsh electron shell: fatal error during boot', error)
    app.quit()
  })
}
