/**
 * Tests for the artifact seam's invariant companion: package ownership is
 * reserved and released, every `artifact/saved` record stays interpretable,
 * and one artifact's versions increase within a session's log.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { ArtifactId } from '@deepseek-ai/dsh-artifact'
import * as ArtifactInvariant from '@deepseek-ai/dsh-artifact/invariant'

const CHAIN = 'a'.repeat(25)

/** One published-artifact record, as this build or another one could have written it. */
function savedEvent(data: Record<string, unknown>): SessionEvent {
  return { type: 'artifact/saved', seq: 0, time: 0, ignorable: true, data } as unknown as SessionEvent
}

/** A well-formed record with the named fields overridden. */
function record(overrides: Record<string, unknown> = {}): SessionEvent {
  return savedEvent({
    artifactId: CHAIN,
    name: 'report.html',
    mediaType: 'text/html',
    bytes: 12,
    version: 1,
    ...overrides,
  })
}

/** The registry with this package's companion installed over a session store. */
async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry, { enabled: true })
  await ctx.plugin(ArtifactInvariant)
  return ctx
}

describe('artifact invariants', () => {
  it('reserves package ownership and releases it on disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry, { enabled: true })

    const fiber = await ctx.plugin(ArtifactInvariant)
    await expect(ctx.plugin(ArtifactInvariant).then(() => undefined))
      .rejects.toThrow(/"@deepseek-ai\/dsh-artifact" is already registered/)

    await fiber.dispose()
    await expect(ctx.plugin(ArtifactInvariant).then(() => undefined)).resolves.toBeUndefined()
  })

  it('accepts a well-formed record and ignores every other event', async () => {
    const ctx = await setup()

    expect(() => { ctx.emit('session/event', {} as Session, record()) }).not.toThrow()
    expect(() => {
      ctx.emit('session/event', {} as Session, { type: 'turn/end', seq: 0, time: 0, data: {} } as SessionEvent)
    }).not.toThrow()
    expect(() => { ctx.emit('tools/change') }).not.toThrow()
  })

  it('accepts a media type this build cannot render, because the event is ignorable', async () => {
    const ctx = await setup()

    // A newer build's vocabulary is not this build's broken invariant; refusing
    // it here would turn forward compatibility into a crash.
    expect(() => { ctx.emit('session/event', {} as Session, record({ mediaType: 'application/pdf' })) }).not.toThrow()
  })

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['no identifier to fold versions by', { artifactId: undefined }, /carries no usable artifactId/],
    ['an empty identifier', { artifactId: '' }, /carries no usable artifactId \(""\)/],
    ['a non-string media type', { mediaType: 7 }, /carries no usable media type \(7\)/],
    ['an empty media type', { mediaType: '' }, /carries no usable media type \(""\)/],
    ['an empty name', { name: '' }, /carries no usable name/],
    ['a non-string name', { name: 7 }, /carries no usable name/],
    ['a zero version', { version: 0 }, /version 0 is not a positive integer/],
    ['a fractional version', { version: 1.5 }, /version 1\.5 is not a positive integer/],
    ['a negative byte count', { bytes: -1 }, /byte count -1 is not a non-negative integer/],
    ['a non-numeric byte count', { bytes: 'many' }, /byte count "many" is not a non-negative integer/],
  ])('rejects a record carrying %s', async (_name, overrides, expected) => {
    const ctx = await setup()
    expect(() => { ctx.emit('session/event', {} as Session, record(overrides)) }).toThrow(expected)
  })

  it('accepts an increasing version chain and a second chain beside it', async () => {
    const ctx = await setup()
    const session = {} as Session

    for (const version of [1, 2, 5]) {
      expect(() => { ctx.emit('session/event', session, record({ version })) }).not.toThrow()
    }
    // A different artifact in the same session starts its own chain at 1.
    expect(() => {
      ctx.emit('session/event', session, record({ artifactId: 'b'.repeat(25), version: 1 }))
    }).not.toThrow()
  })

  it.each<[string, number]>([
    ['repeats a version', 2],
    ['goes backwards', 1],
  ])('rejects a chain that %s — the signature of two saves resolving one next version', async (_label, second) => {
    const ctx = await setup()
    const session = {} as Session

    ctx.emit('session/event', session, record({ version: 2 }))
    expect(() => { ctx.emit('session/event', session, record({ version: second })) })
      .toThrow(new RegExp(`reports version ${second} of ${CHAIN} after 2`))
  })

  it('compares versions only within one session, because two sessions share a chain', async () => {
    const ctx = await setup()

    // A fork resumes the chain at a higher version; the parent's own log still
    // holds the lower ones, and no order holds between the two logs.
    ctx.emit('session/event', {} as Session, record({ version: 7 }))
    expect(() => { ctx.emit('session/event', {} as Session, record({ version: 1 })) }).not.toThrow()
  })

  it('checks records already present in a loaded session', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('artifact-invariant'))
    for (const version of [1, 2]) {
      session.append('artifact/saved', {
        artifactId: ArtifactId('b'.repeat(25)),
        name: 'notes.md',
        mediaType: 'text/markdown',
        bytes: 4,
        version,
      })
    }
    await ctx.plugin(InvariantRegistry, { enabled: true })

    await expect(ctx.plugin(ArtifactInvariant).then(() => undefined)).resolves.toBeUndefined()
  })
})
