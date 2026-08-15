import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool, type PreToolDecision } from '@deepseek-ai/dsh-tools'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import FileSettingsProvider from '@deepseek-ai/dsh-settings-file'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import PermissionRuleService, {
  PERMISSION_RULES_SETTINGS_NAMESPACE,
  type Config,
  type Grant,
} from '../src/index.ts'

const signal = new AbortController().signal

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/** A temp settings document path for one file-provider round-trip. */
async function settingsDocument(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-permission-rules-'))
  tempDirs.push(dir)
  return join(dir, 'settings.yaml')
}

/** A bash-shaped fixture whose body records every call it actually reached. */
function bashTool(reached: string[]) {
  return defineTool({
    name: 'bash',
    description: 'run a shell command',
    parameters: { command: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute(args) {
      reached.push(args.command)
      return Promise.resolve(`ran ${args.command}`)
    },
  })
}

/** A path-shaped fixture for the `pathGlob` matcher. */
const writeTool = defineTool({
  name: 'write',
  description: 'write a file',
  parameters: { path: { type: 'string', required: true } },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
  execute(args) {
    return Promise.resolve(`wrote ${args.path}`)
  },
})

/** Mount the real tool pipeline with the real rules plugin over it. */
async function toolBench(config: Config, reached: string[] = []): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(PermissionRuleService, config)
  ctx.tools.register(bashTool(reached))
  ctx.tools.register(writeTool)
  return ctx
}

/** Run one call through the real registry pipeline. */
function execute(ctx: Context, name: string, args: unknown, callId = 'c1') {
  return ctx.tools.execute({ signal, callId: CallId(callId), name, arguments: args })
}

/** A fake agent carrying a real session and a real scoped context. */
async function agentWithSession(ctx: Context, id = 'agent-1'): Promise<Agent> {
  const session = Session.create(SessionId(id))
  const agent = {
    id: SessionId(id),
    session,
    options: {},
    inject(message: UserMessage) {
      session.append('user/message', message, { surfaceOp: 'append' })
    },
  } as unknown as Agent
  let scoped!: Context
  await ctx.plugin(Object.assign((inner: Context) => { scoped = createScope(inner, agent).ctx }, {
    inject: ['tools'],
  }))
  ;(agent as { ctx?: Context }).ctx = scoped
  // The approval seam refuses to ask outside an open turn, so every agent this
  // bench hands to the pipeline carries one.
  session.append('turn/start', { turn: 1 })
  return agent
}

describe('tools/pre-execute enforcement', () => {
  it('denies a matching call with the rule reason and never reaches the tool body', async () => {
    const reached: string[] = []
    const ctx = await toolBench({
      rules: [{ tool: 'bash', commandPrefix: 'rm -rf', action: 'deny', reason: 'destructive deletes are refused' }],
    }, reached)

    const result = await execute(ctx, 'bash', { command: 'rm   -rf  /tmp/x' })

    expect(result.isError).toBe(true)
    expect(result.content[0]).toMatchObject({ text: 'Error: destructive deletes are refused' })
    expect(reached).toEqual([])
  })

  it('names the tool in the refusal when the matched rule declares no reason', async () => {
    const ctx = await toolBench({ rules: [{ tool: 'bash', action: 'deny' }] })

    const result = await execute(ctx, 'bash', { command: 'ls' })

    expect(result.content[0]).toMatchObject({
      text: 'Error: tool "bash" is denied by the deployment permission rules',
    })
  })

  it('matches a deny by pathGlob over args.path', async () => {
    const ctx = await toolBench({
      rules: [{ tool: 'write', pathGlob: '**/*.env', action: 'deny', reason: 'secrets files are off limits' }],
    })

    await expect(execute(ctx, 'write', { path: '/repo/nested/.env' })).resolves.toMatchObject({
      isError: true,
      content: [{ text: 'Error: secrets files are off limits' }],
    })
    await expect(execute(ctx, 'write', { path: '/repo/nested/index.ts' }, 'c2')).resolves.toMatchObject({
      isError: false,
    })
  })

  it('asks through the approval seam and runs the body only on a grant', async () => {
    const requests: ApprovalRequest[] = []
    const reached: string[] = []
    const ctx = await toolBench({
      rules: [{ tool: 'bash', commandPrefix: 'git push', action: 'ask', reason: 'pushing needs a human' }],
    }, reached)
    await ctx.plugin(ApprovalService, { policy: 'ask' })
    const agent = await agentWithSession(ctx)
    ctx.on('approval/request', (request: ApprovalRequest) => {
      requests.push(request)
      return Promise.resolve<ApprovalOutcome>('allowed-once')
    })

    const result = await ctx.tools.execute({
      signal, callId: CallId('ask-1'), name: 'bash', arguments: { command: 'git push origin main' }, agent,
    })

    expect(requests.map(request => request.reason)).toEqual(['pushing needs a human'])
    expect(result.isError).toBe(false)
    expect(reached).toEqual(['git push origin main'])
  })

  it('denies an ask the user refused', async () => {
    const reached: string[] = []
    const ctx = await toolBench({
      rules: [{ tool: 'bash', commandPrefix: 'git push', action: 'ask' }],
    }, reached)
    await ctx.plugin(ApprovalService, { policy: 'ask' })
    const agent = await agentWithSession(ctx)
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('rejected'))

    const result = await ctx.tools.execute({
      signal, callId: CallId('ask-2'), name: 'bash', arguments: { command: 'git push' }, agent,
    })

    expect(result.isError).toBe(true)
    expect(reached).toEqual([])
  })

  it('delegates to the next listener on an allow match instead of short-circuiting it', async () => {
    const ctx = await toolBench({
      rules: [{ tool: 'bash', commandPrefix: 'ls', action: 'allow' }],
    })
    ctx.on('tools/pre-execute', (exec, next): Promise<PreToolDecision> => {
      if (exec.name === 'bash') return Promise.resolve<PreToolDecision>({ kind: 'deny', reason: 'a later guard still refuses' })
      return next()
    })

    const result = await execute(ctx, 'bash', { command: 'ls -la' })

    expect(result.content[0]).toMatchObject({ text: 'Error: a later guard still refuses' })
  })

  it('delegates when no rule matches, leaving an unconfigured deployment unchanged', async () => {
    const reached: string[] = []
    const ctx = await toolBench({}, reached)

    const result = await execute(ctx, 'bash', { command: 'ls' })

    expect(result.isError).toBe(false)
    expect(reached).toEqual(['ls'])
  })

  it('stops enforcing once its fiber is disposed', async () => {
    const reached: string[] = []
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const fiber = await ctx.plugin(PermissionRuleService, { rules: [{ tool: 'bash', action: 'deny' }] })
    ctx.tools.register(bashTool(reached))

    await expect(execute(ctx, 'bash', { command: 'ls' })).resolves.toMatchObject({ isError: true })

    await fiber.dispose()
    expect(ctx.get('permissionRules')).toBeUndefined()
    await expect(execute(ctx, 'bash', { command: 'ls' }, 'c2')).resolves.toMatchObject({ isError: false })
    expect(reached).toEqual(['ls'])
  })
})

describe('load-time validation', () => {
  it.each([
    ['an empty tool name', { rules: [{ tool: '', action: 'deny' }] }],
    ['a blank tool name', { rules: [{ tool: '   ', action: 'deny' }] }],
  ])('refuses %s at load', async (_name, config) => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await expect(ctx.plugin(PermissionRuleService, config as Config)).rejects.toThrow(/names no tool/)
  })

  it('refuses an unknown action at load', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await expect(ctx.plugin(PermissionRuleService, { rules: [{ tool: 'bash', action: 'maybe' }] } as unknown as Config))
      .rejects.toThrow()
  })
})

describe('durable grants', () => {
  it('round-trips a grant through the file settings provider and survives a restart', async () => {
    const path = await settingsDocument()
    const first = new Context()
    await first.plugin(SystemPrompt)
    await first.plugin(ToolRuntime)
    await first.plugin(FileSettingsProvider, { path, watch: false })
    await first.plugin(PermissionRuleService, {})
    await new Promise(resolve => setImmediate(resolve))

    await first.permissionRules.addGrant({ tool: 'bash', commandPrefix: 'git status' })
    expect(first.permissionRules.grants).toEqual([{ tool: 'bash', commandPrefix: 'git status' }])

    const document = await readFile(path, 'utf8')
    expect(document).toContain('permission-rules')
    expect(document).toContain('git status')

    const second = new Context()
    await second.plugin(SystemPrompt)
    await second.plugin(ToolRuntime)
    await second.plugin(FileSettingsProvider, { path, watch: false })
    await second.plugin(PermissionRuleService, {})
    await new Promise(resolve => setImmediate(resolve))

    expect(second.permissionRules.grants).toEqual([{ tool: 'bash', commandPrefix: 'git status' }])
  })

  it('reads a grant a user hand-wrote into the settings document', async () => {
    const path = await settingsDocument()
    await writeFile(path, [
      `${PERMISSION_RULES_SETTINGS_NAMESPACE}:`,
      '  grants:',
      '    - tool: write',
      "      pathGlob: 'docs/**'",
      '',
    ].join('\n'))

    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(FileSettingsProvider, { path, watch: false })
    await ctx.plugin(PermissionRuleService, {})
    await new Promise(resolve => setImmediate(resolve))

    expect(ctx.permissionRules.grants).toEqual([{ tool: 'write', pathGlob: 'docs/**' }])
  })

  it('stores an equivalent grant once', async () => {
    const path = await settingsDocument()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(FileSettingsProvider, { path, watch: false })
    await ctx.plugin(PermissionRuleService, {})
    await new Promise(resolve => setImmediate(resolve))

    const grant: Grant = { tool: 'bash', commandPrefix: 'git status' }
    await ctx.permissionRules.addGrant(grant)
    await ctx.permissionRules.addGrant({ ...grant })
    await ctx.permissionRules.addGrant({ tool: 'bash' })

    expect(ctx.permissionRules.grants).toEqual([{ tool: 'bash', commandPrefix: 'git status' }, { tool: 'bash' }])
  })

  it('refuses to add a grant when no settings provider is composed', async () => {
    const ctx = await toolBench({})

    expect(ctx.permissionRules.grants).toEqual([])
    await expect(ctx.permissionRules.addGrant({ tool: 'bash' })).rejects.toThrow(/no settings provider/)
  })

  it('suppresses its own ask, never a deny, and never another listener', async () => {
    const path = await settingsDocument()
    const reached: string[] = []
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(FileSettingsProvider, { path, watch: false })
    await ctx.plugin(PermissionRuleService, {
      rules: [
        { tool: 'bash', commandPrefix: 'git', action: 'ask', reason: 'git needs a human' },
        { tool: 'write', action: 'deny', reason: 'writes are refused' },
      ],
    })
    ctx.tools.register(bashTool(reached))
    ctx.tools.register(writeTool)
    await new Promise(resolve => setImmediate(resolve))

    await ctx.permissionRules.addGrant({ tool: 'bash', commandPrefix: 'git' })
    await ctx.permissionRules.addGrant({ tool: 'write' })

    // The granted ask runs without any approval seam being consulted.
    expect(ctx.permissionRules.evaluate({ toolName: 'bash', args: { command: 'git status' } }))
      .toEqual({ action: 'allow' })
    await expect(execute(ctx, 'bash', { command: 'git status' })).resolves.toMatchObject({ isError: false })
    expect(reached).toEqual(['git status'])

    // A grant never turns a configured deny into permission.
    expect(ctx.permissionRules.evaluate({ toolName: 'write', args: { path: 'a.ts' } }))
      .toEqual({ action: 'deny', reason: 'writes are refused' })
    await expect(execute(ctx, 'write', { path: 'a.ts' }, 'c2')).resolves.toMatchObject({
      isError: true,
      content: [{ text: 'Error: writes are refused' }],
    })
  })

  it('applies a pathGlob grant recorded after an earlier call was already judged', async () => {
    const path = await settingsDocument()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(FileSettingsProvider, { path, watch: false })
    await ctx.plugin(PermissionRuleService, {
      rules: [{ tool: 'write', pathGlob: 'notes/**', action: 'ask', reason: 'note writes need a human' }],
    })
    await new Promise(resolve => setImmediate(resolve))
    const call = { toolName: 'write', args: { path: 'notes/a/b.md' } }

    expect(ctx.permissionRules.evaluate(call)).toEqual({ action: 'ask', reason: 'note writes need a human' })
    await ctx.permissionRules.addGrant({ tool: 'write', pathGlob: 'notes/**' })
    expect(ctx.permissionRules.evaluate(call)).toEqual({ action: 'allow' })
    expect(ctx.permissionRules.evaluate({ toolName: 'write', args: { path: 'notes/c.md' } }))
      .toEqual({ action: 'allow' })
  })

  it('leaves a non-matching grant inert', async () => {
    const path = await settingsDocument()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(FileSettingsProvider, { path, watch: false })
    await ctx.plugin(PermissionRuleService, {
      rules: [{ tool: 'bash', action: 'ask', reason: 'bash needs a human' }],
    })
    await new Promise(resolve => setImmediate(resolve))

    await ctx.permissionRules.addGrant({ tool: 'bash', commandPrefix: 'git' })

    expect(ctx.permissionRules.evaluate({ toolName: 'bash', args: { command: 'rm -rf /' } }))
      .toEqual({ action: 'ask', reason: 'bash needs a human' })
  })

  it('falls back to no grants when the settings provider detaches', async () => {
    const path = await settingsDocument()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    const settings = await ctx.plugin(FileSettingsProvider, { path, watch: false })
    await ctx.plugin(PermissionRuleService, { rules: [{ tool: 'bash', action: 'ask' }] })
    await new Promise(resolve => setImmediate(resolve))
    await ctx.permissionRules.addGrant({ tool: 'bash' })
    expect(ctx.permissionRules.evaluate({ toolName: 'bash', args: {} })).toEqual({ action: 'allow' })

    await settings.dispose()
    await new Promise(resolve => setImmediate(resolve))

    expect(ctx.permissionRules.grants).toEqual([])
    expect(ctx.permissionRules.evaluate({ toolName: 'bash', args: {} })).toEqual({ action: 'ask' })
  })
})

describe('/allow', () => {
  /** An ask rule the granted tool can actually match, so a grant is not inert. */
  const asksForBash: Config = { rules: [{ tool: 'bash', action: 'ask', reason: 'bash needs a human' }] }

  /** Mount the rules plugin beside the real command registry and a file-backed settings document. */
  async function commandBench(config: Config = {}): Promise<Context> {
    const path = await settingsDocument()
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(FileSettingsProvider, { path, watch: false })
    await ctx.plugin(PermissionRuleService, config)
    ctx.tools.register(bashTool([]))
    ctx.tools.register(writeTool)
    await new Promise(resolve => setImmediate(resolve))
    return ctx
  }

  it('registers only when a command registry is composed', async () => {
    const bare = await toolBench({})
    expect(bare.get('commands')).toBeUndefined()

    const ctx = await commandBench()
    const agent = await agentWithSession(ctx)
    expect(ctx.commands.list(agent)).toEqual([{
      name: 'allow',
      description: 'Grant standing permission for a tool, optionally limited to a command prefix',
      input: { hint: '<tool> [command-prefix]' },
    }])
  })

  it('grants a whole tool and confirms it without entering model history', async () => {
    const ctx = await commandBench(asksForBash)
    const agent = await agentWithSession(ctx)

    const execution = await ctx.commands.execute(agent, '/allow bash', signal)

    expect(execution?.result).toEqual({
      kind: 'success',
      text: 'granted: every bash call, when a permission rule would otherwise ask',
    })
    expect(ctx.permissionRules.grants).toEqual([{ tool: 'bash' }])
    const modelVisible = agent.session.events.filter(event => event.type === 'user/message')
    expect(modelVisible).toEqual([])
  })

  it('takes the rest of the line as the command prefix', async () => {
    const ctx = await commandBench(asksForBash)
    const agent = await agentWithSession(ctx)

    const execution = await ctx.commands.execute(agent, '/allow bash git   status --short', signal)

    expect(execution?.result).toEqual({
      kind: 'success',
      text: 'granted: bash commands starting with "git   status --short", when a permission rule would otherwise ask',
    })
    expect(ctx.permissionRules.grants).toEqual([{ tool: 'bash', commandPrefix: 'git   status --short' }])
  })

  it.each<[string, Config]>([
    ['no rules are configured at all — the shipped dsh-base composition', {}],
    ['the only rule for the tool cannot ask', { rules: [{ tool: 'bash', action: 'deny' }] }],
    ['an ask rule names a different tool', { rules: [{ tool: 'write', action: 'ask' }] }],
  ])('says the grant is inert when %s', async (_name, config) => {
    const ctx = await commandBench(config)
    const agent = await agentWithSession(ctx)

    const execution = await ctx.commands.execute(agent, '/allow bash', signal)

    expect(execution?.result).toEqual({
      kind: 'success',
      text: 'granted: every bash call, when a permission rule would otherwise ask.'
        + ' No configured rule currently asks for this tool, so this grant has no effect until one is added.',
    })
    // The grant is still recorded: the deployment may add the ask rule later.
    expect(ctx.permissionRules.grants).toEqual([{ tool: 'bash' }])
  })

  it.each([
    ['', 'usage: /allow <tool> [command-prefix]'],
    ['   ', 'usage: /allow <tool> [command-prefix]'],
  ])('refuses the empty input %j', async (input, text) => {
    const ctx = await commandBench()
    const agent = await agentWithSession(ctx)

    const execution = await ctx.commands.execute(agent, `/allow${input}`, signal)

    expect(execution?.result).toEqual({ kind: 'error', text })
    expect(ctx.permissionRules.grants).toEqual([])
  })

  it('resolves the tool name in the invoking agent\'s own scope', async () => {
    const ctx = await commandBench()
    const agent = await agentWithSession(ctx)
    // Visible only through this agent's scope, never in the global view.
    agent.ctx.tools.register(defineTool({
      name: 'agent_only',
      description: 'registered in one agent scope',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: () => Promise.resolve('ok'),
    }))
    expect(ctx.tools.get('agent_only')).toBeUndefined()

    const execution = await ctx.commands.execute(agent, '/allow agent_only', signal)

    expect(execution?.result?.kind).toBe('success')
    expect(execution?.result.text)
      .toContain('granted: every agent_only call, when a permission rule would otherwise ask')
    expect(ctx.permissionRules.grants).toEqual([{ tool: 'agent_only' }])
  })

  it('refuses a tool the registry does not know', async () => {
    const ctx = await commandBench()
    const agent = await agentWithSession(ctx)

    const execution = await ctx.commands.execute(agent, '/allow ghost rm', signal)

    expect(execution?.result).toEqual({ kind: 'error', text: 'unknown tool "ghost"' })
    expect(ctx.permissionRules.grants).toEqual([])
  })

  it.each([
    ['an Error rejection', new Error('disk is full'), 'could not store the grant: disk is full'],
    ['a non-Error rejection', 'disk is full', 'could not store the grant: disk is full'],
  ])('reports %s from the settings write as a command error rather than throwing', async (_name, thrown, text) => {
    const ctx = await commandBench()
    const agent = await agentWithSession(ctx)
    vi.spyOn(ctx.permissionRules, 'addGrant').mockRejectedValue(thrown)

    const execution = await ctx.commands.execute(agent, '/allow bash', signal)

    expect(execution?.result).toEqual({ kind: 'error', text })
  })
})
