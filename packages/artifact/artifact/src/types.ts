/** Durable artifact vocabulary. @module @deepseek-ai/dsh-artifact/types */

import type { ArtifactId } from './brand.ts'
import type { ArtifactMediaType } from './media.ts'

/** Published metadata for one artifact's latest version. */
export interface ArtifactRecord {
  /** Opaque identifier of the whole version chain; never a filesystem path or bearer URL. */
  artifactId: ArtifactId
  /** Display name stripped of local path information; never interpreted as a path. */
  name: string
  /** Media type of this version's text. */
  mediaType: ArtifactMediaType
  /** Exact UTF-8 byte length of this version's text. */
  bytes: number
  /** Unix milliseconds at which this version was published. */
  updatedAt: number
  /** One-based version counter; the first save of an identifier is `1`. */
  version: number
}

/** Request to publish one artifact version. */
export interface SaveArtifact {
  /** Display name for the version; implementations strip path information from it. */
  name: string
  /** Media type of `text`. */
  mediaType: ArtifactMediaType
  /** The complete artifact body as UTF-8 text. */
  text: string
  /** Existing identifier to publish a new version of; omitted mints a new artifact. */
  artifactId?: ArtifactId
}

/** One artifact's latest version, metadata and body together. */
export interface StoredArtifact extends ArtifactRecord {
  /** The version's complete body, verified against {@link ArtifactRecord.bytes}. */
  text: string
}
