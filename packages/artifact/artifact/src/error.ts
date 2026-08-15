/** Artifact failure vocabulary. @module @deepseek-ai/dsh-artifact/error */

/**
 * Every reason an artifact operation fails.
 *
 * Closed on purpose. These name storage-substrate-neutral conditions — a
 * remote object store refuses a malformed identifier, an over-cap body, and a
 * missing or corrupt object for the same reasons a filesystem does — so an
 * eighth member is the seam's decision, not a provider's. Consumers switch on
 * the code and end in `assertNever`, which an open union would make impossible.
 */
export type ArtifactErrorCode =
  /** The identifier is not one the implementation could have minted. */
  | 'INVALID_ARTIFACT_ID'
  /** Nothing usable remains of the display name once path and control characters are removed. */
  | 'INVALID_ARTIFACT_NAME'
  /** The body exceeds the implementation's configured size cap. */
  | 'ARTIFACT_TOO_LARGE'
  /** The identifier is well formed but names no stored artifact. */
  | 'ARTIFACT_NOT_FOUND'
  /** Stored data contradicts its published record, or cannot be interpreted at all. */
  | 'ARTIFACT_CORRUPT'
  /** The backend could not be read, for a reason other than absence. */
  | 'ARTIFACT_READ_FAILED'
  /** The backend refused or failed the write; no new version became visible. */
  | 'ARTIFACT_WRITE_FAILED'

/**
 * Stable failures suitable for host RPC error mapping and model-facing tool
 * results. Consumers route on {@link code}, never on the prototype chain, so a
 * remote implementation may raise a structurally identical error of its own.
 */
export class ArtifactError extends Error {
  /** Stable machine-routing failure code. */
  readonly code: ArtifactErrorCode

  /**
   * @param message - human-readable failure description without artifact bodies or host paths.
   * @param code - the condition that failed the operation.
   * @param options - optional chained cause.
   */
  constructor(message: string, code: ArtifactErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ArtifactError'
    this.code = code
  }
}
