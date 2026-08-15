/**
 * Electron main-process lifecycle for the `dsh web` dev shell: enforce a
 * single instance, spawn the repository's own source launcher, open a
 * `BrowserWindow` at its printed URL, and manage the child process through
 * shutdown. Decision-shaped logic (URL parsing, spawn argument resolution,
 * waiting for/stopping the child, same-origin and external-URL checks, window
 * and menu configuration) lives in `src/launch.ts` and is unit tested there;
 * this file only wires Electron's lifecycle events to those pure helpers, so it
 * carries no test coverage of its own — see `apps/electron/README.md`'s
 * testing note.
 * @module @deepseek-ai/dsh-app-electron/main
 */
import { spawn } from 'node:child_process'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { app, BrowserWindow, dialog, type Event, Menu, shell } from 'electron'
import {
  createChildStopper,
  dshSpawnArgs,
  isSafeExternalUrl,
  isSameOrigin,
  menuTemplate,
  REPO_ROOT,
  waitForReadyUrl,
  windowOptions,
} from './src/launch.ts'

/** How long to wait for the launcher's `dsh web: <url>` readiness line before giving up. */
const READY_TIMEOUT_MS = 30_000
/** Grace period for the launcher's documented graceful drain (SIGTERM) before escalating to SIGKILL. */
const SHUTDOWN_GRACE_MS = 5_000
/**
 * Upper bound on a whole fatal path — the error dialog's time on screen
 * included — before the process force-exits. `dialog.showErrorBox` has no
 * dismissal callback and an open native dialog can defer `app.quit()`
 * indefinitely on macOS, so {@link reportFatal} arms this bound *before*
 * showing the dialog: armed after it, the countdown would not begin until
 * someone dismissed the dialog, which is the case it exists to cover. The
 * fatal reason is also always on stderr, which is what a headless caller
 * actually observes.
 */
const FATAL_EXIT_DEADLINE_MS = 3_000

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  let mainWindow: BrowserWindow | undefined
  let pendingFocus = false
  let stopper: ReturnType<typeof createChildStopper> | undefined
  // Set the instant any shutdown starts (quit request or fatal report), and
  // checked by the boot-failure and post-boot-exit paths: a child-process
  // rejection/exit that happens BECAUSE we are already stopping it is the
  // shutdown already in progress, not a fresh failure, so it reports nothing
  // of its own.
  let quitting = false

  /** Stops the launcher child if one was ever spawned; a no-op otherwise. */
  function stopChild(): Promise<void> {
    quitting = true
    return stopper?.stop() ?? Promise.resolve()
  }

  /** Opens the harness's on-disk configuration/profile directory in the OS file manager. */
  function openConfig(): void {
    void shell.openPath(resolveDshHome())
  }

  /**
   * Hands a target the shell window refuses to load to the OS browser, and
   * drops anything that is not an `http(s)` URL. These targets come from
   * rendered agent/model output: `shell.openExternal` launches whatever the OS
   * has registered for a scheme, so an unfiltered `file:`/`smb:`/custom-scheme
   * link would reach the OS instead of being refused.
   * @param url - Navigation or window-open target from the loaded page.
   */
  function openExternal(url: string): void {
    if (!isSafeExternalUrl(url)) {
      console.error(`dsh electron shell: refused to open ${url} — only http and https targets open externally`)
      return
    }
    void shell.openExternal(url)
  }

  /**
   * Reports a fatal, unrecoverable failure on stderr — unconditionally, so a
   * headless caller sees the reason even when no dialog is ever dismissed —
   * and via a native dialog for interactive use, stops the launcher child if
   * one is still running, then force-exits. Uses `app.exit()`, never
   * `app.quit()`: an unresolved dialog must never leave the process hung.
   *
   * Order is load-bearing. The {@link FATAL_EXIT_DEADLINE_MS} deadline is armed
   * and the child's drain is started before `dialog.showErrorBox`, which blocks
   * until dismissed: doing either afterwards would leave the process unbounded
   * and the launcher child running for as long as the dialog stood unattended.
   * @param title - Dialog title and stderr label.
   * @param message - Human-readable failure reason.
   */
  function reportFatal(title: string, message: string): void {
    console.error(`dsh electron shell: ${title}: ${message}`)
    setTimeout(() => { app.exit(1) }, FATAL_EXIT_DEADLINE_MS)
    void stopChild().finally(() => { app.exit(1) })
    dialog.showErrorBox(title, message)
  }

  async function boot(): Promise<void> {
    const { command, args } = dshSpawnArgs()
    const proc = spawn(command, args, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] as const })
    stopper = createChildStopper(proc, SHUTDOWN_GRACE_MS)
    proc.stderr.on('data', (chunk: Buffer) => { console.error(chunk.toString()) })

    let readyUrl: string
    try {
      readyUrl = await waitForReadyUrl(proc, READY_TIMEOUT_MS)
    } catch (error) {
      if (quitting) return
      reportFatal('DeepSeek Harness failed to start', error instanceof Error ? error.message : String(error))
      return
    }
    console.log(`dsh electron shell: launcher ready at ${readyUrl}`)
    // waitForReadyUrl removed its own stdout listener on settling, leaving the
    // pipe unread; forward the rest the same way stderr is already forwarded.
    proc.stdout.on('data', (chunk: Buffer) => { console.log(chunk.toString()) })

    proc.on('exit', (code) => {
      if (quitting) return
      reportFatal('DeepSeek Harness stopped unexpectedly', `The web server exited with code ${String(code)}.`)
    })

    const window = new BrowserWindow(windowOptions())
    mainWindow = window
    window.once('closed', () => { mainWindow = undefined })

    // Rendered agent/model output is not fully trusted content: deny popups
    // (open them in the OS browser instead) and keep top-level navigation on
    // the loaded dsh web origin, sending anything else to the OS browser too.
    window.webContents.setWindowOpenHandler((details) => {
      openExternal(details.url)
      return { action: 'deny' }
    })
    // will-redirect carries the same guard as will-navigate: a same-origin
    // navigation that answers with a cross-origin redirect never fires
    // will-navigate again, so guarding only the latter leaves the redirect
    // target loading inside the shell window.
    const guardNavigation = (event: Event, url: string): void => {
      if (isSameOrigin(url, readyUrl)) return
      event.preventDefault()
      openExternal(url)
    }
    window.webContents.on('will-navigate', guardNavigation)
    window.webContents.on('will-redirect', guardNavigation)
    // The shell window needs no camera, microphone, geolocation, or
    // notification access, so its session grants none: Electron's default is to
    // approve every request the page makes.
    window.webContents.session.setPermissionRequestHandler((_contents, permission, callback) => {
      console.error(`dsh electron shell: denied a ${permission} permission request`)
      callback(false)
    })

    if (pendingFocus) {
      pendingFocus = false
      window.focus()
    }

    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(app.name, {
      reload: () => { window.webContents.reload() },
      openConfig,
    })))
    await window.loadURL(readyUrl)
  }

  // Node's default disposition for SIGTERM/SIGINT is immediate termination,
  // which would bypass before-quit entirely and orphan the launcher child
  // (child_process does not propagate signals to an orphan on parent exit).
  // Routing both through app.quit() keeps a process-level stop (a supervisor,
  // `pkill`, or a terminal Ctrl+C) on the same graceful-drain path as the
  // window/menu-driven quit — matching the CLI's own SIGINT/SIGTERM handling
  // (apps/cli/reference/README.md).
  process.on('SIGTERM', () => { app.quit() })
  process.on('SIGINT', () => { app.quit() })

  app.on('second-instance', () => {
    if (mainWindow === undefined) {
      // Still booting: no window to focus yet. Bring the app forward now and
      // focus the window itself as soon as boot() creates one, so "a second
      // launch focuses the window" holds for the whole multi-second boot
      // window, not only after it succeeds.
      pendingFocus = true
      app.focus({ steal: true })
      return
    }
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
    // Same guard as boot()'s own failure paths: a quit requested mid-boot
    // SIGTERMs the launcher child, which rejects the pending loadURL, and a
    // clean quit must not end in an error dialog and a non-zero exit.
    if (quitting) return
    reportFatal('DeepSeek Harness crashed during startup', error instanceof Error ? error.message : String(error))
  })
}
