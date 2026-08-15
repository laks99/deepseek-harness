// Proves the shipped composition end to end: a cordis.yml booted through the
// real Loader mounts the local backend and this tool, one `memory` call stores
// a durable file below the configured home, and a composition without the
// backend registers no tool at all.
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { CallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import LocalMemoryStore from '@deepseek-ai/dsh-memory-local'
import * as ToolMemory from '@deepseek-ai/dsh-tool-memory'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** A parent Agent backed by a real Session whose header names the workspace. */
function agent(cwd: string): Agent & { session: Session } {
  const id = SessionId('memory-loader-agent')
  const session = Session.create(id, [], { version: SESSION_FORMAT_VERSION, id, createdAt: 1_700_000_000_000, cwd })
  return { id, session } as unknown as Agent & { session: Session }
}

function resultText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** Boot a cordis.yml mounting this tool, with the local backend under `home` when one is given. */
async function boot(home: string | undefined, maxMemoryFileBytes?: number): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-memory-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-session'",
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    ...home === undefined
      ? []
      : [
        "- name: '@deepseek-ai/dsh-memory-local'",
        '  config:',
        `    dshHome: ${JSON.stringify(home)}`,
        ...maxMemoryFileBytes === undefined ? [] : [`    maxMemoryFileBytes: ${String(maxMemoryFileBytes)}`],
      ],
    "- name: '@deepseek-ai/dsh-tool-memory'",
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
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-memory-local', LocalMemoryStore],
    ['@deepseek-ai/dsh-tool-memory', ToolMemory],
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

describe('tool-memory real Loader composition through cordis.yml', () => {
  it('stores a durable file under the workspace digest and reads it back', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-memory-home-'))
    const workspace = await mkdtemp(join(tmpdir(), 'dsh-memory-ws-'))
    try {
      const ctx = await boot(home)
      const owner = agent(workspace)
      const signal = new AbortController().signal

      const written = await ctx.tools.execute({
        signal,
        callId: CallId('write'),
        name: 'memory',
        arguments: { command: 'write', name: 'MEMORY.md', text: '# Index\n\n- deploy.md — release steps\n' },
        agent: owner,
      })

      expect(written.isError).toBe(false)
      expect(resultText(written)).toBe('Memory MEMORY.md saved (39 bytes).')
      const records = owner.session.events.filter(event => event.type === 'memory/written')
      expect(records).toHaveLength(1)
      expect(records[0]?.ignorable).toBe(true)

      // The record's digest is the digest of what is actually on disk, under
      // the directory named by the canonical workspace path's digest.
      const workspaceDigest = createHash('sha256').update(await realpath(workspace), 'utf8').digest('hex')
      const stored = await readFile(join(home, 'memory', workspaceDigest, 'MEMORY.md'), 'utf8')
      expect(records[0]?.data.digest).toBe(createHash('sha256').update(stored, 'utf8').digest('hex'))

      const read = await ctx.tools.execute({
        signal,
        callId: CallId('read'),
        name: 'memory',
        arguments: { command: 'read', name: 'MEMORY.md' },
        agent: owner,
      })
      expect(resultText(read)).toBe('# Index\n\n- deploy.md — release steps\n')

      const listed = await ctx.tools.execute({
        signal,
        callId: CallId('list'),
        name: 'memory',
        arguments: { command: 'list' },
        agent: owner,
      })
      expect(resultText(listed)).toBe('MEMORY.md (39 bytes)')
      // Reading and listing log nothing.
      expect(owner.session.events.filter(event => event.type === 'memory/written')).toHaveLength(1)
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  }, 30_000)

  it('registers no memory tool at all in a composition with no backend', async () => {
    const ctx = await boot(undefined)

    expect(ctx.tools.schemas().map(schema => schema.name)).not.toContain('memory')
    expect((await ctx.systemPrompt.assemble()).sections.some(section => section.name === 'tool:memory')).toBe(false)
  }, 30_000)

  it('names the deployment cap and the attempted size when a note is too large', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-memory-home-'))
    const workspace = await mkdtemp(join(tmpdir(), 'dsh-memory-ws-'))
    try {
      const ctx = await boot(home, 32)
      const owner = agent(workspace)

      const result = await ctx.tools.execute({
        signal: new AbortController().signal,
        callId: CallId('too-large'),
        name: 'memory',
        arguments: { command: 'write', name: 'deploy.md', text: 'x'.repeat(33) },
        agent: owner,
      })

      expect(result.isError).toBe(true)
      // The real backend's own numbers reach the model, so it can size a retry.
      expect(resultText(result)).toBe(
        'Error: Memory file deploy.md is 33 bytes, above the configured maxMemoryFileBytes of 32. '
        + 'Write a shorter note, and move detail into its own topic file.',
      )
      expect(owner.session.events.filter(event => event.type === 'memory/written')).toHaveLength(0)
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  }, 30_000)

  it('refuses a traversing name without storing anything', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-memory-home-'))
    const workspace = await mkdtemp(join(tmpdir(), 'dsh-memory-ws-'))
    try {
      const ctx = await boot(home)
      const owner = agent(workspace)

      const result = await ctx.tools.execute({
        signal: new AbortController().signal,
        callId: CallId('escape'),
        name: 'memory',
        arguments: { command: 'write', name: '../escape.md', text: 'body' },
        agent: owner,
      })

      expect(result.isError).toBe(true)
      expect(resultText(result)).toContain('is not an accepted memory file name')
      expect(owner.session.events.filter(event => event.type === 'memory/written')).toHaveLength(0)
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    }
  }, 30_000)
})
