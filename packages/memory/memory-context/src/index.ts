/**
 * Loads one workspace's memory index into the model request.
 *
 * The Consumer half of the memory seam that closes its loop: the `memory` tool
 * writes notes a later session would otherwise never read, and this plugin puts
 * the always-loaded index (`MEMORY.md`) into durable history as one user-role
 * `<system-reminder>` message. It reads through `ctx.memoryStore` and writes
 * nothing; without a backend it registers nothing and the composition behaves
 * as though it were absent.
 *
 * @module @deepseek-ai/dsh-memory-context
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { MEMORY_INDEX_NAME } from '@deepseek-ai/dsh-memory'
import type { Session } from '@deepseek-ai/dsh-session'
import { MIN_MEMORY_CONTEXT_MAX_BYTES, memoryContentSha256, renderMemoryContext } from './render.ts'
import { MEMORY_CONTEXT_SOURCE_KIND, visibleMemorySource } from './state.ts'

export { MIN_MEMORY_CONTEXT_MAX_BYTES, memoryContentSha256, renderMemoryContext } from './render.ts'
export type { RenderedMemoryContext } from './render.ts'
export { MEMORY_CONTEXT_SOURCE_KIND, visibleMemorySource } from './state.ts'
export type { MemoryContextSource } from './state.ts'

/** Stable Cordis plugin name. */
export const name = 'memory-context'
/** The agent registry that owns pre-step processing. */
export const inject = ['agents']

/** Default UTF-8 byte cap on one injected memory message. */
export const DEFAULT_MEMORY_CONTEXT_MAX_BYTES = 16 * 1024

/** Memory injection configuration. */
export interface Config {
  /**
   * UTF-8 byte cap on the COMPLETE injected message, frame and notice
   * included. Content above it is truncated at a line boundary and the message
   * says so; a budget below {@link MIN_MEMORY_CONTEXT_MAX_BYTES} — the smallest
   * message the renderer can emit — is refused at load.
   */
  maxBytes: number
}

/**
 * Schemastery validation for {@link Config}; a fractional budget, or one below
 * {@link MIN_MEMORY_CONTEXT_MAX_BYTES}, fails at load. A budget too small to
 * frame any content at all is a permanently inert deployment, which is a
 * misconfiguration rather than a choice this plugin should honor silently.
 */
export const Config: z<Config> = z.object({
  maxBytes: z.number().step(1).min(MIN_MEMORY_CONTEXT_MAX_BYTES).default(DEFAULT_MEMORY_CONTEXT_MAX_BYTES),
})

/** What one session has read from the store and put into its history. */
interface MemorySessionState {
  /**
   * Content identity of the message this session last entered into history, or
   * undefined when it has entered none. Compared against the visible source to
   * decide whether the store is worth reading again.
   */
  injected: string | undefined
  /** Set when a write in this session may have changed the index since the last read. */
  stale: boolean
}

/** One composed injection: the message to enter and the identity to remember once it does. */
interface ComposedMemoryContext {
  message: UserMessage
  digest: string
}

/**
 * Register memory injection while a memory backend is mounted.
 *
 * The registration is conditional and silent, like the optional-provider stance
 * the sibling `agent-instructions` loader takes on `ctx.fs`: a composition with
 * no `ctx.memoryStore` has no memory to load, and failing its load would deny a
 * product tree that never opted into the capability. Without a backend this
 * plugin is inert.
 * @param ctx - registrant context; every listener is disposed with it.
 * @param config - the injected message's byte budget.
 */
export function apply(ctx: Context, config: Config): void {
  const { maxBytes } = config
  const states = new WeakMap<Session, MemorySessionState>()

  ctx.inject(['memoryStore'], (storeCtx) => {
    /**
     * Compose the message this step should enter, reading the store only when
     * the session cannot already account for what the model sees.
     */
    const compose = async (agent: Agent, signal: AbortSignal): Promise<ComposedMemoryContext | undefined> => {
      const session = agent.session
      const visible = visibleMemorySource(session)
      const state = states.get(session)
      if (state !== undefined && !state.stale && state.injected === visible?.digest) return undefined
      const cwd = session.header.cwd ?? process.cwd()
      const content = await storeCtx.memoryStore.root(cwd).read(MEMORY_INDEX_NAME) ?? ''
      if (signal.aborted) return undefined
      const digest = memoryContentSha256(content)
      const rendered = visible?.digest === digest
        ? undefined
        : renderMemoryContext({ content, superseding: visible !== undefined, maxBytes })
      if (rendered === undefined) {
        // A read that produced nothing still settles the session against what
        // the model can see, so the next step answers from state without reading.
        states.set(session, { injected: visible?.digest, stale: false })
        return undefined
      }
      return {
        digest,
        message: createUserMessage({
          content: [{ type: 'text', text: rendered.text }],
          source: {
            kind: MEMORY_CONTEXT_SOURCE_KIND,
            form: 'instructions',
            digest,
            bytes: rendered.bytes,
            ...visible === undefined ? { baseline: true as const } : {},
          },
        }),
      }
    }

    // Commit-point signal from the seam itself: the record exists only after a
    // write succeeded, and it is appended to the log of the session that made
    // it, so a matching name is already the right workspace. A write from
    // ANOTHER session reaches this one only at its next read.
    storeCtx.on('session/event', (session, event) => {
      if (event.type !== 'memory/written' || event.data.name !== MEMORY_INDEX_NAME) return
      const state = states.get(session)
      if (state !== undefined) state.stale = true
    })

    storeCtx.on('agent/pre-step', async (
      { agent, messages, step, signal },
      next,
    ): Promise<PreStepDecision> => {
      const decision = await next()
      // An empty first entry owns a no-step turn; injecting there would turn
      // memory into a standalone request nobody asked for. Later entries may
      // be tool continuations, which do carry the memory a change produced.
      if (decision.kind === 'reject' || (step === 1 && decision.messages.length === 0)) return decision
      const composed = await compose(agent, signal).catch((error: unknown) => {
        // A backend that cannot answer is not proof the index is gone: leave
        // the session unsettled so the next boundary reads again.
        states.delete(agent.session)
        ctx.logger.warn('memory context load failed: %o', error)
        return undefined
      })
      if (composed === undefined) return decision
      states.set(agent.session, { injected: composed.digest, stale: false })
      // Fold the memory right after the claimed batch, so the direct prompt
      // precedes it and driver-appended runtime context follows it.
      const lastClaimedIndex = decision.messages.findLastIndex(message => messages.includes(message))
      return { kind: 'enter', messages: decision.messages.toSpliced(lastClaimedIndex + 1, 0, composed.message) }
    })
  })
}
