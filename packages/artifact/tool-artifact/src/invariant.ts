/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-tool-artifact`.
 * @module @deepseek-ai/dsh-tool-artifact/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

const PACKAGE_NAME = '@deepseek-ai/dsh-tool-artifact'
const TOOL_NAME = 'artifact'

/** Cordis companion plugin name. */
export const name = 'tool-artifact-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/** Call ids of this tool's in-flight calls, per session log. */
type OpenCalls = WeakMap<Session, Set<string>>

/**
 * Track one session's `artifact` calls and check that every published record
 * was appended from inside one.
 *
 * The owned relationship is production: this package is what appends
 * `artifact/saved`, and it does so only during its own tool call, which the
 * agent loop brackets with `tool/call`…`tool/result` and a Code Mode program
 * with `tool/code-dispatch-start`…`tool/code-dispatch`. A record outside every
 * bracket means some other writer produced one, and a reader folding the chain
 * would attribute a version to a call that never happened.
 *
 * Only the tool NAME is matched, not this package's identity: a deployment may
 * mount a different Consumer under the same name, and the record would still
 * belong to that call. Every field is read as `unknown` because a durable log
 * can deliver a malformed one, which must fail as this package's named
 * invariant rather than as a TypeError raised while reading it.
 */
function validateEvent(session: Session, event: SessionEvent, open: OpenCalls, fail: InvariantFailure): void {
  const calls = open.get(session) ?? new Set<string>()
  if (!open.has(session)) open.set(session, calls)
  switch (event.type) {
    case 'tool/call': {
      const { callId, name: toolName }: { callId?: unknown; name?: unknown } = event.data
      if (toolName === TOOL_NAME && typeof callId === 'string') calls.add(callId)
      return
    }
    case 'tool/code-dispatch-start': {
      const { subCallId, name: toolName }: { subCallId?: unknown; name?: unknown } = event.data
      if (toolName === TOOL_NAME && typeof subCallId === 'string') calls.add(subCallId)
      return
    }
    case 'tool/result': {
      const { message }: { message?: unknown } = event.data
      const source = (message as { source?: { callId?: unknown } } | undefined)?.source
      if (typeof source?.callId === 'string') calls.delete(source.callId)
      return
    }
    case 'tool/code-dispatch': {
      const { subCallId }: { subCallId?: unknown } = event.data
      if (typeof subCallId === 'string') calls.delete(subCallId)
      return
    }
    case 'artifact/saved': {
      if (calls.size === 0) {
        const { artifactId }: { artifactId?: unknown } = event.data
        fail(`artifact/saved for ${JSON.stringify(artifactId)} was appended with no ${TOOL_NAME} tool call in flight`)
      }
      return
    }
    default:
      // Every other event type is another package's; the merge-extensible
      // event union has no closed set to exhaust here.
      return
  }
}

/** Install validation that every published-artifact record belongs to an `artifact` tool call. */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  // Keyed by session: call brackets are per-log, and two sessions publishing
  // into one chain say nothing about each other's calls.
  const open: OpenCalls = new WeakMap()
  for (const session of ctx.sessions.list()) {
    for (const event of session.events) validateEvent(session, event, open, fail)
  }
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    validateEvent(session, event, open, fail)
  }, { global: true })
}, { inject: ['sessions'] })

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
