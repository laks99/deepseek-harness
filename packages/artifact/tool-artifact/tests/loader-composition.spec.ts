// Proves the shipped composition end to end: a cordis.yml booted through the
// real Loader mounts the local backend and this tool, one `artifact` call
// publishes a durable file below the configured home, and the model-visible
// line names the identifier that same file lives under.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { CallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import LocalArtifactStore from '@deepseek-ai/dsh-artifact-local'
import * as ToolArtifact from '@deepseek-ai/dsh-tool-artifact'
import { writeFile } from 'node:fs/promises'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** A parent Agent backed by a real Session — the tool appends to `agent.session`. */
function agent(): Agent & { session: Session } {
  const id = SessionId('artifact-loader-agent')
  return { id, session: Session.create(id) } as unknown as Agent & { session: Session }
}

function resultText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** Boot a cordis.yml mounting the local artifact backend under `home` plus this tool. */
async function boot(home: string): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-artifact-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-session'",
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-artifact-local'",
    '  config:',
    `    dshHome: ${JSON.stringify(home)}`,
    "- name: '@deepseek-ai/dsh-tool-artifact'",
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
    ['@deepseek-ai/dsh-artifact-local', LocalArtifactStore],
    ['@deepseek-ai/dsh-tool-artifact', ToolArtifact],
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

describe('tool-artifact real Loader composition through cordis.yml', () => {
  it('publishes a durable version and reports the identifier it is stored under', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-artifact-home-'))
    try {
      const ctx = await boot(home)
      const owner = agent()

      const created = await ctx.tools.execute({
        signal: new AbortController().signal,
        callId: CallId('create'),
        name: 'artifact',
        arguments: { command: 'create', name: 'Report', text: '<h1>one</h1>' },
        agent: owner,
      })

      expect(created.isError).toBe(false)
      const saved = owner.session.events.filter(event => event.type === 'artifact/saved')
      expect(saved).toHaveLength(1)
      const artifactId = saved[0]?.data.artifactId as string
      expect(resultText(created)).toBe(`Artifact Report v1 saved (id ${artifactId})`)
      expect(await readFile(join(home, 'artifacts', 'v1', artifactId, '1.html'), 'utf8')).toBe('<h1>one</h1>')

      const updated = await ctx.tools.execute({
        signal: new AbortController().signal,
        callId: CallId('update'),
        name: 'artifact',
        arguments: { command: 'update', artifact_id: artifactId, text: '<h1>two</h1>' },
        agent: owner,
      })

      expect(resultText(updated)).toBe(`Artifact Report v2 saved (id ${artifactId})`)
      expect(await readFile(join(home, 'artifacts', 'v1', artifactId, '2.html'), 'utf8')).toBe('<h1>two</h1>')
      expect(owner.session.events.filter(event => event.type === 'artifact/saved')).toHaveLength(2)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }, 30_000)

  it('refuses an identifier the backend never minted, without publishing anything', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-artifact-home-'))
    try {
      const ctx = await boot(home)
      const owner = agent()

      const result = await ctx.tools.execute({
        signal: new AbortController().signal,
        callId: CallId('bad-id'),
        name: 'artifact',
        arguments: { command: 'update', artifact_id: '../escape', text: 'body' },
        agent: owner,
      })

      expect(result.isError).toBe(true)
      expect(resultText(result)).toContain('is not an artifact identifier this deployment minted')
      expect(owner.session.events.filter(event => event.type === 'artifact/saved')).toHaveLength(0)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }, 30_000)
})
