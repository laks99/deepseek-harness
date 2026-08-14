/**
 * Cordis-free storage mechanics for the local artifact backend: identifier
 * minting and validation, the private directory layout, the staged
 * write/rename publish point, and the validation every read of a durable file
 * performs. Kept out of the service class (like `dsh-spill-local`'s `store.ts`)
 * so the filesystem behavior is unit-testable without a `ctx`.
 *
 * @module @deepseek-ai/dsh-artifact-local/store
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import type { Dirent } from 'node:fs'
import { chmod, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { ArtifactError, ArtifactId, isArtifactMediaType } from '@deepseek-ai/dsh-artifact'
import type { ArtifactMediaType, ArtifactRecord, SaveArtifact, StoredArtifact } from '@deepseek-ai/dsh-artifact'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'

/** Directory holding staged writes that have not reached their publish point. */
export const STAGING_DIR_NAME = '.staging'

/** File holding one artifact's published record, relative to its directory. */
const META_FILE_NAME = 'meta.json'

/** Fixed identifier width: 36^25 exceeds 2^128, so every minted value fits. */
const ARTIFACT_ID_LENGTH = 25

/**
 * The only identifier spelling this store accepts. Lower-case base36 has no
 * separator, dot, or NUL, so a value that matches can never traverse out of
 * the store root or name a dotted control entry such as {@link STAGING_DIR_NAME}.
 */
const ARTIFACT_ID_PATTERN = new RegExp(`^[0-9a-z]{${ARTIFACT_ID_LENGTH}}$`)

/** Filename extension used for each artifact media type. */
const EXTENSIONS: Record<ArtifactMediaType, string> = {
  'text/html': '.html',
  'text/markdown': '.md',
  'text/plain': '.txt',
}

/**
 * Mint one artifact identifier from 128 random bits.
 * @returns a fresh lower-case base36 identifier of the fixed accepted width.
 */
function newArtifactId(): ArtifactId {
  return ArtifactId(BigInt(`0x${randomBytes(16).toString('hex')}`).toString(36).padStart(ARTIFACT_ID_LENGTH, '0'))
}

/**
 * Accept only an identifier this store could have minted.
 * @param value - identifier supplied by a caller, a session log, or a URL.
 * @returns the same identifier once its spelling is proved safe to join onto the root.
 * @throws an `INVALID_ARTIFACT_ID` {@link ArtifactError} for every other value.
 */
function ensureArtifactId(value: string): ArtifactId {
  if (!ARTIFACT_ID_PATTERN.test(value)) {
    throw new ArtifactError('Artifact identifier is not one this store minted.', 'INVALID_ARTIFACT_ID')
  }
  return ArtifactId(value)
}

/** Longest display name kept, in UTF-16 units. */
const MAX_NAME_LENGTH = 255

/** Default-locale grapheme splitter; grapheme granularity is not locale-sensitive, so a display name is bounded, not collated. */
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * Keep the longest prefix of whole grapheme clusters that fits the length
 * bound. Slicing by UTF-16 unit would store half a surrogate pair or a naked
 * combining mark, which renders as a different name than the caller chose.
 */
function boundName(value: string): string {
  let bounded = ''
  for (const { segment } of GRAPHEMES.segment(value)) {
    if (bounded.length + segment.length > MAX_NAME_LENGTH) break
    bounded += segment
  }
  return bounded
}

// Deliberately mirrors `dsh-attachment-local`'s name sanitizer: both turn an
// untrusted display name into one leaf that is never interpreted as a path.
// Sharing it would make this seam depend on the attachment capability.
/**
 * Reduce an untrusted display name to a safe leaf.
 * @param value - caller-supplied name, possibly a full local path.
 * @returns the leaf without path information or control characters, bounded to whole grapheme clusters.
 * @throws an `INVALID_ARTIFACT_NAME` {@link ArtifactError} when nothing usable remains.
 */
function displayName(value: string): string {
  // Strip both separator styles by hand: a POSIX host treats `\` as an
  // ordinary character, so path.basename would keep a Windows client's full
  // local path and leak it into the record and the session log.
  const leaf = value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1)
  const clean = boundName(leaf.replace(/[\u0000-\u001f\u007f]/g, '').trim())
  if (clean.length === 0) {
    throw new ArtifactError('Artifact name is empty once path and control characters are removed.', 'INVALID_ARTIFACT_NAME')
  }
  return clean
}

// Deliberately mirrors `dsh-attachment-local`'s directory fsync: a synced file
// does not survive a crash when its directory entry never reached storage.
/** Make a directory's entries durable (fsync on a read-only directory handle). */
async function syncDirectory(path: string): Promise<void> {
  /* v8 ignore next -- Windows cannot open directory handles; NTFS metadata journaling owns entry durability there. */
  if (process.platform === 'win32') return
  /* v8 ignore start -- the Windows coverage lane never reaches the POSIX body; the POSIX lane covers it through every save. */
  const handle = await open(path, constants.O_RDONLY)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
  /* v8 ignore stop */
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

/**
 * Write one file through staging and move it into place, leaving nothing to run
 * after the rename. The rename is the publish point: a reader observes either
 * the previous entry or the complete new one, never a partially written file,
 * and no later step can fail an already-visible write. Every failure after the
 * staged file exists removes it, so a refused save leaves no residue for the
 * next one to trip over — a leaked staging name is never reused, so it would
 * accumulate for the life of the store. Callers own directory durability,
 * because only they know which renames must be durable before which others.
 */
async function publishFile(staging: string, dir: string, leaf: string, text: string): Promise<void> {
  const temporary = join(staging, randomUUID())
  try {
    const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, join(dir, leaf))
  } catch (error) {
    // `force` covers the one case where nothing was staged: the open itself failed.
    await rm(temporary, { force: true })
    throw error
  }
}

/**
 * Give a destructuring read an object for every JSON value, including `null`,
 * so a hand-edited file fails validation instead of raising a TypeError.
 */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

/** Accept only a non-negative integer, whatever a hand-edited file supplies. */
function isCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0
}

/**
 * Validate one artifact's published record read from disk. The file is a
 * durable boundary a user or another build can write, so every field is read
 * as `unknown`: a malformed record must fail as a named artifact error, not as
 * a TypeError raised while interpreting it. The identifier is the directory
 * name and is never stored inside the record, so the two cannot disagree.
 */
function parseMeta(raw: string, artifactId: ArtifactId): ArtifactRecord {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    throw new ArtifactError('Stored artifact metadata is not readable JSON.', 'ARTIFACT_CORRUPT', { cause })
  }
  const { name, mediaType, bytes, updatedAt, version } = asRecord(parsed)
  if (typeof name !== 'string' || name.length === 0
    || !isArtifactMediaType(mediaType)
    || !isCount(bytes)
    || !isCount(updatedAt)
    || !isCount(version) || version < 1) {
    throw new ArtifactError('Stored artifact metadata is missing a required field.', 'ARTIFACT_CORRUPT')
  }
  return { artifactId, name, mediaType, bytes, updatedAt, version }
}

/**
 * Read one artifact's published record.
 * @returns the record, or undefined when the directory holds no published
 *   metadata — either nothing was ever saved under this identifier, or a save
 *   has not yet reached its publish point.
 */
async function readMeta(dir: string, artifactId: ArtifactId): Promise<ArtifactRecord | undefined> {
  let raw: string
  try {
    raw = await readFile(join(dir, META_FILE_NAME), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new ArtifactError('Unable to read artifact metadata.', 'ARTIFACT_READ_FAILED', { cause: error })
  }
  return parseMeta(raw, artifactId)
}

/**
 * Publish one artifact version below a versioned artifact root.
 *
 * Choosing the next version is a read-modify-write, so the whole cycle runs
 * under the cross-process writer lock for this artifact's record. `DSH_HOME` is
 * shared by every session and process on the machine, and one artifact's chain
 * is reachable from all of them, so two unsynchronized saves would both read
 * version N, both publish N+1, and silently lose one body — and could leave a
 * record describing the other save's bytes.
 *
 * Inside the lock the version body lands first and the record lands second, so
 * the record's rename is the single point at which a new version becomes
 * visible. The body's directory entry is made durable before that commit, so a
 * surviving record always names a surviving body; a crash or failure between
 * the two leaves an unreferenced body file, never a record naming a body that
 * is not there. Nothing runs after the commit, so no later step can report an
 * already-visible save as failed.
 *
 * @param root - absolute `DSH_HOME/artifacts/v1` root.
 * @param input - display name, media type, text, and an existing identifier when versioning.
 * @param maxArtifactBytes - resolved cap on one version's UTF-8 byte length.
 * @returns the published record.
 * @throws an {@link ArtifactError} when the request is refused or storage fails.
 */
export async function saveArtifactFile(root: string, input: SaveArtifact, maxArtifactBytes: number): Promise<ArtifactRecord> {
  const bytes = Buffer.byteLength(input.text, 'utf8')
  if (bytes > maxArtifactBytes) {
    throw new ArtifactError(`Artifact text is ${bytes} bytes, above the configured maxArtifactBytes of ${maxArtifactBytes}.`, 'ARTIFACT_TOO_LARGE')
  }
  const name = displayName(input.name)
  const artifactId = input.artifactId === undefined ? newArtifactId() : ensureArtifactId(input.artifactId)
  const dir = join(root, artifactId)
  const staging = join(root, STAGING_DIR_NAME)
  try {
    // A versioning request that names no stored artifact is refused before any
    // directory is created, so a refusal leaves no residue for `list` to find
    // later. Nothing races this read: an identifier only ever names a stored
    // artifact once it has one, and nothing in this store ever removes one.
    if (input.artifactId !== undefined && (await readMeta(dir, artifactId)) === undefined) {
      throw new ArtifactError('Artifact identifier names no stored artifact to version.', 'ARTIFACT_NOT_FOUND')
    }
    // The lock is a sibling of the record, so the artifact directory exists
    // before a contender can take it.
    await ensurePrivateDirectory(root)
    await ensurePrivateDirectory(dir)
    await ensurePrivateDirectory(staging)
    await syncDirectory(root)
    return await withFileLock(join(dir, META_FILE_NAME), async () => {
      // A minted identifier is 128 random bits, so `previous` is absent on that
      // path; a versioning request was already proved above to name a stored
      // artifact, and nothing in this store ever removes one, so `previous` is
      // never absent here. The fold keeps one expression for both paths.
      const previous = await readMeta(dir, artifactId)
      const version = (previous?.version ?? 0) + 1
      await publishFile(staging, dir, `${version}${EXTENSIONS[input.mediaType]}`, input.text)
      // The body's entry must reach storage before the record naming it is
      // committed. This is the last step that may fail the save.
      await syncDirectory(dir)
      const record: ArtifactRecord = { artifactId, name, mediaType: input.mediaType, bytes, updatedAt: Date.now(), version }
      const { artifactId: _identity, ...stored } = record
      await publishFile(staging, dir, META_FILE_NAME, JSON.stringify(stored))
      return record
    })
  } catch (cause) {
    if (cause instanceof ArtifactError) throw cause
    throw new ArtifactError('Unable to persist the artifact version.', 'ARTIFACT_WRITE_FAILED', { cause })
  }
}

/**
 * Read one artifact's latest published version.
 * @param root - absolute `DSH_HOME/artifacts/v1` root.
 * @param artifactId - identifier returned by a previous save.
 * @returns the published record and its verified text.
 * @throws an {@link ArtifactError} when the identifier is malformed, names no
 *   stored artifact, or the stored body disagrees with its record.
 */
export async function readArtifactFile(root: string, artifactId: ArtifactId): Promise<StoredArtifact> {
  const identity = ensureArtifactId(artifactId)
  const dir = join(root, identity)
  const record = await readMeta(dir, identity)
  if (record === undefined) throw new ArtifactError('Artifact identifier names no stored artifact.', 'ARTIFACT_NOT_FOUND')
  let text: string
  try {
    text = await readFile(join(dir, `${record.version}${EXTENSIONS[record.mediaType]}`), 'utf8')
  } catch (cause) {
    throw new ArtifactError('Published artifact version is missing from storage.', 'ARTIFACT_CORRUPT', { cause })
  }
  if (Buffer.byteLength(text, 'utf8') !== record.bytes) {
    throw new ArtifactError('Stored artifact version does not match its published byte length.', 'ARTIFACT_CORRUPT')
  }
  return { ...record, text }
}

/**
 * List every stored artifact's latest published version.
 *
 * Ordering is `updatedAt` descending, ties broken by ascending identifier, so
 * two artifacts published in the same millisecond still list in a fixed order.
 * A directory whose metadata is unreadable fails the whole listing rather than
 * disappearing from it: a silently short list would read as deleted work.
 *
 * @param root - absolute `DSH_HOME/artifacts/v1` root.
 * @returns the records, newest first; empty when the root does not exist yet.
 */
export async function listArtifactFiles(root: string): Promise<ArtifactRecord[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new ArtifactError('Unable to list stored artifacts.', 'ARTIFACT_READ_FAILED', { cause: error })
  }
  const records: ArtifactRecord[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !ARTIFACT_ID_PATTERN.test(entry.name)) continue
    const record = await readMeta(join(root, entry.name), ArtifactId(entry.name))
    // A directory with no published metadata is a save that has not reached
    // its publish point; it joins the listing once its record lands.
    if (record !== undefined) records.push(record)
  }
  return records.sort((left, right) => right.updatedAt - left.updatedAt || left.artifactId.localeCompare(right.artifactId))
}
