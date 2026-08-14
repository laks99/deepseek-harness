/**
 * downloads domain contract: host-only download surfaces — the GET-download
 * channel family, the mirror of the SSE-stream `events` domain. No wire
 * envelope: the carrier's GET routes answer these directly, and the browser
 * `IApiClient` never exposes them.
 */

import type { ArtifactId } from '@deepseek-ai/dsh-artifact'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Host-only download surfaces (no wire envelope; absent from IApiClient). */
export interface DownloadsApi {
  /**
   * Stream one session-log ZIP — the root artifact verbatim plus each subagent
   * descendant's — as an attachment response. The carrier's GET route answers
   * this directly; the browser never calls it.
   * @param request - the root session id and whether to include descendants.
   * @param signal - cancellation for the underlying reads.
   * @returns the ZIP attachment response; missing services answer 500 and a
   * missing root session 404 before any byte is produced.
   */
  sessionLog(
    request: { sessionId: SessionId; includeDescendants?: boolean },
    signal: AbortSignal,
  ): Promise<Response>

  /**
   * Serve one stored artifact's latest version as a viewable page: the exact
   * stored bytes under the record's media type and a fixed sandboxing header
   * set. The carrier's GET route answers this directly; the browser never
   * calls it, and no anonymous-caller fence beyond the shared `/api` one
   * applies — an artifact is a deliverable meant to be opened.
   * @param request - the artifact identifier, plus the version the caller
   *   expects to receive; a pin naming any version other than the stored
   *   latest is refused rather than answered with different bytes.
   * @param signal - cancellation for the underlying read.
   * @returns the artifact response; a missing store answers 500, a malformed
   *   identifier 400, and an unknown identifier or version 404.
   */
  artifact(
    request: { artifactId: ArtifactId; version?: number },
    signal: AbortSignal,
  ): Promise<Response>
}
