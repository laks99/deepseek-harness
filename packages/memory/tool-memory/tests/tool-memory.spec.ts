/**
 * Drives the REAL plugin body: mounts `dsh-tool-memory` on a real `ToolRuntime`
 * over an in-memory `MemoryStore` subclass, and invokes the registered `memory`
 * tool through `ctx.tools.execute` with a fake parent Agent carrying a real
 * `Session` — so the model-visible lines and the `memory/written` record the
 * tool appends are observed as the loop sees them.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MEMORY_INDEX_NAME, MemoryError, MemoryStore, caseCollision, ensureMemoryName } from '@deepseek-ai/dsh-memory'
import type { MemoryEntry, MemoryErrorCode, MemoryRoot } from '@deepseek-ai/dsh-memory'

import * as tool from '../src/index.ts'

const testToolSignal = new AbortController().signal
const WORKSPACE = '/work/project'

/** The stub's per-file cap, small enough to trip from a test-sized note. */
const STUB_CAP = 32

/** In-memory backend with the seam's read/write/list semantics, per workspace. */
class StubStore extends MemoryStore {
  readonly files = new Map<string, Map<string, string>>()
  /** Failure the next operation raises instead of its normal result. */
  failWith: MemoryErrorCode | undefined

  root(cwd: string): MemoryRoot {
    const files = this.files.get(cwd) ?? new Map<string, string>()
    this.files.set(cwd, files)
    const refuse = (): void => {
      if (this.failWith !== undefined) {
        const code = this.failWith
        this.failWith = undefined
        // MEMORY_TOO_LARGE is the one code whose message the seam obliges an
        // implementation to fill in, so the stub words it the way a real
        // backend must; every other code's message is the tool's to replace.
        throw new MemoryError(
          code === 'MEMORY_TOO_LARGE'
            ? `Memory file deploy.md is 100 bytes, above the configured maxMemoryFileBytes of ${String(STUB_CAP)}.`
            : `stub refusal: ${code}`,
          code,
        )
      }
    }
    return {
      indexPath: `${cwd}/${MEMORY_INDEX_NAME}`,
      read: async (name: string): Promise<string | undefined> => {
        refuse()
        return files.get(ensureMemoryName(name))
      },
      write: async (name: string, text: string): Promise<void> => {
        refuse()
        ensureMemoryName(name)
        const bytes = Buffer.byteLength(text, 'utf8')
        if (bytes > STUB_CAP) {
          throw new MemoryError(
            `Memory file ${name} is ${String(bytes)} bytes, above the configured maxMemoryFileBytes of ${String(STUB_CAP)}.`,
            'MEMORY_TOO_LARGE',
          )
        }
        const collision = caseCollision(name, [...files.keys()])
        if (collision !== undefined) throw new MemoryError(`collides with ${collision}`, 'MEMORY_NAME_CONFLICT')
        files.set(name, text)
      },
      list: async (): Promise<MemoryEntry[]> => {
        refuse()
        return [...files]
          .map(([name, text]) => ({ name, bytes: Buffer.byteLength(text, 'utf8') }))
          .sort((left, right) => (left.name < right.name ? -1 : 1))
      },
    }
  }
}

/** A parent Agent backed by a real Session; `null` gives a header that names no directory. */
function agentWithSession(cwd: string | null): Agent & { session: Session } {
  const session = Session.create(SessionId('memory-parent'), [], {
    version: SESSION_FORMAT_VERSION,
    id: SessionId('memory-parent'),
    createdAt: 1_700_000_000_000,
    ...cwd === null ? {} : { cwd },
  })
  return { id: SessionId('memory-parent'), session } as unknown as Agent & { session: Session }
}

interface Harness {
  ctx: Context
  store: StubStore
  agent: Agent & { session: Session }
}

async function setup(cwd: string | null = WORKSPACE): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(StubStore)
  await ctx.plugin(tool)
  return { ctx, store: ctx.get('memoryStore') as StubStore, agent: agentWithSession(cwd) }
}

let callCounter = 0
function callMemory(harness: Harness, args: unknown, over: { agent?: Agent | undefined } = {}) {
  const agent = 'agent' in over ? over.agent : harness.agent
  return harness.ctx.tools.execute({
    signal: testToolSignal,
    callId: CallId(`call-${String(++callCounter)}`),
    name: 'memory',
    arguments: args,
    ...agent ? { agent } : {},
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

function writtenEvents(agent: Agent & { session: Session }) {
  return agent.session.events.filter(event => event.type === 'memory/written')
}

describe('dsh-tool-memory registration', () => {
  it('registers `memory` only while a memory store is mounted, and withdraws it on disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const fiber = await ctx.plugin(tool)

    expect(ctx.tools.schemas().map(schema => schema.name)).not.toContain('memory')
    expect((await ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:memory')).toBe(false)

    const store = await ctx.plugin(StubStore)
    expect(ctx.tools.schemas().map(schema => schema.name)).toContain('memory')
    expect((await ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:memory')).toBe(true)

    await fiber.dispose()
    expect(ctx.tools.schemas().map(schema => schema.name)).not.toContain('memory')
    expect((await ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:memory')).toBe(false)
    await store.dispose()
  })

  it('declares the three commands and its named injections', async () => {
    const { ctx } = await setup()
    const schema = ctx.tools.schemas().find(entry => entry.name === 'memory')
    const properties = (schema?.parameters as { properties?: Record<string, { enum?: string[] }> }).properties ?? {}

    expect(Object.keys(properties)).toEqual(['command', 'name', 'text'])
    expect(properties.command?.enum).toEqual(['read', 'write', 'list'])
    expect(tool.inject).toEqual(['tools', 'systemPrompt'])
    expect(tool.name).toBe('tool-memory')
  })

  it('tells the model that the index is always loaded and topic files are read on demand', async () => {
    const { ctx } = await setup()
    const schema = ctx.tools.schemas().find(entry => entry.name === 'memory')
    const section = (await ctx.systemPrompt.assemble()).sections.find(entry => entry.name === 'tool:memory')

    expect(schema?.description).toContain(MEMORY_INDEX_NAME)
    expect(section?.text).toContain(MEMORY_INDEX_NAME)
    // Two sentences: when to save, and keep the index short.
    expect(section?.text.split('. ').length).toBe(2)
  })
})

describe('dsh-tool-memory write', () => {
  it('stores the content, reports one line, and appends exactly one record', async () => {
    const harness = await setup()

    const result = await callMemory(harness, { command: 'write', name: MEMORY_INDEX_NAME, text: '# Index\n' })

    expect(result.isError).toBeFalsy()
    expect(text(result)).toBe('Memory MEMORY.md saved (8 bytes).')
    expect(harness.store.files.get(WORKSPACE)?.get(MEMORY_INDEX_NAME)).toBe('# Index\n')
    const events = writtenEvents(harness.agent)
    expect(events).toHaveLength(1)
    expect(events[0]?.data).toEqual({
      name: MEMORY_INDEX_NAME,
      bytes: 8,
      digest: createHash('sha256').update('# Index\n', 'utf8').digest('hex'),
    })
    expect(events[0]?.ignorable).toBe(true)
  })

  it('counts the written bytes in UTF-8, matching what the store measures', async () => {
    const harness = await setup()

    const result = await callMemory(harness, { command: 'write', name: 'deploy.md', text: '★\n' })

    expect(text(result)).toBe('Memory deploy.md saved (4 bytes).')
  })

  it('writes to the session workspace, and to the process directory when the session names none', async () => {
    const harness = await setup(null)

    await callMemory(harness, { command: 'write', name: 'deploy.md', text: 'steps\n' })

    expect(harness.store.files.get(process.cwd())?.get('deploy.md')).toBe('steps\n')
  })

  it('requires a name and text, and appends nothing when either is missing', async () => {
    const harness = await setup()

    const noName = await callMemory(harness, { command: 'write', text: 'x' })
    const noText = await callMemory(harness, { command: 'write', name: 'deploy.md' })

    expect(noName.isError).toBe(true)
    expect(text(noName)).toContain('`name`')
    expect(noText.isError).toBe(true)
    expect(text(noText)).toContain('`text`')
    expect(writtenEvents(harness.agent)).toHaveLength(0)
  })

  it('appends nothing when the store refuses the write', async () => {
    const harness = await setup()
    harness.store.failWith = 'MEMORY_WRITE_FAILED'

    const result = await callMemory(harness, { command: 'write', name: 'deploy.md', text: 'x' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('nothing changed')
    expect(writtenEvents(harness.agent)).toHaveLength(0)
  })

  it('accepts an empty note, which is how the model clears one it no longer wants', async () => {
    const harness = await setup()
    await callMemory(harness, { command: 'write', name: 'deploy.md', text: 'steps\n' })

    const result = await callMemory(harness, { command: 'write', name: 'deploy.md', text: '' })

    expect(text(result)).toBe('Memory deploy.md saved (0 bytes).')
    expect(harness.store.files.get(WORKSPACE)?.get('deploy.md')).toBe('')
    // Emptied, not removed: the file keeps its name and its listing row.
    expect(text(await callMemory(harness, { command: 'list' }))).toBe('deploy.md (0 bytes)')
    expect(writtenEvents(harness.agent)).toHaveLength(2)
  })

  it('tells the model the deployment cap and what it tried to write, so it can size the retry', async () => {
    const harness = await setup()

    const result = await callMemory(harness, { command: 'write', name: 'deploy.md', text: 'x'.repeat(STUB_CAP + 1) })

    expect(result.isError).toBe(true)
    // Both numbers reach the model: what it sent, and what this deployment accepts.
    expect(text(result)).toBe(
      `Error: Memory file deploy.md is ${String(STUB_CAP + 1)} bytes, above the configured maxMemoryFileBytes of ${String(STUB_CAP)}. `
      + 'Write a shorter note, and move detail into its own topic file.',
    )
    expect(writtenEvents(harness.agent)).toHaveLength(0)
  })

  it('turns each storage refusal into its own next action', async () => {
    const cases: [MemoryErrorCode, RegExp][] = [
      ['INVALID_MEMORY_NAME', /letters, digits/],
      ['MEMORY_NAME_CONFLICT', /letter case/],
      ['MEMORY_TOO_LARGE', new RegExp(`is 100 bytes, above the configured maxMemoryFileBytes of ${String(STUB_CAP)}`)],
      ['MEMORY_READ_FAILED', /retry/],
      ['MEMORY_WRITE_FAILED', /nothing changed/],
    ]
    for (const [code, expected] of cases) {
      const harness = await setup()
      harness.store.failWith = code
      const result = await callMemory(harness, { command: 'write', name: 'deploy.md', text: 'x' })
      expect(result.isError).toBe(true)
      expect(text(result)).toMatch(expected)
    }
  })

  it('re-raises an implementation crash unchanged, because it is not a refusal the model can act on', async () => {
    const harness = await setup()
    const root = harness.store.root(WORKSPACE)
    harness.store.root = () => ({ ...root, write: () => Promise.reject(new TypeError('boom')) })

    const result = await callMemory(harness, { command: 'write', name: 'deploy.md', text: 'x' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('boom')
  })

  it('refuses without an owning agent session, because a write has nowhere to be logged', async () => {
    const harness = await setup()

    const result = await callMemory(harness, { command: 'write', name: 'deploy.md', text: 'x' }, { agent: undefined })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('owning agent session')
    expect(harness.store.files.get(WORKSPACE)?.size ?? 0).toBe(0)
  })
})

describe('dsh-tool-memory read', () => {
  it('answers with the stored content and appends no record', async () => {
    const harness = await setup()
    await callMemory(harness, { command: 'write', name: 'deploy.md', text: 'release steps\n' })

    const result = await callMemory(harness, { command: 'read', name: 'deploy.md' })

    expect(result.isError).toBeFalsy()
    expect(text(result)).toBe('release steps\n')
    expect(writtenEvents(harness.agent)).toHaveLength(1)
  })

  it('refuses a name nothing is stored under, pointing at the listing', async () => {
    const harness = await setup()

    const result = await callMemory(harness, { command: 'read', name: 'deploy.md' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('list')
  })

  it('requires a name', async () => {
    const harness = await setup()

    const result = await callMemory(harness, { command: 'read' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('`name`')
  })

  it('turns a storage read failure into its own next action', async () => {
    const harness = await setup()
    harness.store.failWith = 'MEMORY_READ_FAILED'

    const result = await callMemory(harness, { command: 'read', name: 'deploy.md' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('retry')
  })

  it('refuses content it was given no way to store', async () => {
    const harness = await setup()
    await callMemory(harness, { command: 'write', name: 'deploy.md', text: 'steps\n' })

    const result = await callMemory(harness, { command: 'read', name: 'deploy.md', text: 'new steps\n' })

    // Answering with the stored file would hide that the content went nowhere.
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('takes no `text`')
    expect(harness.store.files.get(WORKSPACE)?.get('deploy.md')).toBe('steps\n')
  })

  it('reads without an owning agent session, because reading logs nothing', async () => {
    // A caller with no session reads the process directory, so the harness
    // session names it too and both calls address one workspace.
    const harness = await setup(process.cwd())
    await callMemory(harness, { command: 'write', name: 'deploy.md', text: 'steps\n' })

    const result = await callMemory(harness, { command: 'read', name: 'deploy.md' }, { agent: undefined })

    expect(result.isError).toBeFalsy()
    expect(text(result)).toBe('steps\n')
  })
})

describe('dsh-tool-memory list', () => {
  it('reports one name per line with its byte length', async () => {
    const harness = await setup()
    await callMemory(harness, { command: 'write', name: 'deploy.md', text: 'steps\n' })
    await callMemory(harness, { command: 'write', name: MEMORY_INDEX_NAME, text: '# Index\n' })

    const result = await callMemory(harness, { command: 'list' })

    expect(text(result)).toBe('MEMORY.md (8 bytes)\ndeploy.md (6 bytes)')
  })

  it('says so when nothing is stored yet', async () => {
    const harness = await setup()

    expect(text(await callMemory(harness, { command: 'list' }))).toBe('No memory is stored for this workspace yet.')
  })

  it('refuses a name it was not given a use for', async () => {
    const harness = await setup()

    const result = await callMemory(harness, { command: 'list', name: 'deploy.md' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('takes no `name`')
  })

  it('refuses content it was given no way to store', async () => {
    const harness = await setup()

    const result = await callMemory(harness, { command: 'list', text: 'notes\n' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('takes no `text`')
  })

  it('turns a storage listing failure into its own next action', async () => {
    const harness = await setup()
    harness.store.failWith = 'MEMORY_READ_FAILED'

    const result = await callMemory(harness, { command: 'list' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('retry')
  })
})

describe('dsh-tool-memory rendering', () => {
  it('presents a write as an edit and the reading commands as ordinary looks, with no locations', async () => {
    const { ctx } = await setup()
    const definition = ctx.tools.get('memory')
    const present = (args: Record<string, unknown>) => definition?.presentCall?.(args)

    expect(present({ command: 'write', name: 'deploy.md', text: 'x' }))
      .toEqual({ card: 'generic', title: 'Save memory deploy.md', kind: 'edit' })
    expect(present({ command: 'read', name: 'deploy.md' }))
      .toEqual({ card: 'generic', title: 'Read memory deploy.md', kind: 'other' })
    expect(present({ command: 'list' }))
      .toEqual({ card: 'generic', title: 'List memory', kind: 'other' })
    // A read the model sent without a name still renders a usable title.
    expect(present({ command: 'read' }))
      .toEqual({ card: 'generic', title: 'Read memory', kind: 'other' })
  })
})
