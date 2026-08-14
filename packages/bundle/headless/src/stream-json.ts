/**
 * The one-shot app's `--output-format stream-json` wire format: one JSON object
 * per stdout line. Every committed session event of the run's own session
 * arrives as `{"type":"event","event":<session-log envelope>}` in `seq` order,
 * and the run's terminal `{"type":"result",...}` frame is always the last line
 * — a run that fails before producing one terminates the stream with an empty
 * result frame and reports the reason on stderr, so a consumer blocking on the
 * result unblocks on every path.
 *
 * The frames carry the session-log envelope verbatim, so the format inherits
 * `SESSION_FORMAT_VERSION` and its pre-release absence of a compatibility
 * promise ([`dsh-session`](../../../core/session/README.md)).
 * @module @deepseek-ai/dsh-headless/stream-json
 */

import type { SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session'

/**
 * The stdout formats the app accepts, in help order: `text` prints only the
 * final assistant message, `stream-json` writes the frames below and nothing
 * else.
 */
export const OUTPUT_FORMATS = ['text', 'stream-json'] as const

/** One member of {@link OUTPUT_FORMATS}. */
export type OutputFormat = typeof OUTPUT_FORMATS[number]

/** One committed session event, exactly as it was recorded. */
export interface StreamJsonEventFrame {
  readonly type: 'event'
  /** The session-log envelope: `type`, `seq`, `time`, `data`, and any surface metadata. */
  readonly event: SessionEvent
}

/** What the run produced, written once as the stream's last line. */
export interface StreamJsonResult {
  /** The last non-empty assistant text of the run's turn interval; empty when it produced none. */
  readonly finalResponse: string
  /** The final `turn/end` reason kind, or `null` when the interval closed no turn. */
  readonly turnEnd: TurnEndReason['kind'] | null
}

/** The terminal frame of one run. */
export type StreamJsonResultFrame = StreamJsonResult & { readonly type: 'result' }

/** Every line the stream can carry. */
export type StreamJsonFrame = StreamJsonEventFrame | StreamJsonResultFrame

/** The process-facing effects a writer needs: the frame stream, the failure report, and the bounded exit request. */
export interface StreamJsonIo {
  stdout: { write(chunk: string): unknown }
  stderr: { write(chunk: string): unknown }
  /** Request process exit with `code` after the tree disposes. */
  exit(code: number): void
}

/** A live stream-json stdout stream for exactly one run. */
export interface StreamJsonWriter {
  /**
   * Write one committed event frame.
   * @param event - the session-log envelope to carry verbatim.
   */
  event(event: SessionEvent): void
  /**
   * Write the terminal result frame.
   * @param result - the run's final assistant text and turn-end kind.
   */
  result(result: StreamJsonResult): void
  /** Whether a frame failed to serialize or reach stdout; the stream stays closed afterwards. */
  readonly failed: boolean
}

/** Name a frame in a failure report without embedding the payload that failed to serialize. */
function frameLabel(frame: StreamJsonFrame): string {
  return frame.type === 'event'
    ? `frame for session event "${frame.event.type}" (seq ${frame.event.seq})`
    : 'result frame'
}

/**
 * Create the writer for one run's stream.
 *
 * A frame that cannot be serialized or written is a hard failure, never a
 * silently dropped line: the writer reports it on stderr, requests exit 1, and
 * closes the stream, so a reader never sees a gap in `seq` or a result frame
 * that outlived a lost event.
 * @param io - the process-facing effects to write and exit through.
 * @returns the writer; its `failed` flag stays true once any frame failed.
 */
export function createStreamJsonWriter(io: StreamJsonIo): StreamJsonWriter {
  let failed = false
  const write = (frame: StreamJsonFrame): void => {
    if (failed) return
    try {
      io.stdout.write(`${JSON.stringify(frame)}\n`)
    } catch (error: unknown) {
      failed = true
      io.stderr.write(`dsh: stream-json ${frameLabel(frame)} could not be written: ${error instanceof Error ? error.message : String(error)}\n`)
      io.exit(1)
    }
  }
  return {
    event: (event) => { write({ type: 'event', event }) },
    result: (result) => { write({ type: 'result', ...result }) },
    get failed() { return failed },
  }
}
