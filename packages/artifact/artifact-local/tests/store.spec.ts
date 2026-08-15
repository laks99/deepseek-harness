/**
 * Filesystem mechanics for the local artifact backend: identifier minting and
 * validation, version chaining, the cap, the publish point, ordering, and the
 * durable-file validation that reads perform.
 */

import { constants } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ArtifactId } from '@deepseek-ai/dsh-artifact'
import type { ArtifactRecord } from '@deepseek-ai/dsh-artifact'
import { STAGING_DIR_NAME, listArtifactFiles, readArtifactFile, saveArtifactFile } from '../src/store.ts'

// A full disk is the failure this store is most likely to meet — it never
// prunes — and it lands between creating a staged file and renaming it. Only a
// mock can put the process in that state, so `open` is wrapped to reject the
// staged write on demand; every other test runs against the real filesystem.
const fsControl = vi.hoisted(() => ({
  failStagedWrite: false,
  failSyncOfDirectory: undefined as string | undefined,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>): ReturnType<typeof actual.open> {
      const handle = await actual.open(...args)
      const readOnly = args[1] === constants.O_RDONLY
      if (fsControl.failStagedWrite && !readOnly) {
        return {
          writeFile: () => Promise.reject(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })),
          sync: () => handle.sync(),
          close: () => handle.close(),
        } as unknown as typeof handle
      }
      if (readOnly && args[0] === fsControl.failSyncOfDirectory) {
        return {
          sync: () => Promise.reject(Object.assign(new Error('input/output error'), { code: 'EIO' })),
          close: () => handle.close(),
        } as unknown as typeof handle
      }
      return handle
    },
  }
})

const CAP = 1024
const homes: string[] = []

/** A fresh versioned artifact root under a throwaway harness home. */
async function root(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-artifact-'))
  homes.push(home)
  return join(home, 'artifacts', 'v1')
}

/** Save one text/html artifact with the standard cap. */
async function saveHtml(dir: string, text: string, artifactId?: ArtifactId): Promise<ArtifactRecord> {
  return saveArtifactFile(dir, {
    name: 'report.html',
    mediaType: 'text/html',
    text,
    ...(artifactId === undefined ? {} : { artifactId }),
  }, CAP)
}

/** The stored record for one artifact, read straight off disk. */
async function meta(dir: string, artifactId: ArtifactId): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, artifactId, 'meta.json'), 'utf8')) as Record<string, unknown>
}

/** Overwrite one artifact's published metadata with a hand-built record. */
async function writeMeta(dir: string, artifactId: string, value: unknown): Promise<void> {
  await mkdir(join(dir, artifactId), { recursive: true })
  await writeFile(join(dir, artifactId, 'meta.json'), typeof value === 'string' ? value : JSON.stringify(value))
}

afterEach(async () => {
  vi.restoreAllMocks()
  fsControl.failStagedWrite = false
  fsControl.failSyncOfDirectory = undefined
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })))
})

describe('local artifact storage', () => {
  it('saves one artifact and reads its text back', async () => {
    const dir = await root()
    const record = await saveHtml(dir, '<p>héllo</p>')

    expect(record).toMatchObject({ name: 'report.html', mediaType: 'text/html', bytes: 13, version: 1 })
    expect(record.artifactId).toMatch(/^[0-9a-z]{25}$/)
    expect(record.updatedAt).toBeGreaterThan(0)
    await expect(readArtifactFile(dir, record.artifactId)).resolves.toEqual({ ...record, text: '<p>héllo</p>' })
  })

  it('mints a distinct identifier per artifact', async () => {
    const dir = await root()
    const first = await saveHtml(dir, 'one')
    const second = await saveHtml(dir, 'two')

    expect(first.artifactId).not.toBe(second.artifactId)
    await expect(readArtifactFile(dir, first.artifactId)).resolves.toMatchObject({ text: 'one' })
  })

  it('appends a version under a reused identifier and reads the latest', async () => {
    const dir = await root()
    const first = await saveHtml(dir, 'one')
    const second = await saveHtml(dir, 'two', first.artifactId)

    expect(second).toMatchObject({ artifactId: first.artifactId, version: 2 })
    await expect(readArtifactFile(dir, first.artifactId)).resolves.toMatchObject({ text: 'two', version: 2 })
    expect((await readdir(join(dir, first.artifactId))).sort()).toEqual(['1.html', '2.html', 'meta.json'])
  })

  it('files each version under the extension of its own media type', async () => {
    const dir = await root()
    const first = await saveHtml(dir, '<p>one</p>')
    await saveArtifactFile(dir, { name: 'notes.md', mediaType: 'text/markdown', text: '# two', artifactId: first.artifactId }, CAP)
    const third = await saveArtifactFile(dir, { name: 'notes.txt', mediaType: 'text/plain', text: 'three', artifactId: first.artifactId }, CAP)

    expect((await readdir(join(dir, first.artifactId))).sort()).toEqual(['1.html', '2.md', '3.txt', 'meta.json'])
    await expect(readArtifactFile(dir, third.artifactId)).resolves.toMatchObject({ mediaType: 'text/plain', text: 'three' })
  })

  it('refuses text above the cap, naming the configured field', async () => {
    const dir = await root()
    await expect(saveHtml(dir, 'x'.repeat(CAP + 1))).rejects.toThrow(/maxArtifactBytes/)
    await expect(saveHtml(dir, 'x'.repeat(CAP + 1))).rejects.toMatchObject({ code: 'ARTIFACT_TOO_LARGE' })
    await expect(listArtifactFiles(dir)).resolves.toEqual([])
  })

  it('measures the cap in UTF-8 bytes and admits text exactly at it', async () => {
    const dir = await root()
    await expect(saveHtml(dir, 'x'.repeat(CAP))).resolves.toMatchObject({ bytes: CAP })
    // 512 two-byte characters are 512 characters but exactly 1024 bytes.
    await expect(saveHtml(dir, 'é'.repeat(CAP / 2))).resolves.toMatchObject({ bytes: CAP })
    await expect(saveHtml(dir, 'é'.repeat(CAP / 2 + 1))).rejects.toMatchObject({ code: 'ARTIFACT_TOO_LARGE' })
  })

  it.each([
    ['a traversal attempt', '../../etc/passwd'],
    ['a separator', 'aaaaaaaaaaaa/aaaaaaaaaaaa'],
    ['upper-case characters', 'A'.repeat(25)],
    ['too few characters', 'a'.repeat(24)],
    ['too many characters', 'a'.repeat(26)],
    ['nothing at all', ''],
  ])('refuses to read an identifier carrying %s', async (_label, value) => {
    const dir = await root()
    await expect(readArtifactFile(dir, ArtifactId(value))).rejects.toMatchObject({ code: 'INVALID_ARTIFACT_ID' })
  })

  it('refuses to save under a malformed identifier', async () => {
    const dir = await root()
    await expect(saveHtml(dir, 'text', ArtifactId('../escape'))).rejects.toMatchObject({ code: 'INVALID_ARTIFACT_ID' })
  })

  it('refuses to version an identifier that names no stored artifact', async () => {
    const dir = await root()
    const first = await saveHtml(dir, 'one')

    await expect(saveHtml(dir, 'text', ArtifactId('z'.repeat(25)))).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
    // A refused version creates no directory for a later `list` to find.
    expect((await readdir(dir)).sort()).toEqual([STAGING_DIR_NAME, first.artifactId].sort())
  })

  it('refuses to read an artifact that was never saved', async () => {
    const dir = await root()
    await expect(readArtifactFile(dir, ArtifactId('z'.repeat(25)))).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' })
  })

  it.each([
    ['a POSIX path', '/etc/passwd', 'passwd'],
    ['a Windows path', 'C:\\Users\\me\\report.html', 'report.html'],
    ['control characters', 'rep\u0000ort\u001b.html', 'report.html'],
  ])('strips %s from the display name', async (_label, name, expected) => {
    const dir = await root()
    await expect(saveArtifactFile(dir, { name, mediaType: 'text/plain', text: 'x' }, CAP))
      .resolves.toMatchObject({ name: expected })
  })

  it('truncates an over-long display name', async () => {
    const dir = await root()
    const record = await saveArtifactFile(dir, { name: 'n'.repeat(300), mediaType: 'text/plain', text: 'x' }, CAP)
    expect(record.name).toBe('n'.repeat(255))
  })

  it('refuses a display name that sanitizes to nothing', async () => {
    const dir = await root()
    await expect(saveArtifactFile(dir, { name: '  /  ', mediaType: 'text/plain', text: 'x' }, CAP))
      .rejects.toMatchObject({ code: 'INVALID_ARTIFACT_NAME' })
  })

  it('lists published artifacts newest first', async () => {
    const dir = await root()
    const clock = vi.spyOn(Date, 'now')
    clock.mockReturnValue(1_000)
    const oldest = await saveHtml(dir, 'one')
    clock.mockReturnValue(3_000)
    const newest = await saveHtml(dir, 'two')
    clock.mockReturnValue(2_000)
    const middle = await saveHtml(dir, 'three')

    await expect(listArtifactFiles(dir)).resolves.toEqual([newest, middle, oldest])
  })

  it('breaks an equal-timestamp tie on identifier, so the order is total', async () => {
    const dir = await root()
    const shared = { name: 'r.html', mediaType: 'text/html', bytes: 1, updatedAt: 5_000, version: 1 }
    await writeMeta(dir, 'b'.repeat(25), shared)
    await writeMeta(dir, 'a'.repeat(25), shared)

    await expect(listArtifactFiles(dir)).resolves.toEqual([
      { artifactId: 'a'.repeat(25), ...shared },
      { artifactId: 'b'.repeat(25), ...shared },
    ])
  })

  it('skips directories that carry no published metadata and entries that are not identifiers', async () => {
    const dir = await root()
    const record = await saveHtml(dir, 'one')
    await mkdir(join(dir, 'c'.repeat(25)), { recursive: true })
    await writeFile(join(dir, 'README'), 'not an artifact')

    await expect(listArtifactFiles(dir)).resolves.toEqual([record])
  })

  it('lists nothing for a root that was never written', async () => {
    await expect(listArtifactFiles(join(await root(), 'absent'))).resolves.toEqual([])
  })

  it('reports an unusable root as a read failure rather than an empty store', async () => {
    const dir = await root()
    await mkdir(dir, { recursive: true })
    const notARoot = join(dir, 'occupied')
    await writeFile(notARoot, 'not a directory')

    await expect(listArtifactFiles(notARoot)).rejects.toMatchObject({ code: 'ARTIFACT_READ_FAILED' })
  })

  it('publishes no partial version when staging is unavailable', async () => {
    const dir = await root()
    const first = await saveHtml(dir, 'one')
    await rm(join(dir, STAGING_DIR_NAME), { recursive: true })
    await writeFile(join(dir, STAGING_DIR_NAME), 'not a directory')

    await expect(saveHtml(dir, 'two', first.artifactId)).rejects.toMatchObject({ code: 'ARTIFACT_WRITE_FAILED' })
    expect((await readdir(join(dir, first.artifactId))).sort()).toEqual(['1.html', 'meta.json'])
    await expect(readArtifactFile(dir, first.artifactId)).resolves.toMatchObject({ text: 'one', version: 1 })
  })

  it('serializes concurrent saves of one artifact into distinct consecutive versions', async () => {
    const dir = await root()
    const first = await saveHtml(dir, 'one')

    const [left, right] = await Promise.all([
      saveHtml(dir, 'two', first.artifactId),
      saveHtml(dir, 'three', first.artifactId),
    ])

    // Without the writer lock both saves read version 1 and both publish 2:
    // one body is lost and the record can end up describing the other's bytes.
    expect([left.version, right.version].sort()).toEqual([2, 3])
    const latest = left.version > right.version ? left : right
    await expect(readArtifactFile(dir, first.artifactId)).resolves.toMatchObject({
      version: 3,
      text: latest === left ? 'two' : 'three',
      bytes: latest.bytes,
    })
  })

  it('fails the save when the body cannot be made durable, before the record commits', async () => {
    const dir = await root()
    const first = await saveHtml(dir, 'one')
    // The artifact directory's sync is the last step that may fail a save: it
    // proves the body's entry is durable before the record naming it commits.
    fsControl.failSyncOfDirectory = join(dir, first.artifactId)

    await expect(saveHtml(dir, 'two', first.artifactId)).rejects.toMatchObject({ code: 'ARTIFACT_WRITE_FAILED' })
    fsControl.failSyncOfDirectory = undefined
    expect(await meta(dir, first.artifactId)).toMatchObject({ version: 1 })
    await expect(readArtifactFile(dir, first.artifactId)).resolves.toMatchObject({ text: 'one', version: 1 })
    // The documented consequence: an unreferenced body, never a record naming a missing one.
    expect((await readdir(join(dir, first.artifactId))).sort()).toEqual(['1.html', '2.html', 'meta.json'])
  })

  it('round-trips an empty body', async () => {
    const dir = await root()
    const record = await saveHtml(dir, '')

    expect(record.bytes).toBe(0)
    await expect(readArtifactFile(dir, record.artifactId)).resolves.toMatchObject({ text: '', bytes: 0 })
  })

  it.each([
    // Two UTF-16 units each: 127 fit under the 255 bound, a 128th would exceed it.
    ['an astral character', '😀', 127],
    // A ZWJ family is 11 units: 23 fit, and cutting one would render as loose people.
    ['a zero-width-joiner sequence', '👩‍👩‍👧‍👦', 23],
  ])('bounds a long name without splitting %s', async (_label, cluster, kept) => {
    const dir = await root()
    const record = await saveArtifactFile(dir, { name: cluster.repeat(300), mediaType: 'text/plain', text: 'x' }, CAP)

    expect(record.name).toBe(cluster.repeat(kept))
    expect(record.name.length).toBeLessThanOrEqual(255)
    // A half-sliced cluster survives JSON but reads back as an unpaired surrogate.
    await expect(readArtifactFile(dir, record.artifactId)).resolves.toMatchObject({ name: cluster.repeat(kept) })
  })

  it('leaves no staged residue when the staged write itself fails', async () => {
    const dir = await root()
    const first = await saveHtml(dir, 'one')
    fsControl.failStagedWrite = true

    await expect(saveHtml(dir, 'two', first.artifactId)).rejects.toMatchObject({ code: 'ARTIFACT_WRITE_FAILED' })
    // A staging name is random and never reused, so a leak here would grow the
    // store for every failed save rather than being overwritten by the next one.
    expect(await readdir(join(dir, STAGING_DIR_NAME))).toEqual([])
    fsControl.failStagedWrite = false
    await expect(readArtifactFile(dir, first.artifactId)).resolves.toMatchObject({ text: 'one', version: 1 })
  })

  it('leaves no staged residue and no new version when publishing fails', async () => {
    const dir = await root()
    const first = await saveHtml(dir, 'one')
    // A directory at the version's published path makes the rename fail after
    // the staged bytes are durable — the one window between persist and publish.
    await mkdir(join(dir, first.artifactId, '2.html'), { recursive: true })

    await expect(saveHtml(dir, 'two', first.artifactId)).rejects.toMatchObject({ code: 'ARTIFACT_WRITE_FAILED' })
    expect(await readdir(join(dir, STAGING_DIR_NAME))).toEqual([])
    expect(await meta(dir, first.artifactId)).toMatchObject({ version: 1 })
    await expect(readArtifactFile(dir, first.artifactId)).resolves.toMatchObject({ text: 'one', version: 1 })
    // A retained writer lock would stall every later save of this artifact.
    expect(await readdir(join(dir, first.artifactId))).not.toContain('meta.json.lock')
  })

  it.each([
    ['unparseable JSON', '{not json'],
    ['a JSON null', 'null'],
    ['a document that is not an object', '7'],
    ['a missing name', { name: undefined, mediaType: 'text/html', bytes: 1, updatedAt: 1, version: 1 }],
    ['an empty name', { name: '', mediaType: 'text/html', bytes: 1, updatedAt: 1, version: 1 }],
    ['an unknown media type', { name: 'r', mediaType: 'application/pdf', bytes: 1, updatedAt: 1, version: 1 }],
    ['a non-numeric byte count', { name: 'r', mediaType: 'text/html', bytes: '1', updatedAt: 1, version: 1 }],
    ['a fractional byte count', { name: 'r', mediaType: 'text/html', bytes: 1.5, updatedAt: 1, version: 1 }],
    ['a negative byte count', { name: 'r', mediaType: 'text/html', bytes: -1, updatedAt: 1, version: 1 }],
    ['a missing timestamp', { name: 'r', mediaType: 'text/html', bytes: 1, updatedAt: undefined, version: 1 }],
    ['a non-numeric version', { name: 'r', mediaType: 'text/html', bytes: 1, updatedAt: 1, version: '1' }],
    ['a zero version', { name: 'r', mediaType: 'text/html', bytes: 1, updatedAt: 1, version: 0 }],
  ])('refuses stored metadata carrying %s', async (_label, value) => {
    const dir = await root()
    const artifactId = 'd'.repeat(25)
    await writeMeta(dir, artifactId, value)

    await expect(readArtifactFile(dir, ArtifactId(artifactId))).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' })
    await expect(listArtifactFiles(dir)).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' })
  })

  it('refuses a version file whose length disagrees with its record', async () => {
    const dir = await root()
    const record = await saveHtml(dir, 'one')
    await writeFile(join(dir, record.artifactId, '1.html'), 'tampered')

    await expect(readArtifactFile(dir, record.artifactId)).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' })
  })

  it('refuses a published record whose version file is gone', async () => {
    const dir = await root()
    const record = await saveHtml(dir, 'one')
    await rm(join(dir, record.artifactId, '1.html'))

    await expect(readArtifactFile(dir, record.artifactId)).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' })
  })

  it('reports an unreadable metadata file as a read failure', async () => {
    const dir = await root()
    const artifactId = 'e'.repeat(25)
    // A directory where the metadata file belongs: present, but not a file.
    await mkdir(join(dir, artifactId, 'meta.json'), { recursive: true })

    await expect(readArtifactFile(dir, ArtifactId(artifactId))).rejects.toMatchObject({ code: 'ARTIFACT_READ_FAILED' })
  })

  it.runIf(process.platform !== 'win32')('keeps the store private to its owner', async () => {
    const dir = await root()
    const record = await saveHtml(dir, 'one')

    for (const path of [dir, join(dir, STAGING_DIR_NAME), join(dir, record.artifactId)]) {
      expect((await stat(path)).mode & 0o777).toBe(0o700)
    }
    for (const leaf of ['1.html', 'meta.json']) {
      expect((await stat(join(dir, record.artifactId, leaf))).mode & 0o777).toBe(0o600)
    }
  })
})
