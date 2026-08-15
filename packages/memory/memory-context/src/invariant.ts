/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-memory-context`.
 * @module @deepseek-ai/dsh-memory-context/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

const PACKAGE_NAME = '@deepseek-ai/dsh-memory-context'
/**
 * The discriminator this package records in every message it injects, matched
 * as the durable-log value it is rather than imported from `./state.ts`: the
 * companion ships as its own entry point, so a shared runtime module between
 * the two would emit a chunk neither entry's published file list carries.
 */
const SOURCE_KIND = 'memory-context'

/** Cordis companion plugin name. */
export const name = 'memory-context-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/** What one session's log has shown about its memory messages so far. */
interface MemoryLogState {
  /** The most recent memory message's sequence number and content identity. */
  latest?: { seq: number; digest: string }
  /** Byte length recorded by each `memory/written` digest seen in this log. */
  written: Map<string, number>
}

/** Read one memory message's content identity and carried byte count out of a durable event. */
function memoryContextSource(event: SessionEvent): { digest: string; bytes: number } | undefined {
  if (event.type !== 'user/message') return undefined
  const { source }: { source?: unknown } = event.data
  const { kind, digest, bytes } = (source ?? {}) as { kind?: unknown; digest?: unknown; bytes?: unknown }
  if (kind !== SOURCE_KIND) return undefined
  if (typeof digest !== 'string' || typeof bytes !== 'number') return undefined
  return { digest, bytes }
}

/**
 * Check the two relationships this package owns over one session's log.
 *
 * Re-injection: this plugin injects the index only when its content differs
 * from what the session can still see, so two memory messages carrying one
 * digest while the earlier one is still on the surface means a session paid for
 * the same bytes twice. The surface test is what keeps compaction legal —
 * restoring a shadowed message is the same digest arriving for a model that can
 * no longer see it.
 *
 * Accounting: a message reports the bytes it carries, and the seam's
 * `memory/written` record reports the bytes its digest was taken over. Both
 * digests are SHA-256 over the same UTF-8 bytes, which is what makes the join
 * possible at all: equal digests are equal content, so a message may carry at
 * most that many — more means it framed something other than the note under that
 * digest, and a reader comparing the two would blame the store. The check runs
 * where the record precedes the message, which is the ordering the in-session
 * update path produces.
 */
function validateEvent(session: Session, event: SessionEvent, states: WeakMap<Session, MemoryLogState>, fail: InvariantFailure): void {
  let state = states.get(session)
  if (state === undefined) {
    state = { written: new Map() }
    states.set(session, state)
  }
  if (event.type === 'memory/written') {
    const { digest, bytes }: { digest?: unknown; bytes?: unknown } = event.data
    if (typeof digest === 'string' && typeof bytes === 'number') state.written.set(digest, bytes)
    return
  }
  const memory = memoryContextSource(event)
  if (memory === undefined) return
  const { latest } = state
  if (latest !== undefined && latest.digest === memory.digest && session.surface.nodes.includes(latest.seq)) {
    fail(`memory context ${memory.digest} was injected again while the message carrying it at seq ${String(latest.seq)} was still visible`)
  }
  const writtenBytes = state.written.get(memory.digest)
  if (writtenBytes !== undefined && memory.bytes > writtenBytes) {
    fail(`memory context ${memory.digest} carries ${String(memory.bytes)} bytes, above the ${String(writtenBytes)} bytes written under that digest`)
  }
  state.latest = { seq: event.seq, digest: memory.digest }
}

/** Install the re-injection and byte-accounting checks over every observed session log. */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  // Keyed by session: injection state is per-log, and two sessions loading one
  // workspace's memory say nothing about each other's messages.
  const states = new WeakMap<Session, MemoryLogState>()
  for (const session of ctx.sessions.list()) {
    for (const event of session.events) validateEvent(session, event, states, fail)
  }
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    validateEvent(session, event, states, fail)
  }, { global: true })
}, { inject: ['sessions'] })

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
