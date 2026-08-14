/**
 * Tests for the artifact tool's invariant companion: package ownership is
 * reserved and released, and a published-artifact record is accepted exactly
 * while one of this tool's own calls is in flight — native or Code Mode.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import SessionStore from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { ArtifactId } from '@deepseek-ai/dsh-artifact'
import * as ToolArtifactInvariant from '@deepseek-ai/dsh-tool-artifact/invariant'

const SESSION = {} as Session

/** One event as the log carries it, with the envelope fields the companion never reads. */
function event(type: string, data: Record<string, unknown>): SessionEvent {
  return { type, seq: 0, time: 0, data } as unknown as SessionEvent
}

const saved = event('artifact/saved', {
  artifactId: 'a'.repeat(25), name: 'report.html', mediaType: 'text/html', bytes: 12, version: 1,
})

/** A `tool/result` for one call id, in the shape `createToolResultMessage` produces. */
function result(callId: string): SessionEvent {
  return event('tool/result', { turn: 1, step: 1, message: { source: { kind: 'tool', callId } } })
}

/** The registry with this package's companion installed over a session store. */
async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry, { enabled: true })
  await ctx.plugin(ToolArtifactInvariant)
  return ctx
}

describe('tool-artifact invariants', () => {
  it('reserves package ownership and releases it on disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry, { enabled: true })

    const fiber = await ctx.plugin(ToolArtifactInvariant)
    await expect(ctx.plugin(ToolArtifactInvariant).then(() => undefined))
      .rejects.toThrow(/"@deepseek-ai\/dsh-tool-artifact" is already registered/)

    await fiber.dispose()
    await expect(ctx.plugin(ToolArtifactInvariant).then(() => undefined)).resolves.toBeUndefined()
  })

  it('accepts a record appended inside a native `artifact` call', async () => {
    const ctx = await setup()

    ctx.emit('session/event', SESSION, event('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'artifact', arguments: '{}' }))
    expect(() => { ctx.emit('session/event', SESSION, saved) }).not.toThrow()
  })

  it('accepts a record appended inside a Code Mode `artifact` dispatch', async () => {
    const ctx = await setup()

    ctx.emit('session/event', SESSION, event('tool/code-dispatch-start', {
      rootCallId: 'call-1', parentCallId: 'call-1', subCallId: 'call-1:code:0', name: 'artifact', arguments: {},
    }))
    expect(() => { ctx.emit('session/event', SESSION, saved) }).not.toThrow()
  })

  it('rejects a record appended with no `artifact` call in flight', async () => {
    const ctx = await setup()

    expect(() => { ctx.emit('session/event', SESSION, saved) })
      .toThrow(/artifact\/saved .* was appended with no artifact tool call in flight/)
  })

  it('rejects a record appended after its own call settled', async () => {
    const ctx = await setup()

    ctx.emit('session/event', SESSION, event('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'artifact', arguments: '{}' }))
    ctx.emit('session/event', SESSION, result('call-1'))
    expect(() => { ctx.emit('session/event', SESSION, saved) }).toThrow(/no artifact tool call in flight/)

    ctx.emit('session/event', SESSION, event('tool/code-dispatch-start', {
      rootCallId: 'call-2', parentCallId: 'call-2', subCallId: 'call-2:code:0', name: 'artifact', arguments: {},
    }))
    ctx.emit('session/event', SESSION, event('tool/code-dispatch', {
      rootCallId: 'call-2', parentCallId: 'call-2', subCallId: 'call-2:code:0', name: 'artifact', arguments: {}, isError: false, content: [],
    }))
    expect(() => { ctx.emit('session/event', SESSION, saved) }).toThrow(/no artifact tool call in flight/)
  })

  it('ignores another tool\'s brackets and malformed bracket fields', async () => {
    const ctx = await setup()

    ctx.emit('session/event', SESSION, event('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'write', arguments: '{}' }))
    ctx.emit('session/event', SESSION, event('tool/code-dispatch-start', {
      rootCallId: 'call-2', parentCallId: 'call-2', subCallId: 'call-2:code:0', name: 'write', arguments: {},
    }))
    ctx.emit('session/event', SESSION, event('tool/call', { turn: 1, step: 1, callId: 7, name: 'artifact', arguments: '{}' }))
    ctx.emit('session/event', SESSION, event('tool/code-dispatch-start', {
      rootCallId: 'call-3', parentCallId: 'call-3', subCallId: 7, name: 'artifact', arguments: {},
    }))
    ctx.emit('session/event', SESSION, event('turn/start', { turn: 1 }))

    expect(() => { ctx.emit('session/event', SESSION, saved) }).toThrow(/no artifact tool call in flight/)
  })

  it('ignores settlement events that name no call', async () => {
    const ctx = await setup()

    ctx.emit('session/event', SESSION, event('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'artifact', arguments: '{}' }))
    ctx.emit('session/event', SESSION, event('tool/result', { turn: 1, step: 1, message: {} }))
    ctx.emit('session/event', SESSION, event('tool/code-dispatch', {
      rootCallId: 'call-1', parentCallId: 'call-1', subCallId: 7, name: 'artifact', arguments: {}, isError: false, content: [],
    }))

    expect(() => { ctx.emit('session/event', SESSION, saved) }).not.toThrow()
  })

  it('validates a session log loaded before the companion mounts', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const session = ctx.sessions.create()
    session.append('turn/start', { turn: 1 })
    session.append('artifact/saved', {
      artifactId: ArtifactId('b'.repeat(25)), name: 'report.html', mediaType: 'text/html', bytes: 12, version: 1,
    }, { ignorable: true })

    await expect(ctx.plugin(ToolArtifactInvariant).then(() => undefined))
      .rejects.toThrow(/no artifact tool call in flight/)
  })
})
