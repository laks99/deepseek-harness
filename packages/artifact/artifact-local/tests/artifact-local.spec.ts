/**
 * The local artifact backend as a Cordis plugin: where it roots its store, how
 * the configured cap reaches the storage mechanics, and that a misconfigured
 * cap is refused at load rather than at the first save.
 */

import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ArtifactStore } from '@deepseek-ai/dsh-artifact'
import LocalArtifactStore, { DEFAULT_MAX_ARTIFACT_BYTES } from '@deepseek-ai/dsh-artifact-local'

const homes: string[] = []

/** A throwaway harness home for one test. */
async function home(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'dsh-artifact-plugin-'))
  homes.push(value)
  return value
}

/** A context carrying the local store rooted at a throwaway harness home. */
async function store(config: Record<string, unknown> = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LocalArtifactStore, { dshHome: await home(), ...config })
  return ctx
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('local artifact store plugin', () => {
  it('registers as ctx.artifactStore below the configured harness home', async () => {
    const dshHome = await home()
    const ctx = new Context()
    await ctx.plugin(LocalArtifactStore, { dshHome })

    expect(ctx.artifactStore).toBeInstanceOf(ArtifactStore)
    expect((ctx.artifactStore as LocalArtifactStore).root).toBe(join(dshHome, 'artifacts', 'v1'))

    const record = await ctx.artifactStore.save({ name: 'report.html', mediaType: 'text/html', text: '<p>hi</p>' })
    await expect(stat(join(dshHome, 'artifacts', 'v1', record.artifactId, '1.html'))).resolves.toBeDefined()
    await expect(ctx.artifactStore.read(record.artifactId)).resolves.toMatchObject({ text: '<p>hi</p>' })
    await expect(ctx.artifactStore.list()).resolves.toEqual([record])
  })

  it('resolves an omitted cap explicitly', () => {
    expect(new LocalArtifactStore(new Context(), {}).maxArtifactBytes).toBe(DEFAULT_MAX_ARTIFACT_BYTES)
  })

  it('defaults the cap to four mebibytes', async () => {
    expect(DEFAULT_MAX_ARTIFACT_BYTES).toBe(4 * 1024 * 1024)
    const ctx = await store()
    await expect(ctx.artifactStore.save({
      name: 'big.txt',
      mediaType: 'text/plain',
      text: 'x'.repeat(DEFAULT_MAX_ARTIFACT_BYTES + 1),
    })).rejects.toMatchObject({ code: 'ARTIFACT_TOO_LARGE' })
  })

  it('enforces the configured cap', async () => {
    const ctx = await store({ maxArtifactBytes: 8 })
    await expect(ctx.artifactStore.save({ name: 'a.txt', mediaType: 'text/plain', text: 'x'.repeat(8) }))
      .resolves.toMatchObject({ bytes: 8 })
    await expect(ctx.artifactStore.save({ name: 'a.txt', mediaType: 'text/plain', text: 'x'.repeat(9) }))
      .rejects.toThrow(/maxArtifactBytes/)
  })

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
  ])('refuses a %s cap at load', async (_label, maxArtifactBytes) => {
    const ctx = new Context()
    await expect(ctx.plugin(LocalArtifactStore, { dshHome: await home(), maxArtifactBytes }).then(() => undefined))
      .rejects.toThrow()
  })

  it('releases the service on disposal', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(LocalArtifactStore, { dshHome: await home() })
    await fiber.dispose()
    expect((ctx as Context & { artifactStore?: unknown }).artifactStore).toBeUndefined()
  })
})
