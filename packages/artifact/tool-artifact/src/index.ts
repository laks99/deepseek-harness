/**
 * The model-facing `artifact` tool: the Consumer half of the artifact storage
 * seam. It publishes a named, versioned text deliverable through
 * `ctx.artifactStore`, appends the seam's `artifact/saved` record, and answers
 * the model with ONE line naming the published version — a URL where a viewer
 * can open it when this composition serves artifacts over HTTP, and the
 * identifier alone where it does not.
 *
 * The tool owns no storage and no route: the backend decides where bytes live
 * (`@deepseek-ai/dsh-artifact-local` is the first), and the API gateway's
 * `GET /api/artifact/<id>` serves them.
 *
 * @module @deepseek-ai/dsh-tool-artifact
 */

import type { Context } from '@deepseek-ai/cordis'
import { ARTIFACT_MEDIA_TYPES, ArtifactError, ArtifactId } from '@deepseek-ai/dsh-artifact'
import type { ArtifactErrorCode, ArtifactMediaType, ArtifactRecord, ArtifactStore, SaveArtifact } from '@deepseek-ai/dsh-artifact'
import { assertNever } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
// Type-only: resolves the optional `webServer` service read at call time.
import type {} from '@deepseek-ai/dsh-host-webserver'

/** Stable Cordis plugin name. */
export const name = 'tool-artifact'
/** Services required before the tool can register. */
export const inject = ['tools']

/** Media type a `create` publishes when the model names none. */
const DEFAULT_MEDIA_TYPE: ArtifactMediaType = 'text/html'

// Display-only mirror of the webserver schema's loopback host, matching the
// URL line `dsh web` prints. Not a source of truth — the schema is — and an
// all-interfaces bind is still reached locally through it.
const LOOPBACK_HOST = '127.0.0.1'

/** Path the API gateway serves one artifact's latest version under. */
const ARTIFACT_ROUTE = '/api/artifact'

const DESCRIPTION =
  'Publish a self-contained document for the user to read: a full HTML page, a markdown '
  + 'document, or plain text. Use it for a deliverable the user will open and keep — a report, '
  + 'a summary, a standalone page — not for source files that belong in the working directory '
  + '(write those with the filesystem tools) and not for a short answer that belongs in your reply. '
  + '`create` publishes a new document and returns its identifier; `update` publishes the next '
  + 'version of an existing one, replacing the whole text (there are no partial edits — send the '
  + 'complete document every call). Send only self-contained text: the document is displayed with '
  + 'no network access, so inline every style and script and embed images as data URIs. Links, '
  + 'forms, and downloads inside the document do not work, so do not rely on them. A markdown '
  + 'document downloads instead of rendering in the browser; use text/html when the user should '
  + 'read the page directly. '
  + 'The result is one line naming the published version and where the user can open it.'

/** One published version, as the tool reports it to the model. */
interface ArtifactToolValue {
  artifactId: string
  name: string
  version: number
  bytes: number
  url?: string
}

/**
 * The model-facing refusal for one seam failure code.
 *
 * Every code gets its own sentence because they call for different next
 * actions: a malformed identifier means the model invented one, an over-cap
 * body means it must publish less text, and a write failure means the previous
 * version is still current. Backend detail (host paths, stack text) stays out
 * of the model transcript.
 * @param code - the stable failure code the seam raised.
 * @param subject - the artifact the call named, as the model addressed it.
 * @returns the sentence appended to the refusal.
 */
function refusalFor(code: ArtifactErrorCode, subject: string): string {
  switch (code) {
    case 'INVALID_ARTIFACT_ID':
      return `${subject} is not an artifact identifier this deployment minted; publish a new artifact with command "create" instead of guessing one.`
    case 'INVALID_ARTIFACT_NAME':
      return `the name for ${subject} contains no usable characters; give it a plain display name.`
    case 'ARTIFACT_TOO_LARGE':
      return `the text for ${subject} exceeds the size this deployment accepts; publish a shorter document.`
    case 'ARTIFACT_NOT_FOUND':
      return `${subject} names no stored artifact; publish a new one with command "create".`
    case 'ARTIFACT_CORRUPT':
      return `the stored copy no longer matches its published record for ${subject}; publish a new artifact with command "create".`
    case 'ARTIFACT_READ_FAILED':
      return `${subject} could not be read; retry, and publish a new artifact with command "create" if it keeps failing.`
    case 'ARTIFACT_WRITE_FAILED':
      return `${subject} was not published, so nothing changed; retry once before giving up.`
    /* v8 ignore next -- closed-union exhaustiveness guard */
    default:
      return assertNever(code, 'artifact failure code')
  }
}

/**
 * Re-raise a seam failure as the model-facing refusal, and every other failure
 * unchanged — an implementation crash is not a refusal the model can act on.
 * @param error - whatever the store rejected with.
 * @param subject - the artifact the call named, as the model addressed it.
 * @returns never; it always throws.
 */
function rethrowAsRefusal(error: unknown, subject: string): never {
  if (!(error instanceof ArtifactError)) throw error
  throw new Error(refusalFor(error.code, subject), { cause: error })
}

/**
 * The URL a viewer opens this artifact at, when this composition serves them.
 *
 * Read at CALL time, not registration time: the tool must work unchanged in a
 * headless composition that mounts no server, and the port is only known after
 * the server binds.
 * @param ctx - the registrant context carrying the optional `webServer` service.
 * @param artifactId - the published chain's identifier.
 * @returns the absolute loopback URL, or undefined with no server mounted.
 */
function servedUrl(ctx: Context, artifactId: string): string | undefined {
  const port = ctx.get('webServer')?.port
  return port === undefined ? undefined : `http://${LOOPBACK_HOST}:${String(port)}${ARTIFACT_ROUTE}/${artifactId}`
}

/**
 * Project one published record into the tool's canonical value.
 * @param record - the record the store published.
 * @param url - the viewer URL, when this composition serves artifacts.
 * @returns the canonical value declared by the output schema.
 */
function toValue(record: ArtifactRecord, url: string | undefined): ArtifactToolValue {
  return {
    artifactId: record.artifactId,
    name: record.name,
    version: record.version,
    bytes: record.bytes,
    ...url === undefined ? {} : { url },
  }
}

/**
 * The tool's model-facing parameters. Declared here rather than inline so the
 * helpers below take the same argument type `execute` receives — the registry
 * has already validated the enums, so no helper re-narrows a string.
 */
const PARAMETERS = {
  command: {
    type: 'string',
    required: true,
    enum: ['create', 'update'],
    description: 'create (publish a new document) | update (publish the next version of an existing one).',
  },
  name: {
    type: 'string',
    description: 'Display name shown to the user. Required for create; on update it renames, and is otherwise carried over.',
  },
  artifact_id: {
    type: 'string',
    description: 'Identifier a previous call returned. Required for update; rejected for create.',
  },
  media_type: {
    type: 'string',
    enum: [...ARTIFACT_MEDIA_TYPES],
    description: `Media type of \`text\`. Defaults to ${DEFAULT_MEDIA_TYPE} on create; carried over on update.`,
  },
  text: {
    type: 'string',
    required: true,
    description: 'The COMPLETE document. It replaces the previous version in full.',
  },
} as const satisfies ParameterSchemaSpec

/** One validated `artifact` call's arguments, as `execute` receives them. */
type ArtifactArgs = InferArgs<typeof PARAMETERS>

/**
 * Build the save request for a `create`.
 * @param args - the validated tool arguments.
 * @returns the complete save request for a new artifact.
 */
function createRequest(args: ArtifactArgs): SaveArtifact {
  if (args.name === undefined) {
    throw new Error('artifact create requires `name`: give the document a display name.')
  }
  if (args.artifact_id !== undefined) {
    throw new Error('artifact create mints a new artifact and takes no `artifact_id`: use command "update" to publish a new version of an existing one.')
  }
  return { name: args.name, mediaType: args.media_type ?? DEFAULT_MEDIA_TYPE, text: args.text }
}

/**
 * Build the save request for an `update`, reading the previous version only
 * when the call leaves the name or media type to carry over.
 * @param store - the mounted artifact backend.
 * @param args - the validated tool arguments.
 * @returns the complete save request for the next version.
 */
async function updateRequest(store: ArtifactStore, args: ArtifactArgs): Promise<SaveArtifact> {
  const suppliedId = args.artifact_id
  if (suppliedId === undefined) {
    throw new Error('artifact update requires `artifact_id`: pass the identifier a previous create returned, or use command "create".')
  }
  const artifactId = ArtifactId(suppliedId)
  if (args.name !== undefined && args.media_type !== undefined) {
    return { name: args.name, mediaType: args.media_type, text: args.text, artifactId }
  }
  // The seam exposes no metadata-only read, so carrying either field over
  // costs one full read of the version being replaced.
  const previous = await store.read(artifactId).catch((error: unknown) => {
    rethrowAsRefusal(error, `artifact ${suppliedId}`)
  })
  return {
    name: args.name ?? previous.name,
    mediaType: args.media_type ?? previous.mediaType,
    text: args.text,
    artifactId,
  }
}

/**
 * Resolve the save request for one call.
 * @param store - the mounted artifact backend.
 * @param args - the validated tool arguments.
 * @returns the complete save request.
 */
function resolveSave(store: ArtifactStore, args: ArtifactArgs): Promise<SaveArtifact> {
  switch (args.command) {
    case 'create':
      return Promise.resolve(createRequest(args))
    case 'update':
      return updateRequest(store, args)
    /* v8 ignore next -- closed-union exhaustiveness guard */
    default:
      return assertNever(args.command, 'artifact command')
  }
}

/**
 * Register the `artifact` tool while an artifact backend is mounted.
 *
 * The registration is conditional rather than failing loud, because the store
 * is what makes the capability exist at all: a composition without one has no
 * artifacts to offer, and a tool that always refuses would spend catalog
 * tokens on every request to say so.
 * @param ctx - registrant context carrying the tool registry.
 */
export function apply(ctx: Context): void {
  ctx.inject(['artifactStore'], (storeCtx) => {
    storeCtx.tools.register(defineTool({
      name: 'artifact',
      description: DESCRIPTION,
      parameters: PARAMETERS,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            artifactId: { type: 'string', required: true },
            name: { type: 'string', required: true },
            version: { type: 'integer', required: true },
            bytes: { type: 'integer', required: true },
            url: { type: 'string' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.url === undefined
            ? `Artifact ${value.name} v${String(value.version)} saved (id ${value.artifactId})`
            : `Artifact ${value.name} v${String(value.version)}: ${value.url}`,
        }],
      },
      async execute(args, exec) {
        if (!exec.agent) {
          // Every published version must be logged where it happened, and a
          // caller with no session has nowhere to record it.
          throw new Error('artifact requires an owning agent session')
        }
        const store = storeCtx.artifactStore
        const request = await resolveSave(store, args)
        const record = await store.save(request).catch((error: unknown) => {
          rethrowAsRefusal(error, args.artifact_id === undefined ? `artifact "${request.name}"` : `artifact ${args.artifact_id}`)
        })
        // Appended at the commit point: the version is durable by the time the
        // record claims it was published.
        exec.agent.session.append('artifact/saved', {
          artifactId: record.artifactId,
          name: record.name,
          mediaType: record.mediaType,
          bytes: record.bytes,
          version: record.version,
        }, { ignorable: true })
        return toValue(record, servedUrl(storeCtx, record.artifactId))
      },
      // A published artifact is a mutation, so a UI treats it as an edit. It
      // carries no `locations`: the bytes live in the store under an opaque
      // identifier, not at a filesystem path a UI could open.
      presentCall: (args): GenericCallView => ({
        card: 'generic',
        title: args.command === 'create'
          ? `Create artifact ${args.name ?? ''}`.trimEnd()
          : `Update artifact ${args.artifact_id ?? ''}`.trimEnd(),
        kind: 'edit',
      }),
    }))
  })
}
