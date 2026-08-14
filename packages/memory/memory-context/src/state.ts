/**
 * Session-visible memory injection state.
 *
 * @module @deepseek-ai/dsh-memory-context/state
 */

import type { Session } from '@deepseek-ai/dsh-session'

/** Message-source discriminator identifying every message this package injects. */
export const MEMORY_CONTEXT_SOURCE_KIND = 'memory-context'

/** Durable producer and content facts carried by one injected memory message. */
export interface MemoryContextSource {
  kind: typeof MEMORY_CONTEXT_SOURCE_KIND
  /** Memory is model-written guidance read out of a file, like workspace instructions. */
  form: 'instructions'
  /** SHA-256 of the COMPLETE stored content this message reports, even when truncated; the identity `memory/written` records. */
  digest: string
  /** UTF-8 bytes of that content inside the frame; below the complete length when truncated. */
  bytes: number
  /** Marks the first memory message of a session rather than one that supersedes a visible predecessor. */
  baseline?: true
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'memory-context': MemoryContextSource
  }
}

/**
 * Find the memory content the session can still show the model.
 *
 * Only the visible surface counts: a message compaction has shadowed is no
 * longer context the model reads, so its content must be composed again. The
 * durable source is the whole state — model-visible text carries no marker —
 * so a resumed session recovers it from its own log with no in-memory state.
 * @param session - the session whose surface is searched.
 * @returns the latest visible memory source, or undefined when none is visible.
 */
export function visibleMemorySource(session: Session): MemoryContextSource | undefined {
  for (const seq of session.surface.nodes.toReversed()) {
    const event = session.events[seq]
    if (event?.type === 'user/message' && event.data.source.kind === MEMORY_CONTEXT_SOURCE_KIND) {
      return event.data.source
    }
  }
  return undefined
}
