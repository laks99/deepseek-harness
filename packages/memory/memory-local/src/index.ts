/**
 * `LocalMemoryStore`: the host-filesystem implementation of the
 * `@deepseek-ai/dsh-memory` seam. Keeps each workspace's memory files in an
 * owner-private directory below `DSH_HOME`, named by the canonical workspace
 * path's digest, and replaces each file through a locked atomic write (see
 * `./store.ts`).
 *
 * @module @deepseek-ai/dsh-memory-local
 */

import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MEMORY_INDEX_NAME, MemoryStore } from '@deepseek-ai/dsh-memory'
import type { MemoryEntry, MemoryRoot } from '@deepseek-ai/dsh-memory'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { listMemoryFiles, readMemoryFile, workspaceMemoryDir, writeMemoryFile } from './store.ts'

export { listMemoryFiles, readMemoryFile, workspaceMemoryDir, writeMemoryFile } from './store.ts'

/** Default maximum UTF-8 bytes accepted for one memory file. */
export const DEFAULT_MAX_MEMORY_FILE_BYTES = 64 * 1024

/** Local memory backend configuration. */
export interface Config {
  /** Explicit harness home; omitted follows `DSH_HOME`, then `~/.dsh`. */
  dshHome?: string
  /** Maximum UTF-8 bytes accepted for one memory file's content. */
  maxMemoryFileBytes?: number
}

/**
 * Per-workspace local memory backend. Every workspace owns one 0700 directory
 * below `<DSH_HOME>/memory`, holding one 0600 file per memory note; a
 * predictable world-readable location would let other local users read what an
 * agent recorded about a project, or plant a file the next session would load
 * as its own memory.
 */
export class LocalMemoryStore extends MemoryStore {
  static Config: z<Config> = z.object({
    dshHome: z.string(),
    maxMemoryFileBytes: z.number().step(1).min(1).default(DEFAULT_MAX_MEMORY_FILE_BYTES),
  })

  /** Absolute storage root holding one directory per workspace. */
  readonly memoryRoot: string

  /** Resolved cap on one memory file's UTF-8 byte length. */
  readonly maxMemoryFileBytes: number

  /**
   * @param ctx - Cordis context that owns the service.
   * @param config - harness home and the per-file size cap.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx)
    this.memoryRoot = resolve(join(resolveDshHome(config.dshHome), 'memory'))
    this.maxMemoryFileBytes = config.maxMemoryFileBytes ?? DEFAULT_MAX_MEMORY_FILE_BYTES
  }

  root(cwd: string): MemoryRoot {
    const dir = workspaceMemoryDir(this.memoryRoot, cwd)
    const cap = this.maxMemoryFileBytes
    return {
      indexPath: join(dir, MEMORY_INDEX_NAME),
      read: (name: string): Promise<string | undefined> => readMemoryFile(dir, name),
      write: async (name: string, text: string): Promise<void> => {
        await writeMemoryFile(dir, name, text, cap)
      },
      list: (): Promise<MemoryEntry[]> => listMemoryFiles(dir),
    }
  }
}

export default LocalMemoryStore
