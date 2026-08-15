/**
 * Service Definition for the artifact storage capability seam (`ctx.artifactStore`): an
 * abstract service defining WHAT an artifact backend does — keep a named,
 * versioned text deliverable under a stable identity and hand back metadata a
 * viewer can address — without saying HOW. Implementations subclass
 * {@link ArtifactStore} and register as the `artifactStore` service;
 * `@deepseek-ai/dsh-artifact-local` (host filesystem below `DSH_HOME`) is the
 * first, and a remote object store is the anticipated second, which is why the
 * Service Definition ships as its own package.
 *
 * The seam owns identity, the text-media vocabulary, and the `artifact/saved`
 * log event. It owns NO retention policy, NO rendering, and NO serving route:
 * a backend decides where bytes live, and a Consumer decides how a viewer
 * reaches them.
 *
 * @module @deepseek-ai/dsh-artifact
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { ArtifactRecord, SaveArtifact, StoredArtifact } from './types.ts'
import type { ArtifactId } from './brand.ts'
import type { ArtifactMediaType } from './media.ts'

export { ArtifactId } from './brand.ts'
export { ArtifactError } from './error.ts'
export type { ArtifactErrorCode } from './error.ts'
export { ARTIFACT_MEDIA_TYPES, isArtifactMediaType } from './media.ts'
export type { ArtifactMediaType } from './media.ts'
export type { ArtifactRecord, SaveArtifact, StoredArtifact } from './types.ts'

/** One published artifact version, as recorded in the session log. */
export interface ArtifactSavedEventData {
  /** Identifier of the version chain the save published into. */
  readonly artifactId: ArtifactId
  /** Display name carried by the published version. */
  readonly name: string
  /** Media type of the published version's text. */
  readonly mediaType: ArtifactMediaType
  /** Exact UTF-8 byte length of the published version's text. */
  readonly bytes: number
  /** One-based version counter the save published. */
  readonly version: number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    artifactStore: ArtifactStore
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * One artifact version reached durable storage — log-only audit (like
     * `permission/preset`; NOT a surface event, carries no `surfaceOp`),
     * appended once per successful save and marked ignorable because losing it
     * cannot change how the rest of the log reconstructs. The record names the
     * version that was published, not the artifact's current state: a reader
     * folds the highest `version` per `artifactId` to learn what a viewer would
     * show. The body itself stays in the store, so replaying the log never
     * re-admits artifact bytes into the model transcript.
     * @param data - published version identity, display name, media type, byte length, and version counter.
     */
    'artifact/saved': ArtifactSavedEventData
  }
}

/**
 * Abstract artifact storage service. Subclass, implement {@link save},
 * {@link read}, and {@link list}, then load the subclass as a plugin — it
 * registers as `ctx.artifactStore` (one implementation per context; loading a
 * second throws, cordis' standard duplicate-service behavior).
 *
 * Semantics every implementation must honor:
 * - {@link save} persists the FULL `text` verbatim and publishes it atomically:
 *   a failed save leaves the previously published version readable and adds no
 *   partially visible one.
 * - An identifier is minted by {@link save}; reusing one publishes the NEXT
 *   version of that artifact, and {@link read} is latest-wins. Reusing an
 *   identifier that names no stored artifact is refused, never treated as a
 *   creation.
 * - {@link read} refuses an identifier that the implementation did not mint,
 *   rather than resolving it against storage.
 * - {@link list} returns one record per artifact — its latest version — most
 *   recently updated first.
 */
export abstract class ArtifactStore extends Service {
  constructor(ctx: Context) {
    super(ctx, 'artifactStore')
  }

  /**
   * Publish one artifact version and return its record.
   * @param input - display name, media type, complete text, and an existing identifier when versioning.
   * @returns the published record; rejects on a refused request or a storage failure.
   */
  abstract save(input: SaveArtifact): Promise<ArtifactRecord>

  /**
   * Read one artifact's latest version, verified against its published record.
   * @param artifactId - identifier returned by a previous {@link save}.
   * @returns the latest record and its complete text; rejects when the identifier is
   *   malformed, names no stored artifact, or the stored version fails verification.
   */
  abstract read(artifactId: ArtifactId): Promise<StoredArtifact>

  /**
   * List every stored artifact's latest version.
   * @returns the records, most recently updated first; empty when nothing is stored.
   */
  abstract list(): Promise<ArtifactRecord[]>
}

export default ArtifactStore
