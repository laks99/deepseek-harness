/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-memory`.
 * @module @deepseek-ai/dsh-memory/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

const PACKAGE_NAME = '@deepseek-ai/dsh-memory'

/** Cordis companion plugin name. */
export const name = 'memory-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/** Byte length recorded for each digest seen, within one session's log. */
type SeenDigests = WeakMap<Session, Map<string, number>>

/**
 * Check one memory-write record against the records already in its log.
 *
 * The owned relationship is that the digest determines the content: the seam
 * defines `digest` as the SHA-256 of the exact bytes `bytes` counts, so within
 * one log two records carrying one digest must report one byte length. A
 * disagreement means one record does not describe what was actually stored,
 * and a later reader comparing a file's digest against the log would conclude
 * the store was corrupted when the record was.
 *
 * Field checks stop at what such a comparison needs. The name is required to
 * be a non-empty string but is NOT checked against this build's accepted
 * spelling: the event is `ignorable` precisely so a log another build wrote
 * can carry a name this one would refuse, and reporting that as this package's
 * broken invariant would turn forward compatibility into a crash. Every field
 * is read as `unknown` because the same durable path can deliver a record
 * missing one: a malformed record must fail as this package's named invariant,
 * not as a TypeError raised while reading it.
 */
function validateEvent(session: Session, event: SessionEvent, seen: SeenDigests, fail: InvariantFailure): void {
  if (event.type !== 'memory/written') return
  const { name: memoryName, bytes, digest }: { name?: unknown; bytes?: unknown; digest?: unknown } = event.data
  if (typeof memoryName !== 'string' || memoryName.length === 0) {
    fail(`memory/written carries no usable file name (${JSON.stringify(memoryName)})`)
  }
  if (!Number.isInteger(bytes) || (bytes as number) < 0) {
    fail(`memory/written byte count ${JSON.stringify(bytes)} is not a non-negative integer`)
  }
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    fail(`memory/written carries no usable SHA-256 digest (${JSON.stringify(digest)})`)
    return
  }
  let digests = seen.get(session)
  if (digests === undefined) {
    digests = new Map()
    seen.set(session, digests)
  }
  const recorded = digests.get(digest)
  if (recorded !== undefined && recorded !== bytes) {
    fail(`memory/written reports ${JSON.stringify(bytes)} bytes for digest ${digest} after ${String(recorded)}; one digest is one content`)
    return
  }
  digests.set(digest, bytes as number)
}

/** Install validation that loaded and newly appended memory records stay self-consistent. */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  // Keyed by session: two sessions may legitimately write one workspace's
  // memory, and no order holds between their logs, so only a single log's
  // records are comparable.
  const seen: SeenDigests = new WeakMap()
  for (const session of ctx.sessions.list()) {
    for (const event of session.events) validateEvent(session, event, seen, fail)
  }
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    validateEvent(session, event, seen, fail)
  }, { global: true })
}, { inject: ['sessions'] })

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
