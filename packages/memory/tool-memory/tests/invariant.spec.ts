/**
 * Tests for the memory tool's invariant companion: package ownership is
 * reserved and released, and every `memory/written` record is produced from
 * inside a `memory` tool call — through either the loop's call bracket or a
 * Code Mode dispatch bracket.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import SessionStore from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import * as ToolMemoryInvariant from '@deepseek-ai/dsh-tool-memory/invariant'

const DIGEST = 'a'.repeat(64)

function event(type: string, data: Record<string, unknown>): SessionEvent {
  return { type, seq: 0, time: 0, data } as unknown as SessionEvent
}

const written = event('memory/written', { name: 'MEMORY.md', bytes: 8, digest: DIGEST })

/** The registry with this package's companion installed over a session store. */
async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry, { enabled: true })
  await ctx.plugin(ToolMemoryInvariant)
  return ctx
}

describe('tool-memory invariants', () => {
  it('reserves package ownership and releases it on disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry, { enabled: true })

    const fiber = await ctx.plugin(ToolMemoryInvariant)
    await expect(ctx.plugin(ToolMemoryInvariant).then(() => undefined))
      .rejects.toThrow(/"@deepseek-ai\/dsh-tool-memory" is already registered/)

    await fiber.dispose()
    await expect(ctx.plugin(ToolMemoryInvariant).then(() => undefined)).resolves.toBeUndefined()
  })

  it('accepts a record appended inside the loop call bracket', async () => {
    const ctx = await setup()
    const session = {} as Session

    ctx.emit('session/event', session, event('tool/call', { callId: 'c1', name: 'memory' }))
    expect(() => { ctx.emit('session/event', session, written) }).not.toThrow()
    ctx.emit('session/event', session, event('tool/result', { message: { source: { callId: 'c1' } } }))
  })

  it('accepts a record appended inside a Code Mode dispatch bracket', async () => {
    const ctx = await setup()
    const session = {} as Session

    ctx.emit('session/event', session, event('tool/code-dispatch-start', { subCallId: 's1', name: 'memory' }))
    expect(() => { ctx.emit('session/event', session, written) }).not.toThrow()
    ctx.emit('session/event', session, event('tool/code-dispatch', { subCallId: 's1' }))
  })

  it('refuses a record appended with no memory call in flight', async () => {
    const ctx = await setup()

    expect(() => { ctx.emit('session/event', {} as Session, written) })
      .toThrow(/no memory tool call in flight/)
  })

  it('refuses a record appended after the call that could have produced it closed', async () => {
    const ctx = await setup()
    const session = {} as Session

    ctx.emit('session/event', session, event('tool/call', { callId: 'c1', name: 'memory' }))
    ctx.emit('session/event', session, event('tool/result', { message: { source: { callId: 'c1' } } }))

    expect(() => { ctx.emit('session/event', session, written) }).toThrow(/no memory tool call in flight/)
  })

  it('ignores another tool call and every unrelated event', async () => {
    const ctx = await setup()
    const session = {} as Session

    ctx.emit('session/event', session, event('tool/call', { callId: 'c1', name: 'todo_write' }))
    ctx.emit('session/event', session, event('tool/code-dispatch-start', { subCallId: 's1', name: 'todo_write' }))
    ctx.emit('session/event', session, event('turn/start', { turn: 1 }))
    ctx.emit('session/event', session, event('tool/result', { message: { source: {} } }))
    ctx.emit('session/event', session, event('tool/code-dispatch', {}))

    expect(() => { ctx.emit('session/event', session, written) }).toThrow(/no memory tool call in flight/)
  })

  it('tracks call brackets per session, because two logs are independent', async () => {
    const ctx = await setup()
    const owning = {} as Session

    ctx.emit('session/event', owning, event('tool/call', { callId: 'c1', name: 'memory' }))

    expect(() => { ctx.emit('session/event', {} as Session, written) }).toThrow(/no memory tool call in flight/)
    expect(() => { ctx.emit('session/event', owning, written) }).not.toThrow()
  })

  it('validates records already in a loaded log at install time', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const session = ctx.sessions.create()
    session.append('memory/written', { name: 'MEMORY.md', bytes: 8, digest: DIGEST }, { ignorable: true })

    await expect(ctx.plugin(ToolMemoryInvariant).then(() => undefined))
      .rejects.toThrow(/no memory tool call in flight/)
  })
})
