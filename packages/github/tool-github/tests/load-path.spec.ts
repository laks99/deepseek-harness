/**
 * Real Loader-path guard for an injected namespace plugin. A default export
 * would make `unwrapExports` collapse the namespace and drop `inject`, so
 * `ctx.subprocess` access would fail. Hand-built mounting bypasses that path,
 * so this test unwraps through the real Loader first; see postmortem 0001.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import * as toolGithub from '@deepseek-ai/dsh-tool-github'

describe('dsh-tool-github real-load-path guard', () => {
  it('has no default export and keeps name/inject/Config through unwrapExports', () => {
    expect('default' in toolGithub).toBe(false)

    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(toolGithub) as Record<string, unknown>
    expect(unwrapped).toBe(toolGithub)
    expect(unwrapped.name).toBe('tool-github')
    expect(unwrapped.inject).toEqual(['tools', 'subprocess', 'systemPrompt'])
    expect(typeof unwrapped.apply).toBe('function')
  })

  it('boots over the local subprocess provider through the unwrapped module', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LocalSubprocess)

    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(toolGithub) as Parameters<Context['plugin']>[0]
    // Mounting the collapsed shape would throw for missing injection here.
    const fiber = await ctx.plugin(unwrapped)
    expect(ctx.tools.schemas().map(schema => schema.name))
      .toEqual(expect.arrayContaining(['gh_pr_view', 'gh_pr_diff', 'gh_pr_create', 'gh_pr_comment']))
    await fiber.dispose()
  })
})
