/**
 * The local backend's invariant companion reserves this package's name and
 * releases it on disposal; it installs no check of its own.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as ArtifactLocalInvariant from '@deepseek-ai/dsh-artifact-local/invariant'

describe('artifact-local invariants', () => {
  it('reserves package ownership and releases it on disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })

    const fiber = await ctx.plugin(ArtifactLocalInvariant)
    await expect(ctx.plugin(ArtifactLocalInvariant).then(() => undefined))
      .rejects.toThrow(/"@deepseek-ai\/dsh-artifact-local" is already registered/)

    await fiber.dispose()
    await expect(ctx.plugin(ArtifactLocalInvariant).then(() => undefined)).resolves.toBeUndefined()
  })
})
