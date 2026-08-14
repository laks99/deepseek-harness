/**
 * The model-facing `memory` tool: the Consumer half of the memory seam. It
 * reads, replaces, and lists one workspace's durable notes through
 * `ctx.memoryStore`, and appends the seam's `memory/written` record for every
 * successful write.
 *
 * The tool owns no storage and decides nothing about what a later session
 * loads: the backend decides where notes live
 * (`@deepseek-ai/dsh-memory-local` is the first), and whichever Consumer puts
 * the index into a request owns that.
 *
 * @module @deepseek-ai/dsh-tool-memory
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { assertNever } from '@deepseek-ai/dsh-llm'
import { MEMORY_INDEX_NAME, MEMORY_NAME_PATTERN, MemoryError } from '@deepseek-ai/dsh-memory'
import type { MemoryRoot } from '@deepseek-ai/dsh-memory'
import type { Session } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
// Declaration merge only: makes ctx.systemPrompt visible for the section registration.
import type {} from '@deepseek-ai/dsh-system-prompt'

/** Stable Cordis plugin name. */
export const name = 'tool-memory'
/** Services required before the tool can register. */
export const inject = ['tools', 'systemPrompt']

/** Prompt order of the memory usage policy, beside the other tool-usage sections. */
const PROMPT_ORDER = 117

const PROMPT_TEXT =
  'Save a durable fact to memory when it will still be true and still matter next session — how this '
  + 'project builds, tests, deploys, and is reviewed, and stable preferences the user has stated — '
  + 'never transient task state, secrets, or anything you can read from the repository. '
  + `Keep ${MEMORY_INDEX_NAME} a short index that names each topic file and what it holds, and put the detail in those files.`

const DESCRIPTION =
  'Read and write durable notes for this workspace that survive between sessions. '
  + `${MEMORY_INDEX_NAME} is the index and is always loaded, so keep it short: one line per topic file `
  + 'naming what it holds. Everything else is a topic file you load on demand with `read` when the '
  + 'work touches it. `write` replaces a file in full (there are no partial edits — send the complete '
  + 'text every call), `read` returns one file, and `list` names every stored file with its size. '
  + `File names are ${MEMORY_NAME_PATTERN.source}: letters, digits, \`_\`, and \`-\`, ending in \`.md\`. `
  + 'Memory is per workspace and is not shared with other projects.'

/**
 * The model-facing refusal for one seam failure code.
 *
 * Every code gets its own sentence because they call for different next
 * actions: a rejected name means the model must respell it, an over-cap body
 * means it must write less, and a write failure means the previous content is
 * still current. Backend detail (host paths, stack text) stays out of the
 * model transcript.
 * @param error - the seam failure being reported.
 * @param subject - the memory file the call named, as the model addressed it.
 * @returns the sentence appended to the refusal.
 */
function refusalFor(error: MemoryError, subject: string): string {
  switch (error.code) {
    case 'INVALID_MEMORY_NAME':
      return `${subject} is not an accepted memory file name; use letters, digits, \`_\`, and \`-\` followed by \`.md\`, with no directory.`
    case 'MEMORY_NAME_CONFLICT':
      return `${subject} differs from a stored file only by letter case; run command "list" and either reuse that exact name or choose a distinct one.`
    case 'MEMORY_TOO_LARGE':
      // The seam requires this message to name the attempted byte count and
      // the deployment's cap, and to carry no host path, so passing it through
      // is what teaches the model the limit instead of leaving it to guess.
      return `${error.message} Write a shorter note, and move detail into its own topic file.`
    case 'MEMORY_READ_FAILED':
      return `${subject} could not be read; retry, and continue without it if it keeps failing.`
    case 'MEMORY_WRITE_FAILED':
      return `${subject} was not stored, so nothing changed; retry once before giving up.`
    /* v8 ignore next -- closed-union exhaustiveness guard */
    default:
      return assertNever(error.code, 'memory failure code')
  }
}

/**
 * Re-raise a seam failure as the model-facing refusal, and every other failure
 * unchanged — an implementation crash is not a refusal the model can act on.
 * @param error - whatever the store rejected with.
 * @param subject - the memory file the call named, as the model addressed it.
 * @returns never; it always throws.
 */
function rethrowAsRefusal(error: unknown, subject: string): never {
  if (!(error instanceof MemoryError)) throw error
  throw new Error(refusalFor(error, subject), { cause: error })
}

/**
 * The tool's model-facing parameters. Declared here rather than inline so the
 * helpers below take the same argument type `execute` receives — the registry
 * has already enforced the command enum, so no helper re-narrows a string.
 */
const PARAMETERS = {
  command: {
    type: 'string',
    required: true,
    enum: ['read', 'write', 'list'],
    description: 'read (return one file) | write (replace one file in full) | list (name every stored file).',
  },
  name: {
    type: 'string',
    description: `The memory file, for example ${MEMORY_INDEX_NAME}. Required for read and write; rejected for list.`,
  },
  text: {
    type: 'string',
    description: 'The COMPLETE next content of the file. Required for write; rejected otherwise.',
  },
} as const satisfies ParameterSchemaSpec

/** One validated `memory` call's arguments, as `execute` receives them. */
type MemoryArgs = InferArgs<typeof PARAMETERS>

/** One `memory` call's result, discriminated by the command that produced it. */
type MemoryToolValue =
  | { command: 'read'; name: string; text: string }
  | { command: 'write'; name: string; bytes: number }
  | { command: 'list'; entries: { name: string; bytes: number }[] }

/** Model-facing output schema; each branch carries only what its command produces. */
const OUTPUT_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: { type: 'string', required: true, const: 'read' },
        name: { type: 'string', required: true },
        text: { type: 'string', required: true },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: { type: 'string', required: true, const: 'write' },
        name: { type: 'string', required: true },
        bytes: { type: 'integer', required: true },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: { type: 'string', required: true, const: 'list' },
        entries: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string', required: true },
              bytes: { type: 'integer', required: true },
            },
          },
        },
      },
    },
  ],
} as const

/**
 * The name a read or write call must supply.
 * @param args - the validated tool arguments.
 * @returns the requested memory file name.
 */
function requireName(args: MemoryArgs): string {
  if (args.name === undefined) {
    throw new Error(`memory ${args.command} requires \`name\`: name the memory file, for example ${MEMORY_INDEX_NAME}.`)
  }
  return args.name
}

/**
 * Refuse content on a command that stores none. The schema says `text` is for
 * `write` alone, and a call carrying it elsewhere means the model believed it
 * was saving something; answering with the file it asked to read would hide
 * that the content went nowhere.
 * @param args - the validated tool arguments.
 */
function rejectText(args: MemoryArgs): void {
  if (args.text !== undefined) {
    throw new Error(`memory ${args.command} takes no \`text\`: it stores nothing, and command "write" is what replaces a file.`)
  }
}

/**
 * Read one memory file.
 * @param root - the workspace's memory root.
 * @param args - the validated tool arguments.
 * @returns the file's name and complete content.
 */
async function readCommand(root: MemoryRoot, args: MemoryArgs): Promise<MemoryToolValue> {
  const memoryName = requireName(args)
  rejectText(args)
  const text = await root.read(memoryName).catch((error: unknown) => {
    rethrowAsRefusal(error, `memory file ${memoryName}`)
  })
  if (text === undefined) {
    throw new Error(`memory ${memoryName} is not stored for this workspace; run command "list" to see what is.`)
  }
  return { command: 'read', name: memoryName, text }
}

/**
 * Replace one memory file and record the write.
 *
 * The record is appended at the commit point: the content is durable by the
 * time the record claims it was written, and a refused write appends nothing.
 * The digest is taken over the text this call sent, which is what the store
 * persists verbatim, so a later reader can tell whether the file it reads back
 * is still the content this record describes.
 *
 * @param root - the workspace's memory root.
 * @param args - the validated tool arguments.
 * @param session - the owning agent's session, which records the write.
 * @returns the file's name and the written byte length.
 */
async function writeCommand(root: MemoryRoot, args: MemoryArgs, session: Session): Promise<MemoryToolValue> {
  const memoryName = requireName(args)
  if (args.text === undefined) {
    throw new Error('memory write requires `text`: send the complete next content of the file.')
  }
  const text = args.text
  await root.write(memoryName, text).catch((error: unknown) => {
    rethrowAsRefusal(error, `memory file ${memoryName}`)
  })
  const bytes = Buffer.byteLength(text, 'utf8')
  session.append('memory/written', {
    name: memoryName,
    bytes,
    digest: createHash('sha256').update(text, 'utf8').digest('hex'),
  }, { ignorable: true })
  return { command: 'write', name: memoryName, bytes }
}

/**
 * List every stored memory file.
 * @param root - the workspace's memory root.
 * @param args - the validated tool arguments.
 * @returns every stored file with its byte length.
 */
async function listCommand(root: MemoryRoot, args: MemoryArgs): Promise<MemoryToolValue> {
  if (args.name !== undefined) {
    throw new Error('memory list takes no `name`: it names every stored file, and command "read" returns one.')
  }
  rejectText(args)
  const entries = await root.list().catch((error: unknown) => {
    rethrowAsRefusal(error, 'this workspace\'s memory')
  })
  return { command: 'list', entries: entries.map(entry => ({ name: entry.name, bytes: entry.bytes })) }
}

/**
 * Register the `memory` tool and its usage policy while a memory backend is
 * mounted.
 *
 * The registration is conditional rather than failing loud, because the store
 * is what makes the capability exist at all: a composition without one has no
 * memory to offer, and a tool that always refuses would spend catalog tokens
 * on every request to say so. The prompt section is registered in the same
 * scope, so the model is never told to keep an index it cannot write.
 * @param ctx - registrant context carrying the tool registry and the system prompt.
 */
export function apply(ctx: Context): void {
  ctx.inject(['memoryStore'], (storeCtx) => {
    storeCtx.systemPrompt.section({ name: 'tool:memory', order: PROMPT_ORDER, text: PROMPT_TEXT })
    storeCtx.tools.register(defineTool({
      name: 'memory',
      description: DESCRIPTION,
      parameters: PARAMETERS,
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => {
          switch (value.command) {
            case 'read':
              return [{ type: 'text', text: value.text }]
            case 'write':
              return [{ type: 'text', text: `Memory ${value.name} saved (${String(value.bytes)} bytes).` }]
            case 'list':
              return [{
                type: 'text',
                text: value.entries.length === 0
                  ? 'No memory is stored for this workspace yet.'
                  : value.entries.map(entry => `${entry.name} (${String(entry.bytes)} bytes)`).join('\n'),
              }]
            /* v8 ignore next -- exhaustive over the output schema's closed union; unreachable. */
            default:
              return assertNever(value, 'tool-memory output')
          }
        },
      },
      execute(args, exec) {
        // Memory belongs to the directory the session works in; a caller with
        // no session header falls back to this process's directory, which is
        // the same workspace for every local composition.
        const root = storeCtx.memoryStore.root(exec.agent?.session.header.cwd ?? process.cwd())
        switch (args.command) {
          case 'read':
            return readCommand(root, args)
          case 'write': {
            if (!exec.agent) {
              // Every write must be logged where it happened, and a caller
              // with no session has nowhere to record it.
              throw new Error('memory write requires an owning agent session')
            }
            return writeCommand(root, args, exec.agent.session)
          }
          case 'list':
            return listCommand(root, args)
          /* v8 ignore next -- closed-union exhaustiveness guard */
          default:
            return assertNever(args.command, 'memory command')
        }
      },
      // A write is a mutation, so a UI treats it as an edit; read and list only
      // look. No `locations`: the notes live under an opaque per-workspace
      // directory below DSH_HOME, not at a path in the working tree.
      presentCall: (args): GenericCallView => ({
        card: 'generic',
        title: args.command === 'list' ? 'List memory' : `${args.command === 'read' ? 'Read' : 'Save'} memory ${args.name ?? ''}`.trimEnd(),
        kind: args.command === 'write' ? 'edit' : 'other',
      }),
    }))
  })
}
