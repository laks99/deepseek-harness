import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import SessionStore, { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import * as ApprovalAutoInvariant from '../src/invariant.ts'

/** One audit record, as this build or another one could have written it. */
function auditEvent(data: Record<string, unknown>): SessionEvent {
  return { type: 'approval/auto-review', seq: 0, time: 0, ignorable: true, data } as unknown as SessionEvent
}

/** A well-formed record with the named fields overridden. */
function record(overrides: Record<string, unknown> = {}): SessionEvent {
  return auditEvent({
    toolName: 'bash',
    verdict: 'allow',
    reason: 'reads only',
    provider: 'test-provider',
    model: 'test-model',
    ...overrides,
  })
}

/** The registry with this package's companion installed over a session store. */
async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry, { enabled: true })
  await ctx.plugin(ApprovalAutoInvariant)
  return ctx
}

describe('approval-auto invariants', () => {
  it('reserves package ownership and releases it on disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry, { enabled: true })

    const fiber = await ctx.plugin(ApprovalAutoInvariant)
    await expect(ctx.plugin(ApprovalAutoInvariant).then(() => undefined))
      .rejects.toThrow(/"@deepseek-ai\/dsh-approval-auto" is already registered/)

    await fiber.dispose()
    await expect(ctx.plugin(ApprovalAutoInvariant).then(() => undefined)).resolves.toBeUndefined()
  })

  it('accepts a well-formed record and ignores every other event', async () => {
    const ctx = await setup()

    expect(() => { ctx.emit('session/event', {} as Session, record()) }).not.toThrow()
    expect(() => {
      ctx.emit('session/event', {} as Session, { type: 'turn/end', seq: 0, time: 0, data: {} } as SessionEvent)
    }).not.toThrow()
    expect(() => { ctx.emit('tools/change') }).not.toThrow()
  })

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['a verdict this build cannot act on', { verdict: 'escalate' }, /unknown verdict "escalate"/],
    ['an empty reason', { reason: '' }, /carries an empty reason/],
  ])('rejects a record carrying %s', async (_name, overrides, expected) => {
    const ctx = await setup()

    expect(() => { ctx.emit('session/event', {} as Session, record(overrides)) }).toThrow(expected)
  })

  it('rejects a restored log whose record this build cannot read', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    ctx.sessions.create(SessionId('restored')).append('approval/auto-review', {
      toolName: 'bash',
      // A newer build's vocabulary reaching this one is exactly what `ignorable` allows.
      verdict: 'escalate' as 'allow',
      reason: 'from a newer build',
      provider: 'test-provider',
      model: 'test-model',
    }, { ignorable: true })
    await ctx.plugin(InvariantRegistry, { enabled: true })

    await expect(ctx.plugin(ApprovalAutoInvariant).then(() => undefined))
      .rejects.toThrow(/unknown verdict "escalate"/)
  })
})
