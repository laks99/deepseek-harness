/**
 * Cordis-free storage mechanics for the local memory backend: the
 * per-workspace directory derivation, the locked atomic write, and the reads a
 * listing performs. Kept out of the service class (like
 * `dsh-spill-local`'s `store.ts`) so the filesystem behavior is
 * unit-testable without a `ctx`.
 *
 * @module @deepseek-ai/dsh-memory-local/store
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { chmod, mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { MemoryError, caseCollision, ensureMemoryName, isMemoryName } from '@deepseek-ai/dsh-memory'
import type { MemoryEntry } from '@deepseek-ai/dsh-memory'

/**
 * Resolve a workspace directory to the one spelling its memory is keyed by:
 * canonical (symlinks resolved), so a session started through a symlinked
 * checkout reaches the same memory as one started through its target, and a
 * case-insensitive filesystem reports one on-disk casing for both.
 *
 * Node's JavaScript `realpath` lexically collapses `..` before resolving a
 * preceding symlink on some platforms; the native implementation follows the
 * filesystem's component-by-component lookup, which is what `chdir` and every
 * tool operating in the workspace see (the reason
 * `@deepseek-ai/dsh-sandbox`'s root derivation uses it too).
 *
 * A directory that does not exist cannot be canonicalized, so its lexically
 * resolved spelling is used instead: memory keyed to a path nothing has
 * created yet is reachable again the moment the directory appears under the
 * same spelling, and no fallback can silently merge two workspaces, because
 * distinct spellings still produce distinct keys.
 */
function canonicalWorkspace(cwd: string): string {
  try {
    return realpathSync.native(cwd)
  } catch {
    // realpathSync.native failed: the directory (or a prefix) is missing or unreadable.
    return resolve(cwd)
  }
}

/**
 * The directory holding one workspace's memory files.
 *
 * The leaf is the full SHA-256 hex of the canonical workspace path, not the
 * path itself: a workspace path can exceed a filesystem's name length, carry
 * separators, and reveal what a user is working on to anyone who can list the
 * memory root. The digest is not truncated because a collision would silently
 * merge two workspaces' memory, and a 64-character directory name costs
 * nothing.
 *
 * @param root - absolute `DSH_HOME/memory` root.
 * @param cwd - the workspace directory whose memory is wanted.
 * @returns the absolute per-workspace directory; the same for every spelling that resolves to one directory.
 */
export function workspaceMemoryDir(root: string, cwd: string): string {
  return join(root, createHash('sha256').update(canonicalWorkspace(cwd), 'utf8').digest('hex'))
}

/**
 * Create one owner-private directory. `mkdir`'s mode is masked by the process
 * umask and an existing directory keeps whatever mode it had, so the explicit
 * `chmod` is what makes 0700 the store's actual state rather than its request.
 */
async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  await chmod(path, 0o700)
}

/** Every accepted memory file currently stored, by name; empty for a directory that does not exist. */
async function storedNames(dir: string): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new MemoryError('Unable to list stored memory files.', 'MEMORY_READ_FAILED', { cause: error })
  }
  // A name outside the accepted spelling is not this store's file: the writer
  // lock's own `<name>.lock` siblings live here, and a user may have dropped
  // anything else in.
  return entries.filter(entry => entry.isFile() && isMemoryName(entry.name)).map(entry => entry.name)
}

/**
 * Replace one memory file's content in full.
 *
 * The whole cycle — collision check, then publish — runs under the
 * cross-process writer lock for the target file. `DSH_HOME` is shared by every
 * session and process on the machine and one workspace's memory is reachable
 * from all of them, so two unsynchronized writers of one file would each
 * publish a complete body over the other's with no defined order. The lock
 * makes the last writer's content the stored content rather than leaving which
 * one wins to rename timing.
 *
 * The lock also closes the case-collision race on the platform where it
 * matters: a case-insensitive filesystem resolves `Deploy.md.lock` and
 * `deploy.md.lock` to one file, so the two writers serialize and the second
 * sees the first's entry. On a case-sensitive filesystem the two are genuinely
 * separate files that cannot overwrite each other, so the check there only
 * keeps the store readable on both kinds of host.
 *
 * @param dir - absolute per-workspace directory from {@link workspaceMemoryDir}.
 * @param name - the memory file's name, validated before any path is built.
 * @param text - the complete next content.
 * @param maxMemoryFileBytes - resolved cap on one file's UTF-8 byte length.
 * @returns the written content's UTF-8 byte length.
 * @throws a {@link MemoryError} when the name, the aliasing, or the size is refused, or the write fails.
 */
export async function writeMemoryFile(dir: string, name: string, text: string, maxMemoryFileBytes: number): Promise<number> {
  ensureMemoryName(name)
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxMemoryFileBytes) {
    throw new MemoryError(
      `Memory file ${name} is ${String(bytes)} bytes, above the configured maxMemoryFileBytes of ${String(maxMemoryFileBytes)}.`,
      'MEMORY_TOO_LARGE',
    )
  }
  const target = join(dir, name)
  try {
    // The lock is a sibling of the target, so the directory exists before a
    // contender can take it.
    await ensurePrivateDirectory(dir)
    return await withFileLock(target, async () => {
      const collision = caseCollision(name, await storedNames(dir))
      if (collision !== undefined) {
        throw new MemoryError(
          `Memory file ${name} would collide with the stored ${collision}; memory names differ by more than letter case.`,
          'MEMORY_NAME_CONFLICT',
        )
      }
      await writeFileAtomic(target, text, { mode: 0o600, dirMode: 0o700 })
      return bytes
    })
  } catch (cause) {
    if (cause instanceof MemoryError) throw cause
    throw new MemoryError('Unable to store the memory file.', 'MEMORY_WRITE_FAILED', { cause })
  }
}

/**
 * Read one memory file's complete content.
 * @param dir - absolute per-workspace directory from {@link workspaceMemoryDir}.
 * @param name - the memory file's name, validated before any path is built.
 * @returns the content, or undefined when nothing is stored under that name.
 * @throws a {@link MemoryError} when the name is refused or the file cannot be read.
 */
export async function readMemoryFile(dir: string, name: string): Promise<string | undefined> {
  ensureMemoryName(name)
  try {
    return await readFile(join(dir, name), 'utf8')
  } catch (error) {
    // Absence is the ordinary first-session state, not a failure: nothing has
    // written this note yet, and the caller decides what that means.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new MemoryError('Unable to read the memory file.', 'MEMORY_READ_FAILED', { cause: error })
  }
}

/**
 * List one workspace's stored memory files.
 *
 * Ordering is ascending by UTF-16 code unit rather than a collator, so the
 * listing a model reads does not change with the host's locale. Sizes are read
 * per entry, so a file replaced between the directory read and its `stat`
 * reports the newer length — the listing describes what is stored now, and a
 * name whose file disappeared in that window is dropped rather than failing
 * the listing.
 *
 * @param dir - absolute per-workspace directory from {@link workspaceMemoryDir}.
 * @returns the entries in ascending name order; empty when nothing is stored.
 * @throws a {@link MemoryError} when the directory exists but cannot be read.
 */
export async function listMemoryFiles(dir: string): Promise<MemoryEntry[]> {
  const names = await storedNames(dir)
  const entries: MemoryEntry[] = []
  // The default comparator IS the UTF-16 code-unit order this listing wants;
  // a collator would reorder with the host's locale.
  for (const name of names.sort()) {
    try {
      entries.push({ name, bytes: (await stat(join(dir, name))).size })
    } catch (error) {
      /* v8 ignore next -- a non-ENOENT stat failure needs a permission or IO fault on a file readdir just reported. */
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new MemoryError('Unable to measure a stored memory file.', 'MEMORY_READ_FAILED', { cause: error })
    }
  }
  return entries
}
