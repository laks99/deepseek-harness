/** The artifact text-media vocabulary. @module @deepseek-ai/dsh-artifact/media */

/**
 * Media types one artifact version may carry, in the order a chooser presents
 * them. Every member is UTF-8 text a viewer can render without decoding a
 * container format; binary media needs its own lifecycle and is out of scope.
 */
export const ARTIFACT_MEDIA_TYPES = ['text/html', 'text/markdown', 'text/plain'] as const

/** One member of the artifact text-media vocabulary. */
export type ArtifactMediaType = typeof ARTIFACT_MEDIA_TYPES[number]

/**
 * Narrow an untrusted value to the artifact media vocabulary.
 * @param value - value read from a durable file, a model tool call, or a session log.
 * @returns whether this build can render the value as an artifact media type.
 */
export function isArtifactMediaType(value: unknown): value is ArtifactMediaType {
  return (ARTIFACT_MEDIA_TYPES as readonly unknown[]).includes(value)
}
