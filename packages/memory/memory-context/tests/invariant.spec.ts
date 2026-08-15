/**
 * Tests for the memory-context invariant companion: package ownership is
 * reserved and released, an unchanged index is never injected twice while the
 * message carrying it is visible, and no message claims more bytes than the
 * write its digest names stored.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import * as MemoryContextInvariant from '@deepseek-ai/dsh-memory-context/invariant'
// The kind constant is a test-time import, so the companion entry still shares
// no runtime module with the plugin entry.
import { MEMORY_CONTEXT_SOURCE_KIND } from '../src/state.ts'
import { memoryContentSha256 } from '../src/render.ts'

// Real content and its real digests: the companion joins a message to the
// `memory/written` record under the same SHA-256, so a fixture that invented
// digest strings could not exercise that join at all.
const INDEX = '# Project memory\n\n- Tests run with `pnpm run test:coverage`.\n'
const OTHER_INDEX = `${INDEX}- Reviews run through \`gh pr view\`.\n`
const DIGEST = memoryContentSha256(INDEX)
const OTHER_DIGEST = memoryContentSha256(OTHER_INDEX)
const INDEX_BYTES = Buffer.byteLength(INDEX, 'utf8')

/** A session whose surface reports exactly the sequence numbers a test names. */
function sessionWithSurface(visible: number[] = []): Session {
  return { surface: { nodes: visible }, events: [] } as unknown as Session
}

function memoryMessage(seq: number, source: Record<string, unknown>): SessionEvent {
  return {
    type: 'user/message',
    seq,
    time: 0,
    data: createUserMessage({ content: [{ type: 'text', text: 'memory' }], source: source as never }),
    surfaceOp: 'append',
  } as unknown as SessionEvent
}

function injected(seq: number, digest: string, bytes = INDEX_BYTES): SessionEvent {
  return memoryMessage(seq, { kind: MEMORY_CONTEXT_SOURCE_KIND, form: 'instructions', digest, bytes })
}

/** The seam's own record, exactly as `dsh-tool-memory` appends it for one text. */
function writeRecord(seq: number, text: string): SessionEvent {
  return {
    type: 'memory/written',
    seq,
    time: 0,
    data: { name: 'MEMORY.md', bytes: Buffer.byteLength(text, 'utf8'), digest: memoryContentSha256(text) },
    ignorable: true,
  } as unknown as SessionEvent
}

/** The registry with this package's companion installed over a session store. */
async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry, { enabled: true })
  await ctx.plugin(MemoryContextInvariant)
  return ctx
}

describe('memory-context invariants', () => {
  it('reserves package ownership and releases it on disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry, { enabled: true })

    const fiber = await ctx.plugin(MemoryContextInvariant)
    await expect(ctx.plugin(MemoryContextInvariant).then(() => undefined))
      .rejects.toThrow(/"@deepseek-ai\/dsh-memory-context" is already registered/)

    await fiber.dispose()
    await expect(ctx.plugin(MemoryContextInvariant).then(() => undefined)).resolves.toBeUndefined()
  })

  it('accepts one injection and a later one carrying different content', async () => {
    const ctx = await setup()
    const session = sessionWithSurface([0, 1])

    ctx.emit('session/event', session, injected(0, DIGEST))
    expect(() => { ctx.emit('session/event', session, injected(1, OTHER_DIGEST)) }).not.toThrow()
  })

  it('refuses the same content while the message carrying it is still visible', async () => {
    const ctx = await setup()
    const session = sessionWithSurface([0, 1])

    ctx.emit('session/event', session, injected(0, DIGEST))

    expect(() => { ctx.emit('session/event', session, injected(1, DIGEST)) })
      .toThrow(/was injected again while the message carrying it at seq 0 was still visible/)
  })

  it('accepts the same content once compaction shadowed the message carrying it', async () => {
    const ctx = await setup()
    const session = sessionWithSurface([1])

    ctx.emit('session/event', session, injected(0, DIGEST))
    expect(() => { ctx.emit('session/event', session, injected(1, DIGEST)) }).not.toThrow()
  })

  it('joins a message to the write under the same digest and accepts the complete note', async () => {
    const ctx = await setup()
    // Only the latest message is visible, so the second injection below is the
    // byte check being exercised rather than the re-injection check refusing.
    const session = sessionWithSurface([2])

    ctx.emit('session/event', session, writeRecord(0, INDEX))

    // The complete note carries exactly the bytes the record stored.
    expect(() => { ctx.emit('session/event', session, injected(1, DIGEST, INDEX_BYTES)) }).not.toThrow()
    // A budget-truncated prefix of that same note carries fewer, under the same
    // digest, because the digest identifies the COMPLETE content either way.
    expect(() => { ctx.emit('session/event', session, injected(2, DIGEST, INDEX_BYTES - 10)) }).not.toThrow()
    // A digest this log never recorded a write for has nothing to check against.
    expect(() => { ctx.emit('session/event', session, injected(3, memoryContentSha256('unwritten\n'), 4096)) })
      .not.toThrow()
  })

  it('refuses a message carrying more bytes than that digest ever stored', async () => {
    const ctx = await setup()
    const session = sessionWithSurface([1])

    ctx.emit('session/event', session, writeRecord(0, INDEX))

    expect(() => { ctx.emit('session/event', session, injected(1, DIGEST, INDEX_BYTES + 1)) })
      .toThrow(new RegExp(`carries ${String(INDEX_BYTES + 1)} bytes, above the ${String(INDEX_BYTES)} bytes written under that digest`))
  })

  it('ignores messages from other producers and malformed durable sources', async () => {
    const ctx = await setup()
    const session = sessionWithSurface([0, 1, 2, 3])

    ctx.emit('session/event', session, { type: 'user/message', seq: 0, time: 0, data: {} } as unknown as SessionEvent)
    ctx.emit('session/event', session, memoryMessage(0, { kind: 'user' }))
    ctx.emit('session/event', session, memoryMessage(1, { kind: MEMORY_CONTEXT_SOURCE_KIND, digest: 7, bytes: 8 }))
    ctx.emit('session/event', session, memoryMessage(2, { kind: MEMORY_CONTEXT_SOURCE_KIND, digest: DIGEST }))
    ctx.emit('session/event', session, { type: 'turn/start', seq: 3, time: 0, data: { turn: 1 } } as unknown as SessionEvent)
    ctx.emit('session/event', session, {
      type: 'memory/written',
      seq: 4,
      time: 0,
      data: { name: 'MEMORY.md', bytes: 'not-a-number', digest: OTHER_DIGEST },
      ignorable: true,
    } as unknown as SessionEvent)

    expect(() => { ctx.emit('session/event', session, injected(5, DIGEST)) }).not.toThrow()
  })

  it('tracks injections per session, because two logs are independent', async () => {
    const ctx = await setup()
    const owning = sessionWithSurface([0, 1])

    ctx.emit('session/event', owning, injected(0, DIGEST))

    expect(() => { ctx.emit('session/event', sessionWithSurface([0, 1]), injected(1, DIGEST)) }).not.toThrow()
    expect(() => { ctx.emit('session/event', owning, injected(1, DIGEST)) }).toThrow(/injected again/)
  })

  it('validates messages already in a loaded log at install time', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry, { enabled: true })
    const session = ctx.sessions.create()
    const source = { kind: MEMORY_CONTEXT_SOURCE_KIND, form: 'instructions', digest: DIGEST, bytes: INDEX_BYTES }
    for (const _ of [0, 1]) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'memory' }],
        source: source as never,
      }), { surfaceOp: 'append' })
    }

    await expect(ctx.plugin(MemoryContextInvariant).then(() => undefined))
      .rejects.toThrow(/was injected again while the message carrying it/)
  })
})
