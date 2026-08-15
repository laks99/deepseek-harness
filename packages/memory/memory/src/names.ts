/**
 * The memory-file naming rules every implementation enforces, and the
 * always-loaded index name. Kept in the Service Definition because a name
 * crosses the seam in both directions — a model writes one, a backend joins
 * it onto a storage root — so one home for the rule keeps a remote backend
 * from admitting a spelling the local one refuses.
 *
 * @module @deepseek-ai/dsh-memory/names
 */

import { MemoryError } from './error.ts'

/**
 * The one memory file loaded on every request: a short index that names the
 * topic files and says what each holds. Its content is the model's own, so the
 * seam fixes only the name.
 */
export const MEMORY_INDEX_NAME = 'MEMORY.md'

/**
 * The only memory-file spelling any implementation accepts. Every accepted
 * name is one path component of ASCII letters, digits, `_`, and `-` followed
 * by `.md`: no separator, dot-segment, drive letter, NUL, whitespace, or
 * non-ASCII character can appear, so a name that passes can never traverse out
 * of a workspace root, name a dotted control entry, or spell one note two ways
 * under Unicode normalization.
 */
export const MEMORY_NAME_PATTERN = /^[A-Za-z0-9_-]+\.md$/

/**
 * Whether a caller-supplied name is one this seam accepts.
 * @param name - the name a model, tool, or stored entry supplied.
 * @returns true when the name matches {@link MEMORY_NAME_PATTERN}.
 */
export function isMemoryName(name: string): boolean {
  return MEMORY_NAME_PATTERN.test(name)
}

/**
 * Accept only a name safe to join onto a storage root. Every implementation
 * calls this BEFORE building a path, so a refused name never reaches the
 * filesystem at all.
 * @param name - the name a model, tool, or stored entry supplied.
 * @returns the same name once its spelling is proved safe.
 * @throws an `INVALID_MEMORY_NAME` {@link MemoryError} naming the accepted
 *   pattern, so a caller can correct the spelling from the refusal alone.
 */
export function ensureMemoryName(name: string): string {
  if (!isMemoryName(name)) {
    throw new MemoryError(
      `Memory name ${JSON.stringify(name)} is not accepted; names must match ${MEMORY_NAME_PATTERN.source}.`,
      'INVALID_MEMORY_NAME',
    )
  }
  return name
}

/**
 * Find the stored entry a new name would alias.
 *
 * Memory names are case-sensitive logically — `Deploy.md` and `deploy.md` are
 * two notes — but must not collide physically: on a case-insensitive
 * filesystem the second write would silently replace the first, and the same
 * store read on a case-sensitive host would then hold two notes where the
 * writer believed it kept one. Rejecting the aliasing write keeps both hosts
 * agreeing on what is stored. A byte-identical name is a rewrite of that
 * entry, not a collision.
 *
 * @param name - the name about to be written.
 * @param stored - the names already stored under the same root.
 * @returns the colliding stored name, or undefined when the write is safe.
 */
export function caseCollision(name: string, stored: readonly string[]): string | undefined {
  const folded = name.toLowerCase()
  return stored.find(entry => entry !== name && entry.toLowerCase() === folded)
}
