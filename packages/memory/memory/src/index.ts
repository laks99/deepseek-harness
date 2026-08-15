/**
 * Service Definition for the memory capability seam (`ctx.memoryStore`): an
 * abstract service defining WHAT a memory backend does — keep a workspace's
 * durable notes so a later session starts knowing what an earlier one learned
 * — without saying HOW. Implementations subclass {@link MemoryStore} and
 * register as the `memoryStore` service; `@deepseek-ai/dsh-memory-local`
 * (owner-private files below `DSH_HOME`) is the first, and a synced or remote
 * note store is the anticipated second, which is why the Service Definition
 * ships as its own package.
 *
 * The seam owns the memory-file naming rules, the always-loaded index name,
 * and the `memory/written` log event. It owns NO byte cap (a backend's
 * configured limit), NO retention policy, and NO decision about what reaches a
 * model: a Consumer decides when memory is read, written, or injected.
 *
 * @module @deepseek-ai/dsh-memory
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { MemoryRoot, MemoryWrittenEventData } from './types.ts'

export { MemoryError } from './error.ts'
export type { MemoryErrorCode } from './error.ts'
export {
  MEMORY_INDEX_NAME,
  MEMORY_NAME_PATTERN,
  caseCollision,
  ensureMemoryName,
  isMemoryName,
} from './names.ts'
export type { MemoryEntry, MemoryRoot, MemoryWrittenEventData } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    memoryStore: MemoryStore
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * One memory file's content was replaced — log-only audit (like
     * `permission/preset`; NOT a surface event, carries no `surfaceOp`),
     * appended once per successful write and marked ignorable because losing
     * it cannot change how the rest of the log reconstructs. The content
     * itself stays in the store, so replaying the log never re-admits memory
     * bytes into the model transcript; the digest is what lets a reader tell
     * whether a later session read back the same content this write stored.
     * @param data - the file's name, the written content's UTF-8 byte length, and its SHA-256 digest.
     */
    'memory/written': MemoryWrittenEventData
  }
}

/**
 * Abstract memory storage service. Subclass, implement {@link root}, then load
 * the subclass as a plugin — it registers as `ctx.memoryStore` (one
 * implementation per context; loading a second throws, cordis' standard
 * duplicate-service behavior).
 *
 * Semantics every implementation must honor:
 * - {@link root} is total and performs no durable write: naming a workspace
 *   that has never stored a memory yields a root whose `list` is empty and
 *   whose `read` answers `undefined`.
 * - Two calls naming the same directory — by any spelling that resolves to it
 *   — yield roots over the same stored files, and two calls naming different
 *   directories never do. Memory does not cross workspaces.
 * - `write` replaces the named file's content in FULL and publishes it
 *   atomically: a failed write leaves the previous content readable, and a
 *   concurrent reader observes either the old or the new content, never a
 *   partial one.
 * - Every name entering `read`, `write`, or a listing is validated with
 *   {@link ensureMemoryName} BEFORE it is joined onto any storage location.
 */
export abstract class MemoryStore extends Service {
  constructor(ctx: Context) {
    super(ctx, 'memoryStore')
  }

  /**
   * The memory files belonging to one workspace.
   * @param cwd - the workspace directory whose memory is wanted; implementations canonicalize it.
   * @returns that workspace's root; distinct spellings of one directory share a root.
   */
  abstract root(cwd: string): MemoryRoot
}

export default MemoryStore
