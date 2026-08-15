/**
 * Artifact serving: turns one stored artifact into the HTTP response a viewer
 * renders, and one storage-seam refusal into its status. The response is the
 * only place model-authored markup becomes a page a browser executes, so the
 * sandboxing header set is fixed here rather than configured.
 * @module @deepseek-ai/dsh-host-apiproxy/src/artifact-download
 */

import { ArtifactError } from '@deepseek-ai/dsh-artifact'
import type { ArtifactErrorCode, StoredArtifact } from '@deepseek-ai/dsh-artifact'
import { assertNever } from '@deepseek-ai/dsh-llm'

/**
 * Sandboxing headers every artifact response carries. A security invariant,
 * not a deployment choice: the body is model-authored text served from the
 * harness origin, so the sandbox directive drops it into an opaque origin
 * (no same-origin storage, cookies, or gateway calls) while `allow-scripts`
 * keeps a self-contained interactive page working, and `default-src 'none'`
 * plus the inline style/script and `data:` image allowances make the page
 * self-contained: it can style and script itself and show embedded images, but
 * reaches no network target at all.
 */
const ARTIFACT_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':
    "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'unsafe-inline'",
  // The media type is the record's own; refusing content sniffing keeps a
  // markdown or text artifact from being re-interpreted as HTML.
  'x-content-type-options': 'nosniff',
}

/**
 * The HTTP status for one storage-seam refusal.
 *
 * Read-path codes carry the caller's fault: an identifier no backend could
 * have minted is a bad request, and a well-formed one naming nothing is a
 * miss. Every other code is a server-side condition — including the three the
 * save path raises, which a read cannot produce but the closed union still
 * requires an answer for.
 * @param code - the stable failure code the seam raised.
 * @returns the status the carrier answers with.
 */
export function artifactErrorStatus(code: ArtifactErrorCode): number {
  switch (code) {
    case 'INVALID_ARTIFACT_ID':
      return 400
    case 'ARTIFACT_NOT_FOUND':
      return 404
    case 'ARTIFACT_CORRUPT':
    case 'ARTIFACT_READ_FAILED':
    case 'INVALID_ARTIFACT_NAME':
    case 'ARTIFACT_TOO_LARGE':
    case 'ARTIFACT_WRITE_FAILED':
      return 500
    /* v8 ignore next -- closed-union exhaustiveness guard */
    default:
      return assertNever(code, 'artifact failure code')
  }
}

/**
 * Answer one artifact read failure without echoing backend detail, which may
 * carry absolute host paths into a browser error bar.
 * @param error - whatever the store rejected with.
 * @returns the refusal response.
 */
export function artifactErrorResponse(error: unknown): Response {
  if (!(error instanceof ArtifactError)) {
    return new Response('artifact could not be served', { status: 500 })
  }
  const status = artifactErrorStatus(error.code)
  return new Response(status === 404 ? 'artifact not found' : `artifact request refused (${error.code})`, { status })
}

/**
 * Answer one stored artifact verbatim.
 * @param artifact - the stored version, metadata and body together.
 * @returns the 200 response carrying the exact stored bytes.
 */
export function artifactResponse(artifact: StoredArtifact): Response {
  const body = new TextEncoder().encode(artifact.text)
  return new Response(body, {
    headers: {
      'content-type': `${artifact.mediaType}; charset=utf-8`,
      'content-length': String(body.byteLength),
      ...ARTIFACT_SECURITY_HEADERS,
    },
  })
}
