import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { MenuItemConstructorOptions } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChildProcessLike } from '../src/launch.ts'
import {
  createChildStopper,
  dshSpawnArgs,
  isSafeExternalUrl,
  isSameOrigin,
  menuTemplate,
  parseWebUrlLine,
  REPO_ROOT,
  waitForReadyUrl,
  windowOptions,
} from '../src/launch.ts'

/** In-memory {@link ChildProcessLike} double: no real process, manually triggered events. */
class FakeChildProcess implements ChildProcessLike {
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly signals: NodeJS.Signals[] = []
  private dataListeners: ((chunk: Buffer) => void)[] = []
  private exitListeners: ((code: number | null) => void)[] = []
  private errorListeners: ((error: Error) => void)[] = []

  readonly stdout = {
    on: (_event: 'data', listener: (chunk: Buffer) => void): void => { this.dataListeners.push(listener) },
    off: (_event: 'data', listener: (chunk: Buffer) => void): void => {
      this.dataListeners = this.dataListeners.filter(candidate => candidate !== listener)
    },
  }

  once(event: 'exit', listener: (code: number | null) => void): void
  once(event: 'error', listener: (error: Error) => void): void
  once(event: 'exit' | 'error', listener: ((code: number | null) => void) | ((error: Error) => void)): void {
    if (event === 'exit') this.exitListeners.push(listener as (code: number | null) => void)
    else this.errorListeners.push(listener as (error: Error) => void)
  }

  off(event: 'exit', listener: (code: number | null) => void): void
  off(event: 'error', listener: (error: Error) => void): void
  off(event: 'exit' | 'error', listener: ((code: number | null) => void) | ((error: Error) => void)): void {
    if (event === 'exit') this.exitListeners = this.exitListeners.filter(candidate => candidate !== listener)
    else this.errorListeners = this.errorListeners.filter(candidate => candidate !== listener)
  }

  kill(signal: NodeJS.Signals): void {
    this.signals.push(signal)
  }

  emitData(text: string): void {
    for (const listener of [...this.dataListeners]) listener(Buffer.from(text))
  }

  emitExit(code: number | null): void {
    this.exitCode = code
    for (const listener of [...this.exitListeners]) listener(code)
  }

  emitError(error: Error): void {
    for (const listener of [...this.errorListeners]) listener(error)
  }

  get dataListenerCount(): number { return this.dataListeners.length }
  get exitListenerCount(): number { return this.exitListeners.length }
  get errorListenerCount(): number { return this.errorListeners.length }
}

describe('parseWebUrlLine', () => {
  it('extracts the URL from a plain readiness line', () => {
    expect(parseWebUrlLine('dsh web: http://127.0.0.1:54213')).toBe('http://127.0.0.1:54213')
  })

  it('extracts only the primary URL when the LAN suffix is present', () => {
    expect(parseWebUrlLine('dsh web: http://127.0.0.1:54213 (LAN: http://192.168.1.20:54213)'))
      .toBe('http://127.0.0.1:54213')
  })

  it.each<[string, string]>([
    ['empty string', ''],
    ['unrelated log line', 'Listening for connections...'],
    ['the prefix with nothing after it', 'dsh web: '],
    ['the prefix not at the start of the line', '[child] dsh web: http://127.0.0.1:3000'],
    ['the prefix followed by a non-URL value', 'dsh web: not-a-url'],
  ])('returns undefined for garbage input (%s)', (_description, line) => {
    expect(parseWebUrlLine(line)).toBeUndefined()
  })
})

describe('waitForReadyUrl', () => {
  afterEach(() => { vi.useRealTimers() })

  it('resolves with the URL from a single chunk, and removes all its listeners', async () => {
    const child = new FakeChildProcess()
    const pending = waitForReadyUrl(child, 30_000)
    child.emitData('dsh web: http://127.0.0.1:4000\n')
    await expect(pending).resolves.toBe('http://127.0.0.1:4000')
    expect(child.dataListenerCount).toBe(0)
    expect(child.exitListenerCount).toBe(0)
    expect(child.errorListenerCount).toBe(0)
  })

  it('resolves when the readiness line straddles two stdout chunks', async () => {
    const child = new FakeChildProcess()
    const pending = waitForReadyUrl(child, 30_000)
    child.emitData('dsh we')
    child.emitData('b: http://127.0.0.1:4000\n')
    await expect(pending).resolves.toBe('http://127.0.0.1:4000')
  })

  it('skips unrelated lines that arrive before the readiness line', async () => {
    const child = new FakeChildProcess()
    const pending = waitForReadyUrl(child, 30_000)
    child.emitData('Loader: composing bundles\nSome other startup log line\ndsh web: http://127.0.0.1:4000\n')
    await expect(pending).resolves.toBe('http://127.0.0.1:4000')
  })

  it('rejects naming the exit code when the child exits before printing a ready line', async () => {
    const child = new FakeChildProcess()
    const pending = waitForReadyUrl(child, 30_000)
    child.emitExit(7)
    await expect(pending).rejects.toThrow('code 7')
  })

  it('rejects with the underlying error on a spawn/runtime error event', async () => {
    const child = new FakeChildProcess()
    const pending = waitForReadyUrl(child, 30_000)
    const spawnError = new Error('ENOENT: node not found')
    child.emitError(spawnError)
    await expect(pending).rejects.toBe(spawnError)
  })

  it('rejects on timeout and removes every listener it attached (no leak onto the still-running child)', async () => {
    vi.useFakeTimers()
    const child = new FakeChildProcess()
    const pending = waitForReadyUrl(child, 30_000)
    expect(child.dataListenerCount).toBe(1)
    expect(child.exitListenerCount).toBe(1)
    expect(child.errorListenerCount).toBe(1)
    const assertion = expect(pending).rejects.toThrow('30000ms')
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
    expect(child.dataListenerCount).toBe(0)
    expect(child.exitListenerCount).toBe(0)
    expect(child.errorListenerCount).toBe(0)
  })
})

describe('createChildStopper', () => {
  afterEach(() => { vi.useRealTimers() })

  it('resolves immediately without signaling when there is no child', async () => {
    const stopper = createChildStopper(undefined, 5_000)
    await expect(stopper.stop()).resolves.toBeUndefined()
  })

  it('resolves immediately without signaling a child that has already exited', async () => {
    const child = new FakeChildProcess()
    child.emitExit(0)
    const stopper = createChildStopper(child, 5_000)
    await stopper.stop()
    expect(child.signals).toEqual([])
  })

  it('resolves immediately without signaling a child already stopped by a signal', async () => {
    const child = new FakeChildProcess()
    child.signalCode = 'SIGTERM'
    const stopper = createChildStopper(child, 5_000)
    await stopper.stop()
    expect(child.signals).toEqual([])
  })

  it('SIGTERMs a live child and resolves on its own exit, never escalating to SIGKILL', async () => {
    vi.useFakeTimers()
    const child = new FakeChildProcess()
    const stopper = createChildStopper(child, 5_000)
    const pending = stopper.stop()
    expect(child.signals).toEqual(['SIGTERM'])
    child.emitExit(0)
    await pending
    await vi.advanceTimersByTimeAsync(5_000)
    expect(child.signals).toEqual(['SIGTERM'])
  })

  it('escalates to SIGKILL when the child outlives the grace period', async () => {
    vi.useFakeTimers()
    const child = new FakeChildProcess()
    const stopper = createChildStopper(child, 5_000)
    const pending = stopper.stop()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL'])
    child.emitExit(null)
    await pending
  })

  it('joins the same in-flight stop under concurrent triggers, signaling exactly once', async () => {
    const child = new FakeChildProcess()
    const stopper = createChildStopper(child, 5_000)
    const first = stopper.stop()
    const second = stopper.stop()
    expect(first).toBe(second)
    child.emitExit(0)
    await Promise.all([first, second])
    expect(child.signals).toEqual(['SIGTERM'])
  })

  it('returns the already-settled stop on a repeated call after the child is gone', async () => {
    const child = new FakeChildProcess()
    const stopper = createChildStopper(child, 5_000)
    const first = stopper.stop()
    child.emitExit(0)
    await first
    await stopper.stop()
    expect(child.signals).toEqual(['SIGTERM'])
  })
})

describe('isSameOrigin', () => {
  it('is true for two URLs sharing scheme, host, and port', () => {
    expect(isSameOrigin('http://127.0.0.1:4000/session/abc', 'http://127.0.0.1:4000/')).toBe(true)
  })

  it('is false for a different port', () => {
    expect(isSameOrigin('http://127.0.0.1:4001/', 'http://127.0.0.1:4000/')).toBe(false)
  })

  it('is false for a different host', () => {
    expect(isSameOrigin('http://evil.example/', 'http://127.0.0.1:4000/')).toBe(false)
  })

  it('is false for a different scheme', () => {
    expect(isSameOrigin('https://127.0.0.1:4000/', 'http://127.0.0.1:4000/')).toBe(false)
  })

  it('is false when the target does not parse as a URL', () => {
    expect(isSameOrigin('not-a-url', 'http://127.0.0.1:4000/')).toBe(false)
  })

  it('is false when the loaded URL does not parse as a URL', () => {
    expect(isSameOrigin('http://127.0.0.1:4000/', 'not-a-url')).toBe(false)
  })
})

describe('isSafeExternalUrl', () => {
  it.each([
    ['http://example.com/docs', true],
    ['https://example.com/docs', true],
    ['HTTPS://EXAMPLE.COM/', true],
    // Handing any of these to the OS opens a local file, mounts a remote share,
    // or launches whatever app claims the scheme — all from page content.
    ['file:///etc/passwd', false],
    ['smb://attacker.example/share', false],
    ['x-deepseek-evil://run?cmd=rm', false],
    ['javascript:alert(1)', false],
    ['not a url at all', false],
    ['', false],
  ])('%s -> %s', (url, expected) => {
    expect(isSafeExternalUrl(url)).toBe(expected)
  })
})

describe('REPO_ROOT', () => {
  it("resolves to this checkout's root, not just any ancestor directory", () => {
    expect(isAbsolute(REPO_ROOT)).toBe(true)
    const manifestPath = join(REPO_ROOT, 'package.json')
    expect(existsSync(manifestPath)).toBe(true)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name: string }
    expect(manifest.name).toBe('@deepseek-ai/dsh-root')
  })
})

describe('dshSpawnArgs', () => {
  it('runs node with tsx/esm registered, forwarding to the web app with an OS-assigned port', () => {
    const { command, args } = dshSpawnArgs()
    expect(command).toBe('node')
    expect(args[0]).toBe('--import')
    expect(args[1]).toBe('tsx/esm')
    expect(args.slice(3)).toEqual(['web', '--port', '0'])
  })

  it('resolves the launcher script to the real bin.ts in this checkout', () => {
    const { args } = dshSpawnArgs()
    const scriptPath = args[2]
    expect(scriptPath).toBe(join(REPO_ROOT, 'apps/cli/src/bin.ts'))
    expect(existsSync(scriptPath!)).toBe(true)
  })
})

describe('windowOptions', () => {
  it('sizes the dev window 1280x800 with the inset traffic-light title bar', () => {
    const options = windowOptions()
    expect(options.width).toBe(1280)
    expect(options.height).toBe(800)
    expect(options.titleBarStyle).toBe('hiddenInset')
  })

  it('locks down exactly the three security-relevant webPreferences', () => {
    expect(windowOptions().webPreferences).toEqual({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    })
  })
})

describe('menuTemplate', () => {
  function build(): { template: MenuItemConstructorOptions[]; reload: () => void; openConfig: () => void } {
    const reload = vi.fn()
    const openConfig = vi.fn()
    return { template: menuTemplate('DeepSeek Harness', { reload, openConfig }), reload, openConfig }
  }

  function submenuOf(template: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions[] {
    const item = template.find(entry => entry.label === label)
    expect(Array.isArray(item?.submenu)).toBe(true)
    return item!.submenu as MenuItemConstructorOptions[]
  }

  it('lays out the App, Edit, View, and Window top-level menus in order', () => {
    const { template } = build()
    expect(template.map(item => item.label)).toEqual(['DeepSeek Harness', 'Edit', 'View', 'Window'])
  })

  it('the App menu carries About and Quit, and its Preferences item dispatches to openConfig', () => {
    const { template, openConfig } = build()
    const appMenu = submenuOf(template, 'DeepSeek Harness')
    expect(appMenu.map(item => item.role)).toEqual(expect.arrayContaining(['about', 'quit']))
    const preferences = appMenu.find(item => item.label?.startsWith('Preferences'))
    expect(preferences).toBeDefined()
    ;(preferences!.click as (() => void) | undefined)?.()
    expect(openConfig).toHaveBeenCalledOnce()
  })

  it('the Edit menu carries the standard editing roles', () => {
    const { template } = build()
    const editMenu = submenuOf(template, 'Edit')
    expect(editMenu.map(item => item.role)).toEqual(['undo', 'redo', undefined, 'cut', 'copy', 'paste', 'selectAll'])
  })

  it("the View menu's Reload item dispatches to the reload action, alongside Toggle DevTools", () => {
    const { template, reload } = build()
    const viewMenu = submenuOf(template, 'View')
    const reloadItem = viewMenu.find(item => item.label === 'Reload')
    expect(reloadItem).toBeDefined()
    ;(reloadItem!.click as (() => void) | undefined)?.()
    expect(reload).toHaveBeenCalledOnce()
    expect(viewMenu.map(item => item.role)).toContain('toggleDevTools')
  })

  it('the Window menu carries the standard window roles', () => {
    const { template } = build()
    const windowMenu = submenuOf(template, 'Window')
    expect(windowMenu.map(item => item.role)).toEqual(['minimize', 'zoom', undefined, 'close'])
  })
})
