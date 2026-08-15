// Proves the shipped composition end to end: a cordis.yml booted through the
// real Loader mounts the local backend under this plugin, a note an earlier
// session stored reaches the next session's first entering batch bounded by the
// documented default budget, and a composition without the backend registers
// nothing at all.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry, { Inbox, agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { MEMORY_INDEX_NAME } from '@deepseek-ai/dsh-memory'
import LocalMemoryStore from '@deepseek-ai/dsh-memory-local'
import SessionStore, { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import * as MemoryContext from '@deepseek-ai/dsh-memory-context'
import { DEFAULT_MEMORY_CONTEXT_MAX_BYTES } from '@deepseek-ai/dsh-memory-context'

let root: string | undefined
let context: Context | undefined
let home: string | undefined
let workspace: string | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  for (const directory of [root, home, workspace]) {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }
  root = undefined
  home = undefined
  workspace = undefined
})

/** An Agent over a real Session whose header names the workspace. */
function agent(cwd: string): Agent {
  const id = SessionId('memory-context-loader')
  const session = Session.create(id, [], { version: SESSION_FORMAT_VERSION, id, createdAt: 1_700_000_000_000, cwd })
  return {
    ctx: new Context(),
    id,
    options: {},
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle',
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => { throw new Error('memory-context enters through the pre-step decision') },
    cancel() {},
    runMaintenance: (task: (signal: AbortSignal) => unknown) => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  } as unknown as Agent
}

/** Boot a cordis.yml mounting this plugin, with the local backend under `memoryHome` when one is given. */
async function boot(memoryHome: string | undefined): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-memory-context-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-session'",
    "- name: '@deepseek-ai/dsh-agent'",
    ...memoryHome === undefined
      ? []
      : [
        "- name: '@deepseek-ai/dsh-memory-local'",
        '  config:',
        `    dshHome: ${JSON.stringify(memoryHome)}`,
      ],
    // No `config`: the budget a deployment does not state is the schema default.
    "- name: '@deepseek-ai/dsh-memory-context'",
    '',
  ].join('\n'))

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-memory-local', LocalMemoryStore],
    ['@deepseek-ai/dsh-memory-context', MemoryContext],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  return ctx
}

/** Drive one entering first step and return what the batch carries. */
async function firstStep(ctx: Context, owner: Agent): Promise<UserMessage[]> {
  const prompt = createUserMessage({ content: [{ type: 'text', text: 'start' }], source: { kind: 'user' } })
  const decision = await agentEvents(ctx, owner).waterfall(
    'agent/pre-step',
    { messages: [prompt], turn: 1, step: 1, signal: AbortSignal.timeout(10_000) },
    () => Promise.resolve({ kind: 'enter' as const, messages: [prompt] }),
  )
  return decision.kind === 'enter' ? decision.messages : []
}

describe('memory-context real Loader composition through cordis.yml', () => {
  it('loads a stored note into the first batch, bounded by the default budget', async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-memory-context-home-'))
    workspace = await mkdtemp(join(tmpdir(), 'dsh-memory-context-ws-'))
    const ctx = await boot(home)
    // Stored by an earlier session; larger than the default budget, so the
    // message this composition builds must be the truncated one.
    const note = `# Index\n${'- a note line that carries real content\n'.repeat(600)}`
    await ctx.memoryStore.root(workspace).write(MEMORY_INDEX_NAME, note)

    const entered = await firstStep(ctx, agent(workspace))

    const memory = entered.filter(message => message.source.kind === 'memory-context')
    expect(memory).toHaveLength(1)
    const text = memory[0]?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(DEFAULT_MEMORY_CONTEXT_MAX_BYTES)
    expect(text).toContain('Persistent memory for this workspace')
    expect(text).toContain(`Memory budget ${String(DEFAULT_MEMORY_CONTEXT_MAX_BYTES)} bytes: ${MEMORY_INDEX_NAME} truncated from`)
  }, 30_000)

  it('injects nothing at all in a composition with no backend', async () => {
    workspace = await mkdtemp(join(tmpdir(), 'dsh-memory-context-ws-'))
    const ctx = await boot(undefined)

    const entered = await firstStep(ctx, agent(workspace))

    expect(entered.filter(message => message.source.kind === 'memory-context')).toHaveLength(0)
  }, 30_000)
})
