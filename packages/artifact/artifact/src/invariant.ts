/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-artifact`.
 * @module @deepseek-ai/dsh-artifact/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

const PACKAGE_NAME = '@deepseek-ai/dsh-artifact'

/** Cordis companion plugin name. */
export const name = 'artifact-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/** Highest `artifact/saved` version seen per artifact, within one session's log. */
type SeenVersions = WeakMap<Session, Map<string, number>>

/**
 * Check one published-artifact record and the chain it extends.
 *
 * The owned relationship is version monotonicity: within one session's log,
 * successive `artifact/saved` records for one identifier report increasing
 * versions. A repeat or a decrease means two saves resolved the same next
 * version, so one body was overwritten and a reader folding the chain would
 * present the wrong bytes as current.
 *
 * Field checks stop at what a reader must have to fold at all. The media type
 * is required to be a non-empty string but is NOT checked against this build's
 * vocabulary: the event is `ignorable` precisely so a log another build wrote
 * can carry a type this one cannot render, and reporting that as this
 * package's broken invariant would turn forward compatibility into a crash.
 * Every field is read as `unknown` because the same durable path can deliver a
 * record missing one: a malformed record must fail as this package's named
 * invariant, not as a TypeError raised while reading it.
 */
function validateEvent(session: Session, event: SessionEvent, seen: SeenVersions, fail: InvariantFailure): void {
  if (event.type !== 'artifact/saved') return
  const { artifactId, name: artifactName, mediaType, bytes, version }: {
    artifactId?: unknown
    name?: unknown
    mediaType?: unknown
    bytes?: unknown
    version?: unknown
  } = event.data
  // The seam owns no identifier spelling — a backend mints it — so this checks
  // only what folding the chain requires: something to group versions by.
  if (typeof artifactId !== 'string' || artifactId.length === 0) {
    fail(`artifact/saved carries no usable artifactId (${JSON.stringify(artifactId)})`)
  }
  if (typeof mediaType !== 'string' || mediaType.length === 0) {
    fail(`artifact/saved carries no usable media type (${JSON.stringify(mediaType)})`)
  }
  if (typeof artifactName !== 'string' || artifactName.length === 0) {
    fail(`artifact/saved carries no usable name (${JSON.stringify(artifactName)})`)
  }
  if (!Number.isInteger(bytes) || (bytes as number) < 0) {
    fail(`artifact/saved byte count ${JSON.stringify(bytes)} is not a non-negative integer`)
  }
  if (!Number.isInteger(version) || (version as number) < 1) {
    fail(`artifact/saved version ${JSON.stringify(version)} is not a positive integer`)
  }
  let chains = seen.get(session)
  if (chains === undefined) {
    chains = new Map()
    seen.set(session, chains)
  }
  const highest = chains.get(artifactId)
  if (highest !== undefined && (version as number) <= highest) {
    fail(`artifact/saved reports version ${JSON.stringify(version)} of ${artifactId} after ${highest}; one artifact's versions increase within a session's log`)
  }
  chains.set(artifactId, version as number)
}

/** Install validation that loaded and newly appended artifact records stay readable and ordered. */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  // Keyed by session: two sessions may legitimately reference one chain, and
  // no order holds between their logs, so only a single log is comparable.
  const seen: SeenVersions = new WeakMap()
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
