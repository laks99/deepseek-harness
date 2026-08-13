/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-approval-auto`.
 * @module @deepseek-ai/dsh-approval-auto/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { AutoReviewVerdict } from './judge.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-approval-auto'

/** Cordis companion plugin name. */
export const name = 'approval-auto-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/** The verdict vocabulary this build can act on. */
const VERDICTS: ReadonlySet<AutoReviewVerdict> = new Set<AutoReviewVerdict>(['allow', 'deny', 'defer'])

/**
 * Check one audit record. The event is marked ignorable, so a session restored
 * from a log another build wrote may legitimately reach this build carrying a
 * verdict it does not know — that is the case worth reporting, because a
 * transcript reader would otherwise present an escalation outcome nobody can
 * interpret.
 */
function validateEvent(event: SessionEvent, fail: InvariantFailure): void {
  if (event.type !== 'approval/auto-review') return
  if (!VERDICTS.has(event.data.verdict)) {
    fail(`approval/auto-review names unknown verdict ${JSON.stringify(event.data.verdict)}`)
  }
  if (event.data.reason.length === 0) {
    fail(`approval/auto-review for tool ${JSON.stringify(event.data.toolName)} carries an empty reason`)
  }
}

/** Install validation that loaded and newly appended review records stay readable. */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  for (const session of ctx.sessions.list()) {
    for (const event of session.events) validateEvent(event, fail)
  }
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    validateEvent((args as [Session, SessionEvent])[1], fail)
  }, { global: true })
}, { inject: ['sessions'] })

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
