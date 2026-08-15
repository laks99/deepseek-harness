import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as PermissionRulesInvariant from '../src/invariant.ts'

describe('permission-rules invariant companion', () => {
  it('reserves package ownership and releases it on disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })

    const fiber = await ctx.plugin(PermissionRulesInvariant)
    await expect(ctx.plugin(PermissionRulesInvariant).then(() => undefined))
      .rejects.toThrow(/"@deepseek-ai\/dsh-permission-rules" is already registered/)

    await fiber.dispose()
    await expect(ctx.plugin(PermissionRulesInvariant).then(() => undefined)).resolves.toBeUndefined()
  })
})
