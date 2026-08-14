/**
 * downloads domain zod schemas. The download surface has no wire
 * envelope: the request arrives as path segments and query parameters (all
 * strings), so each request schema parses the raw string record into its
 * method's exact request shape. SessionId brand cast point: sessionIdSchema,
 * and only there (hosted in sessions.schema like every other cast);
 * ArtifactId is this domain's own cast, below.
 */

import { z } from 'zod'
import type { ArtifactId } from '@deepseek-ai/dsh-artifact'
import type { DownloadsApi } from './downloads.ts'
import { sessionIdSchema } from './sessions.schema.ts'

/** ArtifactId: one brand cast after non-empty string validation (the only cast point in this domain). */
export const artifactIdSchema = z.string().min(1) as unknown as z.ZodType<ArtifactId>

/**
 * session.export query params → the sessionLog request. `includeDescendants`
 * accepts exactly `true`/`false`/absent; any other value is rejected (400) so
 * a misspelled flag cannot silently under-export.
 */
export const sessionLogQuerySchema = z
  .object({
    sessionId: sessionIdSchema,
    includeDescendants: z.union([z.literal('true'), z.literal('false')]).optional(),
  })
  .transform(query => ({
    sessionId: query.sessionId,
    ...(query.includeDescendants === 'true' ? { includeDescendants: true } : {}),
  })) satisfies z.ZodType<Parameters<DownloadsApi['sessionLog']>[0]>

/**
 * The artifact route's path segment and query params → the artifact request.
 * `version` is a decimal counter from `1`; any other spelling is rejected
 * (400) rather than ignored, so a mistyped pin cannot silently serve a
 * version the caller did not ask for.
 */
export const artifactRequestSchema = z
  .object({
    artifactId: artifactIdSchema,
    version: z.string().regex(/^[1-9][0-9]*$/).optional(),
  })
  .transform(request => ({
    artifactId: request.artifactId,
    ...(request.version === undefined ? {} : { version: Number(request.version) }),
  })) satisfies z.ZodType<Parameters<DownloadsApi['artifact']>[0]>
