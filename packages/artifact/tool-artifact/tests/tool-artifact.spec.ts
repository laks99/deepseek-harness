/**
 * Drives the REAL plugin body: mounts `dsh-tool-artifact` on a real
 * `ToolRuntime` over an in-memory `ArtifactStore` subclass, and invokes the
 * registered `artifact` tool through `ctx.tools.execute` with a fake parent
 * Agent carrying a real `Session` — so the model-visible line and the
 * `artifact/saved` record the tool appends are observed as the loop sees them.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ArtifactError, ArtifactId, ArtifactStore } from '@deepseek-ai/dsh-artifact'
import type { ArtifactErrorCode, ArtifactRecord, SaveArtifact, StoredArtifact } from '@deepseek-ai/dsh-artifact'

import * as tool from '../src/index.ts'

const testToolSignal = new AbortController().signal

/** Latest-wins in-memory backend with the seam's save/read semantics. */
class MemoryStore extends ArtifactStore {
  readonly saves: SaveArtifact[] = []
  private readonly chains = new Map<string, StoredArtifact>()
  private minted = 0

  save(input: SaveArtifact): Promise<ArtifactRecord> {
    this.saves.push(input)
    const existing = input.artifactId === undefined ? undefined : this.chains.get(input.artifactId)
    if (input.artifactId !== undefined && existing === undefined) {
      return Promise.reject(new ArtifactError('no such artifact', 'ARTIFACT_NOT_FOUND'))
    }
    const artifactId = input.artifactId ?? ArtifactId(`mem${String(++this.minted)}`)
    const stored: StoredArtifact = {
      artifactId,
      name: input.name,
      mediaType: input.mediaType,
      bytes: Buffer.byteLength(input.text, 'utf8'),
      updatedAt: 1_700_000_000_000,
      version: (existing?.version ?? 0) + 1,
      text: input.text,
    }
    this.chains.set(artifactId, stored)
    const { text: _body, ...record } = stored
    return Promise.resolve(record)
  }

  read(artifactId: ArtifactId): Promise<StoredArtifact> {
    const stored = this.chains.get(artifactId)
    if (stored === undefined) return Promise.reject(new ArtifactError('no such artifact', 'ARTIFACT_NOT_FOUND'))
    return Promise.resolve(stored)
  }

  list(): Promise<ArtifactRecord[]> {
    return Promise.resolve([...this.chains.values()].map(({ text: _body, ...record }) => record))
  }
}

/** A parent Agent backed by a real Session — the tool appends to `agent.session`. */
function agentWithSession(id = 'artifact-parent'): Agent & { session: Session } {
  const session = Session.create(SessionId(id))
  return { id: SessionId(id), session } as unknown as Agent & { session: Session }
}

interface Harness {
  ctx: Context
  store: MemoryStore
  agent: Agent & { session: Session }
}

async function setup(options: { port?: number } = {}): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(MemoryStore)
  if (options.port !== undefined) ctx.provide('webServer', { port: options.port } as never)
  await ctx.plugin(tool)
  return { ctx, store: ctx.get('artifactStore') as MemoryStore, agent: agentWithSession() }
}

let callCounter = 0
function callArtifact(harness: Harness, args: unknown, over: { agent?: Agent | undefined } = {}) {
  const agent = 'agent' in over ? over.agent : harness.agent
  return harness.ctx.tools.execute({
    signal: testToolSignal,
    callId: CallId(`call-${String(++callCounter)}`),
    name: 'artifact',
    arguments: args,
    ...agent ? { agent } : {},
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

function savedEvents(agent: Agent & { session: Session }) {
  return agent.session.events.filter(event => event.type === 'artifact/saved')
}

describe('dsh-tool-artifact registration', () => {
  it('registers `artifact` only while an artifact store is mounted, and withdraws it on disposal', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const fiber = await ctx.plugin(tool)

    expect(ctx.tools.schemas().map(schema => schema.name)).not.toContain('artifact')

    const store = await ctx.plugin(MemoryStore)
    expect(ctx.tools.schemas().map(schema => schema.name)).toContain('artifact')

    await fiber.dispose()
    expect(ctx.tools.schemas().map(schema => schema.name)).not.toContain('artifact')
    await store.dispose()
  })

  it('declares the seam media vocabulary and the two commands', async () => {
    const { ctx } = await setup()
    const schema = ctx.tools.schemas().find(entry => entry.name === 'artifact')
    const properties = (schema?.parameters as { properties?: Record<string, { enum?: string[] }> }).properties ?? {}

    expect(Object.keys(properties)).toEqual(['command', 'name', 'artifact_id', 'media_type', 'text'])
    expect(properties.command?.enum).toEqual(['create', 'update'])
    expect(properties.media_type?.enum).toEqual(['text/html', 'text/markdown', 'text/plain'])
  })
})

describe('dsh-tool-artifact create', () => {
  it('publishes version 1 and reports the served URL when a web server is mounted', async () => {
    const harness = await setup({ port: 3080 })

    const result = await callArtifact(harness, { command: 'create', name: 'Report', text: '<p>hi</p>' })

    expect(result.isError).toBeFalsy()
    expect(harness.store.saves).toEqual([{ name: 'Report', mediaType: 'text/html', text: '<p>hi</p>' }])
    expect(text(result)).toBe('Artifact Report v1: http://127.0.0.1:3080/api/artifact/mem1')
  })

  it('reports the identifier instead of a URL in a composition with no web server', async () => {
    const harness = await setup()

    const result = await callArtifact(harness, { command: 'create', name: 'Notes', media_type: 'text/markdown', text: '# hi' })

    expect(text(result)).toBe('Artifact Notes v1 saved (id mem1)')
  })

  it('appends exactly one ignorable `artifact/saved` record per successful save', async () => {
    const harness = await setup()

    await callArtifact(harness, { command: 'create', name: 'Notes', media_type: 'text/plain', text: 'hello' })

    const saved = savedEvents(harness.agent)
    expect(saved).toHaveLength(1)
    expect(saved[0]?.data).toEqual({
      artifactId: 'mem1',
      name: 'Notes',
      mediaType: 'text/plain',
      bytes: 5,
      version: 1,
    })
    expect(saved[0]?.ignorable).toBe(true)
  })

  it('refuses a create without a name before touching the store', async () => {
    const harness = await setup()

    const result = await callArtifact(harness, { command: 'create', text: 'body' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('create requires `name`')
    expect(harness.store.saves).toEqual([])
    expect(savedEvents(harness.agent)).toHaveLength(0)
  })

  it('refuses a create that also names an existing artifact', async () => {
    const harness = await setup()

    const result = await callArtifact(harness, { command: 'create', name: 'Report', artifact_id: 'mem1', text: 'body' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('create mints a new artifact')
    expect(harness.store.saves).toEqual([])
  })
})

describe('dsh-tool-artifact update', () => {
  it('publishes the next version and carries the stored name and media type over', async () => {
    const harness = await setup()
    await callArtifact(harness, { command: 'create', name: 'Notes', media_type: 'text/markdown', text: '# one' })

    const result = await callArtifact(harness, { command: 'update', artifact_id: 'mem1', text: '# two' })

    expect(harness.store.saves[1]).toEqual({
      artifactId: 'mem1', name: 'Notes', mediaType: 'text/markdown', text: '# two',
    })
    expect(text(result)).toBe('Artifact Notes v2 saved (id mem1)')
  })

  it('uses the supplied name and media type without reading the previous version', async () => {
    const harness = await setup()
    await callArtifact(harness, { command: 'create', name: 'Notes', media_type: 'text/markdown', text: '# one' })
    const read = vi.spyOn(harness.store, 'read')

    const result = await callArtifact(harness, {
      command: 'update', artifact_id: 'mem1', name: 'Renamed', media_type: 'text/html', text: '<p>two</p>',
    })

    expect(read).not.toHaveBeenCalled()
    expect(text(result)).toBe('Artifact Renamed v2 saved (id mem1)')
  })

  it('refuses an update without an artifact_id before touching the store', async () => {
    const harness = await setup()

    const result = await callArtifact(harness, { command: 'update', text: 'body' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('update requires `artifact_id`')
    expect(harness.store.saves).toEqual([])
  })
})

describe('dsh-tool-artifact failures', () => {
  it('appends no record when the store refuses the save', async () => {
    const harness = await setup()

    const result = await callArtifact(harness, { command: 'update', artifact_id: 'mem9', name: 'Report', media_type: 'text/plain', text: 'body' })

    expect(result.isError).toBe(true)
    expect(savedEvents(harness.agent)).toHaveLength(0)
  })

  it.each<[ArtifactErrorCode, string]>([
    ['INVALID_ARTIFACT_ID', 'is not an artifact identifier this deployment minted'],
    ['INVALID_ARTIFACT_NAME', 'contains no usable characters'],
    ['ARTIFACT_TOO_LARGE', 'exceeds the size this deployment accepts'],
    ['ARTIFACT_NOT_FOUND', 'names no stored artifact'],
    ['ARTIFACT_CORRUPT', 'stored copy no longer matches its published record'],
    ['ARTIFACT_READ_FAILED', 'could not be read'],
    ['ARTIFACT_WRITE_FAILED', 'was not published, so nothing changed'],
  ])('routes %s to its own model-facing refusal', async (code, expected) => {
    const harness = await setup()
    vi.spyOn(harness.store, 'save').mockRejectedValue(new ArtifactError('backend detail', code))

    const result = await callArtifact(harness, { command: 'create', name: 'Report', text: 'body' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain(expected)
    expect(savedEvents(harness.agent)).toHaveLength(0)
  })

  it('lets a non-artifact backend failure through unchanged', async () => {
    const harness = await setup()
    vi.spyOn(harness.store, 'save').mockRejectedValue(new Error('disk on fire'))

    const result = await callArtifact(harness, { command: 'create', name: 'Report', text: 'body' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('disk on fire')
  })

  it('requires an owning agent session so every published version is logged', async () => {
    const harness = await setup()

    const result = await callArtifact(harness, { command: 'create', name: 'Report', text: 'body' }, { agent: undefined })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('requires an owning agent session')
    expect(harness.store.saves).toEqual([])
  })
})

describe('dsh-tool-artifact presentation', () => {
  it('presents both commands as edits, without a follow-along file location', async () => {
    const { ctx } = await setup()
    const definition = ctx.tools.get('artifact')

    expect(definition?.presentCall?.({ command: 'create', name: 'Report', text: 'x' })).toEqual({
      card: 'generic', title: 'Create artifact Report', kind: 'edit',
    })
    expect(definition?.presentCall?.({ command: 'update', artifact_id: 'mem1', text: 'x' })).toEqual({
      card: 'generic', title: 'Update artifact mem1', kind: 'edit',
    })
  })

  it('titles a call the schema accepts but execution refuses', async () => {
    const { ctx } = await setup()
    const definition = ctx.tools.get('artifact')

    // `name`/`artifact_id` are per-command requirements the parameter schema
    // cannot express, so presentation still renders the call the model made.
    expect(definition?.presentCall?.({ command: 'create', text: 'x' })).toEqual({
      card: 'generic', title: 'Create artifact', kind: 'edit',
    })
    expect(definition?.presentCall?.({ command: 'update', text: 'x' })).toEqual({
      card: 'generic', title: 'Update artifact', kind: 'edit',
    })
  })
})
