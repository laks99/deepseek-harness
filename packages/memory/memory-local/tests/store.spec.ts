import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { MemoryError, MEMORY_INDEX_NAME } from '@deepseek-ai/dsh-memory'
import { afterEach, describe, expect, it } from 'vitest'
import {
  listMemoryFiles,
  readMemoryFile,
  workspaceMemoryDir,
  writeMemoryFile,
} from '@deepseek-ai/dsh-memory-local/src/store.ts'

const CAP = 64 * 1024
const temps: string[] = []

async function temp(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.map(dir => rm(dir, { recursive: true, force: true })))
  temps.length = 0
})

describe('workspaceMemoryDir', () => {
  it('roots one directory per workspace under the memory root, named by the canonical cwd digest', async () => {
    const home = await temp('dsh-memory-home-')
    const workspace = await temp('dsh-memory-ws-')
    const root = join(home, 'memory')

    const dir = workspaceMemoryDir(root, workspace)

    expect(dir).toBe(join(root, createHash('sha256').update(workspace, 'utf8').digest('hex')))
  })

  it('gives a symlinked spelling and its target the same directory', async () => {
    const home = await temp('dsh-memory-home-')
    const workspace = await temp('dsh-memory-ws-')
    const linkParent = await temp('dsh-memory-link-')
    const link = join(linkParent, 'alias')
    await symlink(workspace, link)
    const root = join(home, 'memory')

    expect(workspaceMemoryDir(root, link)).toBe(workspaceMemoryDir(root, workspace))
    // A trailing separator names the same workspace too.
    expect(workspaceMemoryDir(root, `${workspace}/`)).toBe(workspaceMemoryDir(root, workspace))
  })

  it('resolves a parent segment through a symlink instead of collapsing it lexically', async () => {
    const home = await temp('dsh-memory-home-')
    const target = await temp('dsh-memory-target-')
    const linkParent = await temp('dsh-memory-link-')
    const link = join(linkParent, 'alias')
    await symlink(target, link)
    const root = join(home, 'memory')

    // `<link>/..` is the directory containing the symlink's TARGET, because the
    // native realpath walks the link before the `..`. A lexical resolve would
    // collapse the pair away and land on the directory containing the link,
    // which is a different workspace holding different memory.
    expect(workspaceMemoryDir(root, `${link}/..`)).toBe(workspaceMemoryDir(root, dirname(target)))
    expect(workspaceMemoryDir(root, `${link}/..`)).not.toBe(workspaceMemoryDir(root, linkParent))
  })

  it('separates two workspaces', async () => {
    const home = await temp('dsh-memory-home-')
    const root = join(home, 'memory')
    expect(workspaceMemoryDir(root, await temp('dsh-memory-a-')))
      .not.toBe(workspaceMemoryDir(root, await temp('dsh-memory-b-')))
  })

  it('falls back to the lexically resolved spelling for a directory that does not exist', async () => {
    const home = await temp('dsh-memory-home-')
    const root = join(home, 'memory')
    const missing = join(home, 'never-created')

    expect(workspaceMemoryDir(root, missing))
      .toBe(join(root, createHash('sha256').update(missing, 'utf8').digest('hex')))
  })
})

describe('writeMemoryFile and readMemoryFile', () => {
  it('round-trips content and reports the written byte length', async () => {
    const home = await temp('dsh-memory-home-')
    const workspace = await temp('dsh-memory-ws-')
    const dir = workspaceMemoryDir(join(home, 'memory'), workspace)

    const bytes = await writeMemoryFile(dir, MEMORY_INDEX_NAME, '# Index\n\n- deploy.md — release steps\n', CAP)

    expect(bytes).toBe(Buffer.byteLength('# Index\n\n- deploy.md — release steps\n', 'utf8'))
    expect(await readMemoryFile(dir, MEMORY_INDEX_NAME)).toBe('# Index\n\n- deploy.md — release steps\n')
  })

  it('replaces content in full rather than appending', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))

    await writeMemoryFile(dir, 'deploy.md', 'first\n', CAP)
    await writeMemoryFile(dir, 'deploy.md', 'second\n', CAP)

    expect(await readMemoryFile(dir, 'deploy.md')).toBe('second\n')
  })

  it('stores an empty note as a stored, empty file rather than as absence', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))
    await writeMemoryFile(dir, 'deploy.md', 'steps\n', CAP)

    // Emptying is the only way to retract a note, so it must be distinguishable
    // from never having written one: `read` answers '' and the entry remains.
    await expect(writeMemoryFile(dir, 'deploy.md', '', CAP)).resolves.toBe(0)

    expect(await readMemoryFile(dir, 'deploy.md')).toBe('')
    expect(await listMemoryFiles(dir)).toEqual([{ name: 'deploy.md', bytes: 0 }])
  })

  it('answers undefined for a name nothing is stored under, and for a workspace with no memory at all', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))

    expect(await readMemoryFile(dir, MEMORY_INDEX_NAME)).toBeUndefined()
    await writeMemoryFile(dir, 'deploy.md', 'steps\n', CAP)
    expect(await readMemoryFile(dir, MEMORY_INDEX_NAME)).toBeUndefined()
  })

  it('keeps the workspace directory and every memory file owner-private', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))

    await writeMemoryFile(dir, MEMORY_INDEX_NAME, 'index\n', CAP)

    expect((await stat(dir)).mode & 0o777).toBe(0o700)
    expect((await stat(join(home, 'memory'))).mode & 0o777).toBe(0o700)
    expect((await stat(join(dir, MEMORY_INDEX_NAME))).mode & 0o777).toBe(0o600)
  })

  it('leaves no staging residue beside the published file', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))

    await writeMemoryFile(dir, MEMORY_INDEX_NAME, 'index\n', CAP)

    expect((await listMemoryFiles(dir)).map(entry => entry.name)).toEqual([MEMORY_INDEX_NAME])
  })

  it('refuses a name before it can reach the filesystem', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))

    await expect(writeMemoryFile(dir, '../escape.md', 'x', CAP)).rejects.toMatchObject({ code: 'INVALID_MEMORY_NAME' })
    await expect(readMemoryFile(dir, '../escape.md')).rejects.toMatchObject({ code: 'INVALID_MEMORY_NAME' })
    // The refusal happened before any directory was created.
    await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses a name that differs from a stored entry only by letter case, naming both', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))
    await writeMemoryFile(dir, MEMORY_INDEX_NAME, 'index\n', CAP)

    const refusal = writeMemoryFile(dir, 'memory.md', 'shadow\n', CAP)

    await expect(refusal).rejects.toBeInstanceOf(MemoryError)
    await expect(refusal).rejects.toMatchObject({ code: 'MEMORY_NAME_CONFLICT' })
    await expect(refusal).rejects.toThrow(/memory\.md/)
    await expect(refusal).rejects.toThrow(/MEMORY\.md/)
    expect(await readMemoryFile(dir, MEMORY_INDEX_NAME)).toBe('index\n')
  })

  it('accepts a rewrite of the same name', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))
    await writeMemoryFile(dir, MEMORY_INDEX_NAME, 'index\n', CAP)

    await expect(writeMemoryFile(dir, MEMORY_INDEX_NAME, 'index v2\n', CAP)).resolves.toBe(9)
  })

  it('accepts content exactly at the cap and refuses one byte more, naming the file, the attempt, and the cap without host paths', async () => {
    const home = await temp('dsh-memory-home-')
    const workspace = await temp('dsh-memory-ws-')
    const dir = workspaceMemoryDir(join(home, 'memory'), workspace)

    await expect(writeMemoryFile(dir, 'deploy.md', 'a'.repeat(CAP), CAP)).resolves.toBe(CAP)

    const refusal = writeMemoryFile(dir, 'deploy.md', 'a'.repeat(CAP + 1), CAP)
    await expect(refusal).rejects.toMatchObject({ code: 'MEMORY_TOO_LARGE' })
    await expect(refusal).rejects.toThrow(/maxMemoryFileBytes/)
    const message = await refusal.then(() => '', (cause: unknown) => (cause as MemoryError).message)
    // The seam's MEMORY_TOO_LARGE obligation, which the tool passes to a model
    // verbatim: the refused file, what it attempted, and the cap it exceeded.
    expect(message).toContain('deploy.md')
    expect(message).toContain(String(CAP + 1))
    expect(message).toContain(String(CAP))
    // …and the other half of that obligation: no host path reaches the model,
    // neither the store's own location nor the workspace that named it.
    for (const host of [dir, home, workspace, tmpdir()]) expect(message).not.toContain(host)
    expect(message.split(/\s+/).filter(word => isAbsolute(word))).toEqual([])
    // The over-cap write left the previous content in place.
    expect(await readMemoryFile(dir, 'deploy.md')).toBe('a'.repeat(CAP))
  })

  it('measures the cap in UTF-8 bytes, not UTF-16 units', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))

    // Three-byte characters: 4 of them are 12 bytes but only 4 string units.
    await expect(writeMemoryFile(dir, 'deploy.md', '★★★★', 11)).rejects.toMatchObject({ code: 'MEMORY_TOO_LARGE' })
    await expect(writeMemoryFile(dir, 'deploy.md', '★★★★', 12)).resolves.toBe(12)
  })

  it('reports an unreadable stored file as a read failure rather than absence', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))
    await writeMemoryFile(dir, MEMORY_INDEX_NAME, 'index\n', CAP)
    // A directory where a file is expected: readFile fails with EISDIR, not ENOENT.
    await expect(readMemoryFile(join(dir, MEMORY_INDEX_NAME), MEMORY_INDEX_NAME)).rejects.toMatchObject({
      code: 'MEMORY_READ_FAILED',
    })
  })

  it('reports a write it cannot publish as a write failure', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))
    await writeMemoryFile(dir, MEMORY_INDEX_NAME, 'index\n', CAP)
    // A file where the workspace directory is expected: mkdir fails with ENOTDIR.
    await expect(writeMemoryFile(join(dir, MEMORY_INDEX_NAME), 'deploy.md', 'x', CAP)).rejects.toMatchObject({
      code: 'MEMORY_WRITE_FAILED',
    })
  })
})

describe('listMemoryFiles', () => {
  it('is empty for a workspace that has never stored a memory', async () => {
    const home = await temp('dsh-memory-home-')
    expect(await listMemoryFiles(workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-')))).toEqual([])
  })

  it('reports every stored file with its byte length, in ascending name order', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))
    // Written in an order that is neither the listing order nor its reverse,
    // so the comparator is exercised in both directions whatever order the
    // filesystem reports its entries in.
    await writeMemoryFile(dir, 'deploy.md', 'steps\n', CAP)
    await writeMemoryFile(dir, MEMORY_INDEX_NAME, 'index\n', CAP)
    await writeMemoryFile(dir, 'api.md', '★\n', CAP)
    await writeMemoryFile(dir, 'build.md', 'make\n', CAP)

    expect(await listMemoryFiles(dir)).toEqual([
      { name: 'MEMORY.md', bytes: 6 },
      { name: 'api.md', bytes: 4 },
      { name: 'build.md', bytes: 5 },
      { name: 'deploy.md', bytes: 6 },
    ])
  })

  it('ignores an entry that is not an accepted memory file', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))
    await writeMemoryFile(dir, MEMORY_INDEX_NAME, 'index\n', CAP)
    await writeFile(join(dir, 'notes.txt'), 'not a memory file\n')
    await writeFile(join(dir, `${MEMORY_INDEX_NAME}.lock`), '1\n')

    expect((await listMemoryFiles(dir)).map(entry => entry.name)).toEqual([MEMORY_INDEX_NAME])
  })

  it('reports an unreadable directory as a read failure', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))
    await writeMemoryFile(dir, MEMORY_INDEX_NAME, 'index\n', CAP)

    await expect(listMemoryFiles(join(dir, MEMORY_INDEX_NAME))).rejects.toMatchObject({ code: 'MEMORY_READ_FAILED' })
  })
})

describe('concurrent writers', () => {
  it('takes the cross-process writer lock for the target file, so a held lock defers the write', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))
    await writeMemoryFile(dir, MEMORY_INDEX_NAME, 'first\n', CAP)
    let settled = false
    let contender: Promise<void> | undefined

    await withFileLock(join(dir, MEMORY_INDEX_NAME), async () => {
      contender = writeMemoryFile(dir, MEMORY_INDEX_NAME, 'second\n', CAP).then(() => { settled = true })
      // Long enough to clear the lock's first retry backoff: a write that did
      // not contend for the lock would have published by now.
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(settled).toBe(false)
      expect(await readMemoryFile(dir, MEMORY_INDEX_NAME)).toBe('first\n')
    })

    await contender
    expect(settled).toBe(true)
    expect(await readMemoryFile(dir, MEMORY_INDEX_NAME)).toBe('second\n')
  })

  it('serializes writers of one file so a reader never observes a partial or interleaved body', async () => {
    const home = await temp('dsh-memory-home-')
    const dir = workspaceMemoryDir(join(home, 'memory'), await temp('dsh-memory-ws-'))
    // Bodies long enough that an unsynchronized write could be caught mid-flight.
    const bodies = Array.from({ length: 8 }, (_unused, index) => `${String(index)}\n`.repeat(4096))

    await Promise.all(bodies.map(body => writeMemoryFile(dir, MEMORY_INDEX_NAME, body, CAP)))

    const published = await readFile(join(dir, MEMORY_INDEX_NAME), 'utf8')
    expect(bodies).toContain(published)
    expect((await listMemoryFiles(dir)).map(entry => entry.name)).toEqual([MEMORY_INDEX_NAME])
  })
})
