import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId, LlmAdapter, LlmRuntime, type GenerateOptions, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool, type PreToolDecision, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import PermissionRuleService from '@deepseek-ai/dsh-permission-rules'
import { SESSION_FORMAT_VERSION, Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent'
import * as ApprovalAuto from '../src/index.ts'
import { APPROVAL_REVIEW_TIMEOUT_CODE, type Config } from '../src/index.ts'

const PROVIDER = 'test-provider'
const MODEL = 'test-model'
const ESCALATION = 'this call needs a human'

/** A scripted stream body, chosen per scenario. */
type Script = (options: GenerateOptions) => AsyncIterable<StreamChunk>

/** The only adapter the bench registers; every judge call lands here. */
class ScriptedAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []

  constructor(private readonly script: Script) {
    super()
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    yield * this.script(options)
  }
}

/** One complete text response, the shape a conforming judge produces. */
function says(text: string): Script {
  return async function * () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** A provider that never answers and only settles when its signal aborts. */
const hangs: Script = async function * (options) {
  await new Promise<never>((_resolve, reject) => {
    options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
  })
}

/** A provider that fails the request outright. */
const explodes: Script = async function * () {
  throw new Error('the provider is down')
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** A provider whose stream ends without producing the requested text. */
const truncates: Script = async function * () {
  yield { type: 'finish', reason: { kind: 'max-tokens' } }
}

/** A bash-shaped fixture recording every call that actually reached its body. */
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

/** A listener that escalates every `bash` call, standing in for a permission rule. */
function escalateBash(ctx: Context, reason: string | undefined): void {
  ctx.on('tools/pre-execute', (exec, next): Promise<PreToolDecision> => {
    if (exec.name !== 'bash') return next()
    return Promise.resolve<PreToolDecision>({ kind: 'ask', ...reason === undefined ? {} : { reason } })
  })
}

interface Bench {
  ctx: Context
  adapter: ScriptedAdapter
  reached: string[]
  agent: Agent
  session: Session
  events: (type: string) => SessionEvent[]
  /** The judge's own fiber, for the disposal contract. */
  judge: { dispose: () => Promise<unknown> }
}

/**
 * The real tool pipeline with the judge over it. The judge registers FIRST, so
 * its `next()` reaches the escalating listener registered after it — the same
 * outer-wraps-inner order the base bundle's row order establishes.
 */
async function bench(config: Config, script: Script = says('{"verdict":"allow","reason":"reads only"}'), options: {
  llm?: boolean
  route?: boolean
  /** An escalation that states no reason, on a session that records no cwd. */
  bare?: boolean
} = {}): Promise<Bench> {
  const reached: string[] = []
  const adapter = new ScriptedAdapter(script)
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  if (options.llm !== false) {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter([PROVIDER], adapter)
  }
  const bare = options.bare === true
  const judge = await ctx.plugin(ApprovalAuto, config)
  escalateBash(ctx, bare ? undefined : ESCALATION)
  ctx.tools.register(bashTool(reached))

  const id = SessionId('auto-1')
  const session = Session.create(id, undefined, {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: 0,
    ...bare ? {} : { cwd: '/workspace/repo' },
  })
  session.append('turn/start', { turn: 1 })
  if (options.route !== false) {
    session.append('request/header', {
      header: { config: { provider: PROVIDER, model: MODEL } },
      reason: 'initial',
    })
  }
  const agent = {
    id,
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

  return {
    ctx,
    adapter,
    reached,
    agent,
    session,
    events: type => session.events.filter(event => event.type === type),
    judge,
  }
}

/** Run one `bash` call through the real registry pipeline on the bench agent. */
function run(subject: Bench, command = 'git push origin main', callId = 'c1') {
  return subject.ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(callId),
    name: 'bash',
    arguments: { command },
    agent: subject.agent,
  })
}

/** The single text block of a tool result. */
function resultText(result: ToolExecutionResult): string {
  const block = result.content[0]
  return block?.type === 'text' ? block.text : ''
}

const ENABLED: Config = { enabled: true }

describe('judged escalations', () => {
  it('runs the call when the judge allows it', async () => {
    const subject = await bench(ENABLED, says('{"verdict":"allow","reason":"a read-only status probe"}'))

    const result = await run(subject)

    expect(result.isError).toBe(false)
    expect(subject.reached).toEqual(['git push origin main'])
  })

  it('refuses the call with the judge\'s own reason', async () => {
    const subject = await bench(ENABLED, says('{"verdict":"deny","reason":"this rewrites published history"}'))

    const result = await run(subject)

    expect(result.isError).toBe(true)
    expect(resultText(result)).toBe('Error: this rewrites published history')
    expect(subject.reached).toEqual([])
  })

  it.each<[string, Script]>([
    ['the judge defers', says('{"verdict":"defer","reason":"the intent is unclear"}')],
    ['the output is malformed', says('sure, that looks fine to me')],
    ['the output names an unknown verdict', says('{"verdict":"probably","reason":"eh"}')],
    ['the provider fails', explodes],
    ['the response is truncated', truncates],
  ])('returns the original ask unchanged when %s', async (_name, script) => {
    const subject = await bench(ENABLED, script)

    const result = await run(subject)

    // No approval service is composed, so an unchanged ask degrades to a deny
    // carrying the ORIGINAL escalation reason — proof the ask was not rewritten.
    expect(resultText(result)).toBe(`Error: ${ESCALATION}`)
    expect(subject.reached).toEqual([])
  })

  it('returns the original ask when the review times out, and audits the deferral', async () => {
    const subject = await bench({ enabled: true, timeoutMs: 5 }, hangs)

    const result = await run(subject)

    expect(resultText(result)).toBe(`Error: ${ESCALATION}`)
    expect(subject.adapter.calls).toHaveLength(1)
    const audit = subject.events('approval/auto-review')
    expect(audit).toHaveLength(1)
    expect(audit[0]?.data).toMatchObject({ toolName: 'bash', verdict: 'defer' })
    expect((audit[0]?.data as { reason: string }).reason).toContain(APPROVAL_REVIEW_TIMEOUT_CODE)
  })

  it('records a deferral and never runs the body when the caller cancels mid-review', async () => {
    const subject = await bench(ENABLED, hangs)
    const controller = new AbortController()

    const running = subject.ctx.tools.execute({
      signal: controller.signal,
      callId: CallId('cancelled'),
      name: 'bash',
      arguments: { command: 'git push' },
      agent: subject.agent,
    })
    await new Promise((resolve) => { setImmediate(resolve) })
    controller.abort()
    await running

    const audit = subject.events('approval/auto-review')
    expect(audit).toHaveLength(1)
    expect(audit[0]?.data).toMatchObject({ verdict: 'defer' })
    expect((audit[0]?.data as { reason: string }).reason).toContain('the review request failed')
    expect(subject.reached).toEqual([])
  })

  it('returns the original ask when no LLM service is composed', async () => {
    const subject = await bench(ENABLED, says('{"verdict":"allow","reason":"safe"}'), { llm: false })

    const result = await run(subject)

    expect(resultText(result)).toBe(`Error: ${ESCALATION}`)
    expect(subject.events('approval/auto-review')).toEqual([])
  })

  it('returns the original ask when no route can be resolved', async () => {
    const subject = await bench(ENABLED, says('{"verdict":"allow","reason":"safe"}'), { route: false })

    const result = await run(subject)

    expect(resultText(result)).toBe(`Error: ${ESCALATION}`)
    expect(subject.adapter.calls).toEqual([])
  })

  it('returns the original ask for a call with no agent to audit to', async () => {
    const subject = await bench(ENABLED)

    const result = await subject.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('agentless'),
      name: 'bash',
      arguments: { command: 'git push' },
    })

    expect(resultText(result)).toBe(`Error: ${ESCALATION}`)
    expect(subject.adapter.calls).toEqual([])
  })

  it('leaves a decision that is not an ask untouched and never calls the judge', async () => {
    const subject = await bench(ENABLED)

    const result = await subject.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('unescalated'),
      name: 'bash',
      arguments: { command: 'git push' },
      agent: subject.agent,
    })
    expect(result.isError).toBe(false)

    // A second tool the escalating listener ignores never reaches the judge.
    subject.ctx.tools.register(defineTool({
      name: 'echo',
      description: 'echo text',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: args => Promise.resolve(args.text),
    }))
    const plain = await subject.ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('plain'),
      name: 'echo',
      arguments: { text: 'hi' },
      agent: subject.agent,
    })

    expect(plain.isError).toBe(false)
    expect(subject.adapter.calls).toHaveLength(1)
  })
})

describe('the review prompt', () => {
  it('carries the escalation, the cwd, the sandbox mode, and the auxiliary purpose', async () => {
    const subject = await bench(ENABLED)
    setSandboxMode(subject.session, 'workspace-write')

    await run(subject)

    const call = subject.adapter.calls[0]
    expect(call?.purpose).toBe('approval-review')
    expect(call?.provider).toBe(PROVIDER)
    expect(call?.model).toBe(MODEL)
    expect(call?.maxTokens).toBe(512)
    expect(call?.sessionId).toBe(subject.session.id)
    const text = JSON.stringify(call?.messages)
    expect(text).toContain('bash')
    expect(text).toContain(ESCALATION)
    expect(text).toContain('/workspace/repo')
    expect(text).toContain('workspace-write')
    expect(text).toContain('git push origin main')
  })

  it('routes through the configured provider and model instead of the session route', async () => {
    const subject = await bench({ enabled: true, provider: PROVIDER, model: 'judge-model' }, says('{"verdict":"allow","reason":"safe"}'), { route: false })

    await run(subject)

    expect(subject.adapter.calls[0]?.model).toBe('judge-model')
    expect(subject.events('approval/auto-review')[0]?.data).toMatchObject({ model: 'judge-model' })
  })

  it('marks an escalation reason and a working directory it cannot resolve as unknown', async () => {
    const subject = await bench(ENABLED, says('{"verdict":"defer","reason":"nothing to go on"}'), { bare: true })

    const result = await run(subject)

    const text = JSON.stringify(subject.adapter.calls[0]?.messages)
    expect(text).toContain('Escalation reason: unknown')
    expect(text).toContain('Working directory: unknown')
    // An ask with no reason degrades to the registry's own refusal text.
    expect(resultText(result)).toBe('Error: tool "bash" requires approval (not yet supported)')
  })

  it('injects no model-visible message of its own', async () => {
    const subject = await bench(ENABLED)

    await run(subject)

    expect(subject.events('user/message')).toEqual([])
  })
})

describe('the audit trail', () => {
  it.each<[string, Script, string]>([
    ['allow', says('{"verdict":"allow","reason":"a read-only probe"}'), 'allow'],
    ['deny', says('{"verdict":"deny","reason":"destructive"}'), 'deny'],
    ['defer', says('{"verdict":"defer","reason":"unclear"}'), 'defer'],
    ['a failed review', explodes, 'defer'],
  ])('appends exactly one ignorable record for %s', async (_name, script, verdict) => {
    const subject = await bench(ENABLED, script)

    await run(subject)

    const audit = subject.events('approval/auto-review')
    expect(audit).toHaveLength(1)
    expect(audit[0]?.ignorable).toBe(true)
    expect(audit[0]?.data).toMatchObject({ toolName: 'bash', verdict, provider: PROVIDER, model: MODEL })
    expect((audit[0]?.data as { reason: string }).reason.length).toBeGreaterThan(0)
  })

  it('records one review per judged call', async () => {
    const subject = await bench(ENABLED, says('{"verdict":"allow","reason":"safe"}'))

    await run(subject, 'git push one', 'c1')
    await run(subject, 'git push two', 'c2')

    expect(subject.events('approval/auto-review')).toHaveLength(2)
  })
})

describe('the disabled default', () => {
  it('registers no listener, calls no model, and logs nothing', async () => {
    const subject = await bench({})

    const result = await run(subject)

    expect(resultText(result)).toBe(`Error: ${ESCALATION}`)
    expect(subject.adapter.calls).toEqual([])
    expect(subject.events('approval/auto-review')).toEqual([])
  })

  it('mounts in a composition that has no LLM service at all', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)

    await expect(ctx.plugin(ApprovalAuto, {})).resolves.toBeDefined()
    expect(ctx.get('llm')).toBeUndefined()
  })
})

describe('load-time validation', () => {
  it.each<[string, Config]>([
    ['a provider without a model', { enabled: true, provider: PROVIDER }],
    ['a model without a provider', { enabled: true, model: MODEL }],
    ['an empty provider', { enabled: true, provider: '', model: MODEL }],
    ['an empty model', { enabled: true, provider: PROVIDER, model: '' }],
    ['a fractional maxOutputTokens', { enabled: true, maxOutputTokens: 1.5 }],
    ['a zero maxOutputTokens', { enabled: true, maxOutputTokens: 0 }],
    ['a zero timeoutMs', { enabled: true, timeoutMs: 0 }],
    ['a timeoutMs past the timer ceiling', { enabled: true, timeoutMs: 2 ** 31 }],
  ])('refuses %s at load', async (_name, config) => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)

    await expect(ctx.plugin(ApprovalAuto, config)).rejects.toThrow(/approval-auto/)
  })

  it('refuses an invalid route even while disabled, so enabling it later cannot surprise', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)

    await expect(ctx.plugin(ApprovalAuto, { provider: PROVIDER })).rejects.toThrow(/approval-auto/)
  })
})

describe('composition with permission-rules', () => {
  const RULE_REASON = 'git commands need a human'

  /**
   * Mount the two plugins in the given order over the real pipeline and run one
   * `git status` call. Registration order is the whole contract under test.
   */
  async function composed(judgeFirst: boolean) {
    const reached: string[] = []
    const adapter = new ScriptedAdapter(says('{"verdict":"allow","reason":"the status probe only reads"}'))
    const rules = { rules: [{ tool: 'bash', commandPrefix: 'git', action: 'ask' as const, reason: RULE_REASON }] }
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter([PROVIDER], adapter)
    if (judgeFirst) {
      await ctx.plugin(ApprovalAuto, ENABLED)
      await ctx.plugin(PermissionRuleService, rules)
    } else {
      await ctx.plugin(PermissionRuleService, rules)
      await ctx.plugin(ApprovalAuto, ENABLED)
    }
    ctx.tools.register(bashTool(reached))

    const id = SessionId(judgeFirst ? 'judge-first' : 'rules-first')
    const session = Session.create(id, undefined, { version: SESSION_FORMAT_VERSION, id, createdAt: 0, cwd: '/repo' })
    session.append('turn/start', { turn: 1 })
    session.append('request/header', { header: { config: { provider: PROVIDER, model: MODEL } }, reason: 'initial' })
    const agent = { id, session, options: {} } as unknown as Agent
    await ctx.plugin(Object.assign((inner: Context) => { (agent as { ctx?: Context }).ctx = createScope(inner, agent).ctx }, {
      inject: ['tools'],
    }))

    const result = await ctx.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('composed-1'),
      name: 'bash',
      arguments: { command: 'git status' },
      agent,
    })
    return { adapter, reached, result }
  }

  it('reviews the ask a permission rule raised when it is mounted first', async () => {
    const { adapter, reached, result } = await composed(true)

    expect(result.isError).toBe(false)
    expect(reached).toEqual(['git status'])
    expect(adapter.calls[0]?.messages.some(message => JSON.stringify(message).includes(RULE_REASON))).toBe(true)
  })

  it('reviews nothing when it is mounted after the rules', async () => {
    const { adapter, reached, result } = await composed(false)

    // The judge's own `next()` now reaches only the registry's default allow,
    // so the rule's ask never passes through it and degrades as it would alone.
    expect(resultText(result)).toBe(`Error: ${RULE_REASON}`)
    expect(reached).toEqual([])
    expect(adapter.calls).toEqual([])
  })
})

describe('disposal', () => {
  it('stops reviewing once its fiber is disposed', async () => {
    const subject = await bench(ENABLED, says('{"verdict":"allow","reason":"safe"}'))
    await expect(run(subject, 'git push once', 'before')).resolves.toMatchObject({ isError: false })

    await subject.judge.dispose()

    const result = await run(subject, 'git push twice', 'after')
    expect(resultText(result)).toBe(`Error: ${ESCALATION}`)
    expect(subject.adapter.calls).toHaveLength(1)
    expect(subject.reached).toEqual(['git push once'])
  })
})
