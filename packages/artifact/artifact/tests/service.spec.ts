/**
 * Tests for the artifact Service Definition: a minimal concrete subclass registers as
 * `ctx.artifactStore`, a second load throws (duplicate service), and disposal
 * releases the service. Storage behavior belongs to an implementation
 * (`@deepseek-ai/dsh-artifact-local`); this suite pins only the seam contract.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ARTIFACT_MEDIA_TYPES, ArtifactError, ArtifactId, ArtifactStore } from '@deepseek-ai/dsh-artifact'
import type { ArtifactRecord, SaveArtifact, StoredArtifact } from '@deepseek-ai/dsh-artifact'

/** Minimal concrete backend: keeps one in-memory version chain per identifier. */
class StubStore extends ArtifactStore {
  readonly saved = new Map<string, StoredArtifact>()

  async save(input: SaveArtifact): Promise<ArtifactRecord> {
    const artifactId = input.artifactId ?? ArtifactId(`stub-${this.saved.size}`)
    const previous = this.saved.get(artifactId)
    const record: StoredArtifact = {
      artifactId,
      name: input.name,
      mediaType: input.mediaType,
      bytes: Buffer.byteLength(input.text, 'utf8'),
      updatedAt: this.saved.size,
      version: (previous?.version ?? 0) + 1,
      text: input.text,
    }
    this.saved.set(artifactId, record)
    const { text: _text, ...published } = record
    return published
  }

  async read(id: ArtifactId): Promise<StoredArtifact> {
    const record = this.saved.get(id)
    if (!record) throw new ArtifactError('Artifact is missing.', 'ARTIFACT_NOT_FOUND')
    return record
  }

  async list(): Promise<ArtifactRecord[]> {
    return [...this.saved.values()].map(({ text: _text, ...record }) => record)
  }
}

describe('artifact seam', () => {
  it('registers as ctx.artifactStore and round-trips one artifact', async () => {
    const ctx = new Context()
    await ctx.plugin(StubStore)

    const record = await ctx.artifactStore.save({ name: 'report.html', mediaType: 'text/html', text: '<p>hi</p>' })
    expect(record).toEqual({
      artifactId: 'stub-0',
      name: 'report.html',
      mediaType: 'text/html',
      bytes: 9,
      updatedAt: 0,
      version: 1,
    })
    await expect(ctx.artifactStore.read(record.artifactId)).resolves.toMatchObject({ text: '<p>hi</p>', version: 1 })
    await expect(ctx.artifactStore.list()).resolves.toEqual([record])
  })

  it('treats a reused identifier as the next version of the same artifact', async () => {
    const ctx = new Context()
    await ctx.plugin(StubStore)

    const first = await ctx.artifactStore.save({ name: 'report.html', mediaType: 'text/html', text: 'one' })
    const second = await ctx.artifactStore.save({
      name: 'report.html',
      mediaType: 'text/html',
      text: 'two',
      artifactId: first.artifactId,
    })
    expect(second).toMatchObject({ artifactId: first.artifactId, version: 2 })
    await expect(ctx.artifactStore.read(first.artifactId)).resolves.toMatchObject({ text: 'two', version: 2 })
  })

  it('rejects a second implementation (one per context)', async () => {
    const ctx = new Context()
    await ctx.plugin(StubStore)
    await expect(ctx.plugin(StubStore)).rejects.toThrow()
  })

  it('releases the service on disposal', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(StubStore)
    expect(ctx.artifactStore).toBeInstanceOf(StubStore)
    await fiber.dispose()
    expect((ctx as Context & { artifactStore?: unknown }).artifactStore).toBeUndefined()
  })

  it('publishes the text media vocabulary consumers switch on', () => {
    expect(ARTIFACT_MEDIA_TYPES).toEqual(['text/html', 'text/markdown', 'text/plain'])
  })

  it('carries a stable machine-routing code on failures', () => {
    const cause = new Error('disk')
    const error = new ArtifactError('Unable to persist artifact.', 'ARTIFACT_WRITE_FAILED', { cause })
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('ArtifactError')
    expect(error.code).toBe('ARTIFACT_WRITE_FAILED')
    expect(error.cause).toBe(cause)
  })

  it('brands a backend-produced identifier', () => {
    expect(ArtifactId('abc')).toBe('abc')
  })
})
