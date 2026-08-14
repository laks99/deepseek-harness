import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { MEMORY_INDEX_NAME } from '@deepseek-ai/dsh-memory'
import { afterEach, describe, expect, it } from 'vitest'
import LocalMemoryStore, { DEFAULT_MAX_MEMORY_FILE_BYTES } from '@deepseek-ai/dsh-memory-local'

const temps: string[] = []

async function temp(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

async function home(): Promise<string> {
  return temp('dsh-memory-service-')
}

afterEach(async () => {
  await Promise.all(temps.map(dir => rm(dir, { recursive: true, force: true })))
  temps.length = 0
})

describe('LocalMemoryStore', () => {
  it('registers as ctx.memoryStore and withdraws when its plugin is disposed', async () => {
    const ctx = new Context()
    const fork = await ctx.plugin(LocalMemoryStore, { dshHome: await home() })

    expect(ctx.get('memoryStore')).toBeInstanceOf(LocalMemoryStore)
    await fork.dispose()
    expect(ctx.get('memoryStore')).toBeUndefined()
  })

  it('roots memory below the configured harness home and applies the default cap', async () => {
    const ctx = new Context()
    const dshHome = await home()
    await ctx.plugin(LocalMemoryStore, { dshHome })
    const store = ctx.memoryStore as LocalMemoryStore

    expect(store.memoryRoot).toBe(join(dshHome, 'memory'))
    expect(store.maxMemoryFileBytes).toBe(DEFAULT_MAX_MEMORY_FILE_BYTES)
  })

  it('falls back to the default cap for a direct construction that supplies none', async () => {
    // The Loader path never reaches this fallback, because the schema fills the
    // field; a caller constructing the service itself still gets the default.
    const ctx = new Context()
    const store = new LocalMemoryStore(ctx, { dshHome: await home() })

    expect(store.maxMemoryFileBytes).toBe(DEFAULT_MAX_MEMORY_FILE_BYTES)
  })

  it('honors a configured per-file cap', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalMemoryStore, { dshHome: await home(), maxMemoryFileBytes: 16 })
    const root = ctx.memoryStore.root(process.cwd())

    await expect(root.write('deploy.md', 'x'.repeat(17))).rejects.toMatchObject({ code: 'MEMORY_TOO_LARGE' })
    await expect(root.write('deploy.md', 'x'.repeat(16))).resolves.toBeUndefined()
  })

  it('refuses a non-positive or fractional cap when the plugin loads, not at the first write', async () => {
    const ctx = new Context()
    const dshHome = await home()

    await expect(ctx.plugin(LocalMemoryStore, { dshHome, maxMemoryFileBytes: 0 })).rejects.toThrow()
    await expect(ctx.plugin(LocalMemoryStore, { dshHome, maxMemoryFileBytes: 1.5 })).rejects.toThrow()
  })

  it('names the workspace index without touching the filesystem, and round-trips through the root', async () => {
    const ctx = new Context()
    const dshHome = await home()
    const workspace = await temp('dsh-memory-ws-')
    await ctx.plugin(LocalMemoryStore, { dshHome })
    const root = ctx.memoryStore.root(workspace)

    expect(root.indexPath.startsWith(join(dshHome, 'memory'))).toBe(true)
    expect(root.indexPath.endsWith(MEMORY_INDEX_NAME)).toBe(true)
    expect(await root.list()).toEqual([])
    expect(await root.read(MEMORY_INDEX_NAME)).toBeUndefined()

    await root.write(MEMORY_INDEX_NAME, '# Index\n')

    expect(await root.read(MEMORY_INDEX_NAME)).toBe('# Index\n')
    expect(await root.list()).toEqual([{ name: MEMORY_INDEX_NAME, bytes: 8 }])
  })

  it('keeps one workspace memory unreachable from another', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalMemoryStore, { dshHome: await home() })
    const first = ctx.memoryStore.root(await temp('dsh-memory-one-'))
    const second = ctx.memoryStore.root(await temp('dsh-memory-two-'))

    await first.write(MEMORY_INDEX_NAME, 'first\n')

    expect(await second.read(MEMORY_INDEX_NAME)).toBeUndefined()
    expect(await second.list()).toEqual([])
    expect(first.indexPath).not.toBe(second.indexPath)
  })
})
