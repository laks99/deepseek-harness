import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { MenuItemConstructorOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { dshSpawnArgs, menuTemplate, parseWebUrlLine, REPO_ROOT, windowOptions } from '../src/launch.ts'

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
