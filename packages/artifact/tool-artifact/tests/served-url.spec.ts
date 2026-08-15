/**
 * The seam between this tool and the route that serves what it publishes: the
 * URL the tool hands the model is fed to the API gateway's real carrier, over
 * the real local backend. The path is spelled in two packages, and only a
 * composed run proves the two spellings agree — a drift in either would leave
 * the model handing out a URL that 404s.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { createApiProxy, toFetchHandler } from '@deepseek-ai/dsh-host-apiproxy'
import LocalArtifactStore from '@deepseek-ai/dsh-artifact-local'
import * as ToolArtifact from '../src/index.ts'

const PORT = 4567
const DOCUMENT = '<h1>served</h1>'

let home: string | undefined

afterEach(async () => {
  if (home !== undefined) await rm(home, { recursive: true, force: true })
  home = undefined
})

/** A parent Agent backed by a real Session — the tool appends to `agent.session`. */
function agent(): Agent & { session: Session } {
  const id = SessionId('artifact-served-url')
  return { id, session: Session.create(id) } as unknown as Agent & { session: Session }
}

describe('the URL the artifact tool reports', () => {
  it('resolves through the API gateway carrier to the published bytes', async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-artifact-served-'))
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(LocalArtifactStore, { dshHome: home })
    // The tool reads the port at call time; only the port reaches the URL.
    ctx.provide('webServer', { port: PORT } as never)
    await ctx.plugin(ToolArtifact)

    const result = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('served-url'),
      name: 'artifact',
      arguments: { command: 'create', name: 'Served', text: DOCUMENT },
      agent: agent(),
    })

    const line = result.content.filter(block => block.type === 'text').map(block => block.text).join('')
    const url = /https?:\/\/\S+$/.exec(line)?.[0]
    expect(url).toBeDefined()
    expect(line).toBe(`Artifact Served v1: ${String(url)}`)
    expect(new URL(String(url)).port).toBe(String(PORT))

    const response = await toFetchHandler(createApiProxy(ctx, {
      defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
      cwd: home,
    })).fetch(new Request(String(url)))

    expect(response.status).toBe(200)
    expect(await response.text()).toBe(DOCUMENT)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('content-security-policy')).toContain('sandbox allow-scripts')
  })
})
