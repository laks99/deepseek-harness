/**
 * Tests for the memory seam's invariant companion: package ownership is
 * reserved and released, every `memory/written` record stays interpretable,
 * and one digest describes one content within a session's log.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import SessionStore from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import * as MemoryInvariant from '@deepseek-ai/dsh-memory/invariant'

const DIGEST = 'a'.repeat(64)
const OTHER_DIGEST = 'b'.repeat(64)

/** One memory-write record, as this build or another one could have written it. */
function record(overrides: Record<string, unknown> = {}): SessionEvent {
  return {
    type: 'memory/written',
    seq: 0,
    time: 0,
    ignorable: true,
    data: { name: 'MEMORY.md', bytes: 12, digest: DIGEST, ...overrides },
  } as unknown as SessionEvent
}

/** The registry with this package's companion installed over a session store. */
async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry, { enabled: true })
  await ctx.plugin(MemoryInvariant)
  return ctx
}

describe('memory invariants', () => {
  it('reserves package ownership and releases it on disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry, { enabled: true })

    const fiber = await ctx.plugin(MemoryInvariant)
    await expect(ctx.plugin(MemoryInvariant).then(() => undefined))
      .rejects.toThrow(/"@deepseek-ai\/dsh-memory" is already registered/)

    await fiber.dispose()
    await expect(ctx.plugin(MemoryInvariant).then(() => undefined)).resolves.toBeUndefined()
  })

  it('accepts a well-formed record and ignores every other event', async () => {
    const ctx = await setup()

    expect(() => { ctx.emit('session/event', {} as Session, record()) }).not.toThrow()
    expect(() => {
      ctx.emit('session/event', {} as Session, { type: 'turn/end', seq: 0, time: 0, data: {} } as SessionEvent)
    }).not.toThrow()
    expect(() => { ctx.emit('tools/change') }).not.toThrow()
  })

  it('accepts a repeat of one digest that agrees about its byte length', async () => {
    const ctx = await setup()
    const session = {} as Session

    ctx.emit('session/event', session, record())
    expect(() => { ctx.emit('session/event', session, record({ name: 'deploy.md' })) }).not.toThrow()
  })

  it('refuses two byte lengths for one digest, because a digest is its content', async () => {
    const ctx = await setup()
    const session = {} as Session

    ctx.emit('session/event', session, record())
    expect(() => { ctx.emit('session/event', session, record({ bytes: 13 })) })
      .toThrow(/one digest is one content/)
  })

  it('compares digests per session, because two logs are independent', async () => {
    const ctx = await setup()

    ctx.emit('session/event', {} as Session, record())
    expect(() => { ctx.emit('session/event', {} as Session, record({ bytes: 13 })) }).not.toThrow()
  })

  it('refuses a record carrying no usable file name', async () => {
    const ctx = await setup()

    expect(() => { ctx.emit('session/event', {} as Session, record({ name: '' })) })
      .toThrow(/no usable file name/)
    expect(() => { ctx.emit('session/event', {} as Session, record({ name: 7 })) })
      .toThrow(/no usable file name/)
  })

  it('accepts a name spelling this build would refuse, because the event is ignorable', async () => {
    const ctx = await setup()

    // A newer build's naming rules are not this build's broken invariant.
    expect(() => { ctx.emit('session/event', {} as Session, record({ name: 'notes.markdown' })) }).not.toThrow()
  })

  it('refuses a record whose byte count cannot describe stored content', async () => {
    const ctx = await setup()

    expect(() => { ctx.emit('session/event', {} as Session, record({ bytes: -1 })) })
      .toThrow(/not a non-negative integer/)
    expect(() => { ctx.emit('session/event', {} as Session, record({ bytes: 1.5 })) })
      .toThrow(/not a non-negative integer/)
  })

  it('refuses a record carrying no usable digest, and compares nothing further', async () => {
    const ctx = await setup()

    expect(() => { ctx.emit('session/event', {} as Session, record({ digest: 'nope' })) })
      .toThrow(/no usable SHA-256 digest/)
    expect(() => { ctx.emit('session/event', {} as Session, record({ digest: undefined })) })
      .toThrow(/no usable SHA-256 digest/)
    expect(() => { ctx.emit('session/event', {} as Session, record({ digest: DIGEST.toUpperCase() })) })
      .toThrow(/no usable SHA-256 digest/)
  })

  it('validates records already in a loaded log at install time', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const session = ctx.sessions.create()
    session.append('memory/written', { name: 'MEMORY.md', bytes: 12, digest: DIGEST }, { ignorable: true })
    session.append('memory/written', { name: 'deploy.md', bytes: 12, digest: OTHER_DIGEST }, { ignorable: true })

    await expect(ctx.plugin(MemoryInvariant).then(() => undefined)).resolves.toBeUndefined()
  })
})
