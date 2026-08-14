/** Memory failure vocabulary. @module @deepseek-ai/dsh-memory/error */

/**
 * Every reason a memory operation fails.
 *
 * Closed on purpose. These name storage-substrate-neutral conditions — a
 * remote note store refuses a malformed name, an aliasing name, and an
 * over-cap body for the same reasons a filesystem does — so a sixth member is
 * the seam's decision, not a provider's. Consumers switch on the code and end
 * in `assertNever`, which an open union would make impossible.
 *
 * Absence is NOT a failure: {@link MemoryRoot.read} answers `undefined` for a
 * name nothing is stored under, because a memory file that was never written
 * is the ordinary first-session state.
 */
export type MemoryErrorCode =
  /** The name does not match the accepted memory-file spelling. */
  | 'INVALID_MEMORY_NAME'
  /** A stored entry differs from the requested name only by letter case. */
  | 'MEMORY_NAME_CONFLICT'
  /**
   * The text exceeds the implementation's configured per-file byte cap. The
   * cap is the implementation's, so the seam cannot state it: instead every
   * implementation MUST name the refused file, the attempted byte count, and
   * the cap in this error's `message`, and MUST keep host paths out of it, so
   * a Consumer may pass that message to a model and teach it the deployment's
   * limit. The name is required because one `write` call is not the only thing
   * a Consumer may have in flight — a Code Mode sub-dispatch writing several
   * notes gets one message per refusal, and an unnamed one says which cap was
   * hit but not which note to shorten.
   */
  | 'MEMORY_TOO_LARGE'
  /** Stored memory could not be read, for a reason other than absence. */
  | 'MEMORY_READ_FAILED'
  /** The backend refused or failed the write; the previous content is unchanged. */
  | 'MEMORY_WRITE_FAILED'

/**
 * Stable failures suitable for model-facing tool results. Consumers route on
 * {@link code}, never on the prototype chain, so a remote implementation may
 * raise a structurally identical error of its own.
 */
export class MemoryError extends Error {
  /** Stable machine-routing failure code. */
  readonly code: MemoryErrorCode

  /**
   * @param message - human-readable failure description without memory bodies or host paths.
   * @param code - the condition that failed the operation.
   * @param options - optional chained cause.
   */
  constructor(message: string, code: MemoryErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'MemoryError'
    this.code = code
  }
}
