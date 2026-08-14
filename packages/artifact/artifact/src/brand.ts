/** Artifact identifier brand. @module @deepseek-ai/dsh-artifact/brand */

import type { Branded } from '@deepseek-ai/dsh-brand'

/** Opaque identifier for one artifact's whole version chain, stable across saves. */
export type ArtifactId = Branded<'ArtifactId'>

/**
 * Brand a backend-produced artifact identifier.
 * @param value - opaque identifier minted by an implementation.
 * @returns the branded identifier.
 */
export function ArtifactId(value: string): ArtifactId {
  return value as ArtifactId
}
