/**
 * Tests for the memory Service Definition: a minimal concrete subclass registers as
 * `ctx.memoryStore`, a second load throws (duplicate service), and disposal
 * releases the service. Storage behavior belongs to an implementation
 * (`@deepseek-ai/dsh-memory-local`); this suite pins only the seam contract.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MEMORY_INDEX_NAME, MemoryError, MemoryStore, ensureMemoryName } from '@deepseek-ai/dsh-memory'
import type { MemoryEntry, MemoryRoot } from '@deepseek-ai/dsh-memory'

/** Minimal concrete backend: one in-memory file map per workspace. */
class StubStore extends MemoryStore {
  readonly stored = new Map<string, Map<string, string>>()

  root(cwd: string): MemoryRoot {
    const files = this.stored.get(cwd) ?? new Map<string, string>()
    this.stored.set(cwd, files)
    return {
      indexPath: `${cwd}/${MEMORY_INDEX_NAME}`,
      read: async (name: string): Promise<string | undefined> => files.get(ensureMemoryName(name)),
      write: async (name: string, text: string): Promise<void> => { files.set(ensureMemoryName(name), text) },
      list: async (): Promise<MemoryEntry[]> =>
        [...files].map(([name, text]) => ({ name, bytes: Buffer.byteLength(text, 'utf8') })),
    }
  }
}

describe('memory seam', () => {
  it('registers as ctx.memoryStore and round-trips one workspace note', async () => {
    const ctx = new Context()
    await ctx.plugin(StubStore)
    const root = ctx.memoryStore.root('/work/project')

    expect(root.indexPath).toBe(`/work/project/${MEMORY_INDEX_NAME}`)
    expect(await root.read(MEMORY_INDEX_NAME)).toBeUndefined()

    await root.write(MEMORY_INDEX_NAME, '# Index\n')

    expect(await root.read(MEMORY_INDEX_NAME)).toBe('# Index\n')
    expect(await root.list()).toEqual([{ name: MEMORY_INDEX_NAME, bytes: 8 }])
  })

  it('keeps one workspace note out of another workspace root', async () => {
    const ctx = new Context()
    await ctx.plugin(StubStore)

    await ctx.memoryStore.root('/work/one').write('deploy.md', 'one\n')

    expect(await ctx.memoryStore.root('/work/two').read('deploy.md')).toBeUndefined()
  })

  it('refuses an unsafe name through whichever root a caller holds', async () => {
    const ctx = new Context()
    await ctx.plugin(StubStore)
    const root = ctx.memoryStore.root('/work/project')

    await expect(root.read('../escape.md')).rejects.toBeInstanceOf(MemoryError)
    await expect(root.write('../escape.md', 'x')).rejects.toMatchObject({ code: 'INVALID_MEMORY_NAME' })
  })

  it('allows one implementation per context and releases the service on disposal', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(StubStore)

    await expect(ctx.plugin(StubStore).then(() => undefined)).rejects.toThrow()

    await fiber.dispose()
    expect(ctx.get('memoryStore')).toBeUndefined()
  })
})
