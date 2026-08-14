/**
 * artifact serving host path: the GET endpoint answers one stored artifact's
 * latest version with the exact stored bytes under a fixed sandboxing header
 * set, and every refusal the storage seam can raise maps to its own status.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { ArtifactError, ArtifactId } from '@deepseek-ai/dsh-artifact'
import type { ArtifactErrorCode, StoredArtifact } from '@deepseek-ai/dsh-artifact'
import { createApiProxy, toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'

const ARTIFACT = 'a'.repeat(25)

const EXPECTED_CSP =
  "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'unsafe-inline'"

function stored(overrides: Partial<StoredArtifact> = {}): StoredArtifact {
  return {
    artifactId: ArtifactId(ARTIFACT),
    name: 'report.html',
    mediaType: 'text/html',
    bytes: 12,
    updatedAt: 1_700_000_000_000,
    version: 1,
    text: '<h1>hello</h1>',
    ...overrides,
  }
}

/** An ApiProxy over a stub artifact store (or none, for the degenerate composition). */
async function buildApi(read?: (artifactId: ArtifactId) => Promise<StoredArtifact>) {
  const ctx = new Context()
  await ctx.plugin(UserQuestionService)
  if (read !== undefined) {
    ctx.provide('artifactStore', {
      read,
      save: () => { throw new Error('serving never saves') },
      list: () => Promise.resolve([]),
    } as never)
  }
  return createApiProxy(ctx, {
    defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
    cwd: '/tmp',
  })
}

async function fetchArtifact(
  read: ((artifactId: ArtifactId) => Promise<StoredArtifact>) | undefined,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const api = await buildApi(read)
  return toFetchHandler(api).fetch(new Request(`http://host${path}`, init))
}

describe('artifact download endpoint', () => {
  it('answers the exact stored bytes under the sandboxing header set', async () => {
    const response = await fetchArtifact(() => Promise.resolve(stored()), `/api/artifact/${ARTIFACT}`)

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('<h1>hello</h1>')
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    // Pinned byte-exact: the sandbox directive is what keeps model-authored
    // markup from reaching the session origin, cookies, or the network.
    expect(response.headers.get('content-security-policy')).toBe(EXPECTED_CSP)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('serves the record\'s own media type', async () => {
    const response = await fetchArtifact(
      () => Promise.resolve(stored({ mediaType: 'text/markdown', text: '# hi' })),
      `/api/artifact/${ARTIFACT}`,
    )

    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(await response.text()).toBe('# hi')
  })

  it('measures content-length in bytes, not UTF-16 units', async () => {
    const response = await fetchArtifact(
      () => Promise.resolve(stored({ text: 'né', bytes: 3 })),
      `/api/artifact/${ARTIFACT}`,
    )

    expect(response.headers.get('content-length')).toBe('3')
  })

  it('serves a version pin that names the stored version', async () => {
    const response = await fetchArtifact(
      () => Promise.resolve(stored({ version: 3 })),
      `/api/artifact/${ARTIFACT}?version=3`,
    )

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('<h1>hello</h1>')
  })

  it('refuses a version pin naming any other version', async () => {
    const response = await fetchArtifact(
      () => Promise.resolve(stored({ version: 3 })),
      `/api/artifact/${ARTIFACT}?version=2`,
    )

    expect(response.status).toBe(404)
  })

  it.each(['abc', '0', '-1', '1.5', ''])('rejects the malformed version pin %j', async (version) => {
    const read = vi.fn(() => Promise.resolve(stored()))
    const response = await fetchArtifact(read, `/api/artifact/${ARTIFACT}?version=${version}`)

    expect(response.status).toBe(400)
    expect(read).not.toHaveBeenCalled()
  })

  it('preflights the read through HEAD without a body', async () => {
    const read = vi.fn(() => Promise.resolve(stored()))
    const response = await fetchArtifact(read, `/api/artifact/${ARTIFACT}`, { method: 'HEAD' })

    expect(response.status).toBe(200)
    expect(response.body).toBeNull()
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('content-security-policy')).toBe(EXPECTED_CSP)
    expect(read).toHaveBeenCalledOnce()
  })

  it('returns a bodyless refusal from HEAD', async () => {
    const response = await fetchArtifact(
      () => Promise.reject(new ArtifactError('gone', 'ARTIFACT_NOT_FOUND')),
      `/api/artifact/${ARTIFACT}`,
      { method: 'HEAD' },
    )

    expect(response.status).toBe(404)
    expect(response.body).toBeNull()
  })

  it.each<[ArtifactErrorCode, number]>([
    ['INVALID_ARTIFACT_ID', 400],
    ['ARTIFACT_NOT_FOUND', 404],
    ['ARTIFACT_CORRUPT', 500],
    ['ARTIFACT_READ_FAILED', 500],
    ['INVALID_ARTIFACT_NAME', 500],
    ['ARTIFACT_TOO_LARGE', 500],
    ['ARTIFACT_WRITE_FAILED', 500],
  ])('maps %s to %i', async (code, status) => {
    const response = await fetchArtifact(
      () => Promise.reject(new ArtifactError('/host/private/artifacts/detail', code)),
      `/api/artifact/${ARTIFACT}`,
    )

    expect(response.status).toBe(status)
    // Backend detail may carry absolute host paths into a browser error bar.
    expect(await response.text()).not.toContain('/host/private')
  })

  it('answers 500 when the backend fails for a reason outside the seam vocabulary', async () => {
    const response = await fetchArtifact(
      () => Promise.reject(new Error('/host/private/artifacts/detail')),
      `/api/artifact/${ARTIFACT}`,
    )

    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain('/host/private')
  })

  it.each([
    ['a read that resolves', () => Promise.resolve(stored())],
    ['a read that rejects', () => Promise.reject(new ArtifactError('gone', 'ARTIFACT_NOT_FOUND'))],
  ])('propagates cancellation rather than a status, after %s', async (_label, read) => {
    const api = await buildApi(read)

    // The seam's read takes no signal, so an abort can only be observed
    // around it; a cancelled request must not resolve to a served body or a
    // 500 the caller would read as a failure of the artifact itself.
    await expect(api.downloads.artifact({ artifactId: ArtifactId(ARTIFACT) }, AbortSignal.abort()))
      .rejects.toMatchObject({ name: 'AbortError' })
  })

  it('answers 500 in a composition that mounts no artifact store', async () => {
    const response = await fetchArtifact(undefined, `/api/artifact/${ARTIFACT}`)

    expect(response.status).toBe(500)
    expect(await response.text()).toContain('no artifact store')
  })

  it.each([
    ['/api/artifact', 'GET'],
    ['/api/artifact/', 'GET'],
    [`/api/artifact/${ARTIFACT}/extra`, 'GET'],
    [`/api/artifact/${ARTIFACT}`, 'DELETE'],
  ])('answers 404 for %s over %s', async (path, method) => {
    const read = vi.fn(() => Promise.resolve(stored()))
    const response = await fetchArtifact(read, path, { method })

    expect(response.status).toBe(404)
    expect(read).not.toHaveBeenCalled()
  })

  it('percent-decodes the identifier before the store sees it', async () => {
    const read = vi.fn(() => Promise.reject(new ArtifactError('bad', 'INVALID_ARTIFACT_ID')))
    // A separator survives URL parsing only percent-encoded, so decoding is
    // what puts the whole segment in front of the backend's own identifier
    // check instead of silently addressing a nested path.
    const response = await fetchArtifact(read, '/api/artifact/a%2Fb')

    expect(response.status).toBe(400)
    expect(read).toHaveBeenCalledWith('a/b')
  })

  it('rejects a malformed percent escape instead of crashing the carrier', async () => {
    const read = vi.fn(() => Promise.resolve(stored()))
    const response = await fetchArtifact(read, '/api/artifact/%zz')

    expect(response.status).toBe(400)
    expect(read).not.toHaveBeenCalled()
  })

  it('takes the identifier from the path, never from a same-named query parameter', async () => {
    const read = vi.fn(() => Promise.resolve(stored()))
    const response = await fetchArtifact(read, `/api/artifact/${ARTIFACT}?artifactId=other`)

    expect(response.status).toBe(200)
    expect(read).toHaveBeenCalledWith(ARTIFACT)
  })

  it.each(['/api/artifact/%2e%2e', '/api/artifact/..'])('never reaches the store for %s', async (path) => {
    const read = vi.fn(() => Promise.resolve(stored()))
    // URL parsing resolves dot segments before the route sees a path, so a
    // traversal attempt addresses `/api/` and matches no route at all.
    const response = await fetchArtifact(read, path)

    expect(response.status).toBe(404)
    expect(read).not.toHaveBeenCalled()
  })
})
