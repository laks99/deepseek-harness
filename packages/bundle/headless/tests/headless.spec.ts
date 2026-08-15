/** Direct one-shot Agent driving, durable aggregation, flushing, and exit mapping. */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import { apply, Config, internals } from '../src/index.ts'

const originalInternals = { ...internals }
afterEach(() => { Object.assign(internals, originalInternals) })

interface Script {
  before?(session: Session): void
  afterPrompt(session: Session, message: UserMessage): Promise<void> | void
}

function appendTurn(
  session: Session,
  turn: number,
  message: UserMessage,
  text: string | undefined,
  completed: boolean,
): void {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('user/message', message, { surfaceOp: 'append' })
  if (text !== undefined) {
    session.append('assistant/message', {
      turn,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text }],
        source: { provider: 'test-provider', model: 'test-model' },
      }),
    }, { surfaceOp: 'append' })
  }
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', {
    turn,
    reason: completed
      ? { kind: 'completed' }
      : { kind: 'aborted', reason: { kind: 'user' } },
  })
}

/** Mount the real registries around a small scripted Agent factory. */
async function bench(script: Script): Promise<{
  ctx: Context
  run(config?: Partial<Config>): Promise<{ code: number; out: string; err: string; order: string[] }>
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentDefaultModelConfig, { provider: 'test-provider', model: 'test-model' })
  ctx.agents.setFactory({
    async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
      const session = ctx.sessions.create(options.sessionId, {
        ...options.meta === undefined ? {} : { meta: options.meta },
      })
      let idle = Promise.resolve()
      const agent = {} as Agent
      const agentCtx = ownerCtx.extend({ agent })
      Object.assign(agent, {
        id: session.id,
        options: options.agentOptions ?? {},
        session,
        inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
        status: 'idle',
        ctx: agentCtx,
        cancel: () => {},
        runMaintenance: () => Promise.reject(new Error('not used')),
        send: () => {},
        followup: (message: UserMessage) => {
          agent.inbox.append('next-turn', message)
          idle = Promise.resolve().then(() => script.afterPrompt(session, message))
        },
        steer: () => {},
        inject: () => {},
        whenIdle: () => idle,
      } satisfies Partial<Agent>)
      await options.setup?.(agentCtx)
      script.before?.(session)
      ctx.agents.register(agent)
      return { agent, dispose: () => Promise.resolve() }
    },
    resume: () => Promise.reject(new Error('not used')),
  })
  return {
    ctx,
    run: async (config: Partial<Config> = {}) => {
      let out = ''
      let err = ''
      const order: string[] = []
      ctx.on('session/flush', () => { order.push('flush') })
      internals.stdout = { write: (chunk: string) => { out += chunk; return true } }
      internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
      const exited = new Promise<number>((resolve) => {
        ctx.provide('appExit', (code: number) => { order.push('exit'); resolve(code) })
      })
      apply(ctx, { task: 'do the thing', outputFormat: 'text', ...config })
      return { code: await exited, out, err, order }
    },
  }
}

/** One mounted bench, named so a script closure can reach the tree it runs in. */
type Bench = Awaited<ReturnType<typeof bench>>

/** The stream-json lines one run wrote, parsed in emission order. */
function frames(out: string): Record<string, unknown>[] {
  return out.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('headless runner', () => {
  it('aggregates the final text across the complete idle-to-idle interval and flushes before exit', async () => {
    const test = await bench({
      before(session) {
        const setupMessage = {
          role: 'user', content: [{ type: 'text', text: 'setup' }], source: { kind: 'user' }, id: 'setup',
        } as UserMessage
        appendTurn(session, 0, setupMessage, 'pre-task noise', true)
      },
      async afterPrompt(session, message) {
        await Promise.resolve()
        appendTurn(session, 1, message, '', true)
        appendTurn(session, 2, message, 'final answer', true)
      },
    })
    const result = await test.run()
    expect(result).toEqual({
      code: 0,
      out: 'final answer\n',
      err: '',
      order: ['flush', 'exit'],
    })
    await test.ctx.fiber.dispose()
  })

  it('waits for asynchronously appended events instead of racing Agent idleness', async () => {
    const test = await bench({
      afterPrompt: async (session, message) => {
        await new Promise(resolve => setTimeout(resolve, 5))
        appendTurn(session, 1, message, 'race-free answer', true)
      },
    })
    expect(await test.run()).toMatchObject({ code: 0, out: 'race-free answer\n', err: '' })
    await test.ctx.fiber.dispose()
  })

  it('exits 1 when the final turn does not complete', async () => {
    const test = await bench({
      afterPrompt(session, message) { appendTurn(session, 1, message, undefined, false) },
    })
    expect(await test.run()).toMatchObject({ code: 1, out: '\n', err: '' })
    await test.ctx.fiber.dispose()
  })

  it('prints the durable model failure when the final turn ends in error', async () => {
    const test = await bench({
      afterPrompt(session, message) {
        session.append('turn/start', { turn: 1 })
        session.append('step/start', { turn: 1, step: 1 })
        session.append('user/message', message, { surfaceOp: 'append' })
        session.append('step/end', { turn: 1, step: 1 })
        session.append('turn/end', {
          turn: 1,
          reason: { kind: 'error', error: { code: 'SERVER', message: 'provider unavailable' } },
        })
      },
    })
    expect(await test.run()).toMatchObject({
      code: 1,
      out: '\n',
      err: 'dsh: SERVER: provider unavailable\n',
    })
    await test.ctx.fiber.dispose()
  })

  it('exits 1 when the owned interval contains no turn', async () => {
    const test = await bench({ afterPrompt: () => {} })
    expect(await test.run()).toMatchObject({ code: 1, out: '\n', err: '' })
    await test.ctx.fiber.dispose()
  })

  it('streams every committed event in seq order and ends with the result frame', async () => {
    const test = await bench({
      before(session) {
        const setupMessage = {
          role: 'user', content: [{ type: 'text', text: 'setup' }], source: { kind: 'user' }, id: 'setup',
        } as UserMessage
        appendTurn(session, 0, setupMessage, 'pre-task noise', true)
      },
      afterPrompt(session, message) { appendTurn(session, 1, message, 'final answer', true) },
    })
    const result = await test.run({ outputFormat: 'stream-json' })
    const written = frames(result.out)
    const session = test.ctx.agents.roots()[0]!.session
    expect(written.slice(0, -1)).toEqual(session.events.map(event => ({ type: 'event', event })))
    expect(written.slice(0, -1).map(frame => (frame.event as { seq: number }).seq))
      .toEqual(session.events.map(event => event.seq))
    expect(written.at(-1)).toEqual({ type: 'result', finalResponse: 'final answer', turnEnd: 'completed' })
    expect(result).toMatchObject({ code: 0, err: '', order: ['flush', 'exit'] })
    await test.ctx.fiber.dispose()
  })

  it('agrees with text mode on the final response, stderr, and exit code', async () => {
    const script: Script = {
      afterPrompt(session, message) {
        session.append('turn/start', { turn: 1 })
        session.append('user/message', message, { surfaceOp: 'append' })
        session.append('turn/end', {
          turn: 1,
          reason: { kind: 'error', error: { code: 'SERVER', message: 'provider unavailable' } },
        })
      },
    }
    const text = await (await bench(script)).run()
    const streamed = await (await bench(script)).run({ outputFormat: 'stream-json' })
    expect(text.out).toBe('\n')
    expect(frames(streamed.out).at(-1)).toEqual({ type: 'result', finalResponse: '', turnEnd: 'error' })
    expect(streamed.err).toBe(text.err)
    expect(streamed.code).toBe(text.code)
    expect(streamed.err).toBe('dsh: SERVER: provider unavailable\n')
    expect(streamed.code).toBe(1)
  })

  it('reports a closed-no-turn interval as a null turn end and exits 1', async () => {
    const test = await bench({ afterPrompt: () => {} })
    const result = await test.run({ outputFormat: 'stream-json' })
    expect(frames(result.out).at(-1)).toEqual({ type: 'result', finalResponse: '', turnEnd: null })
    expect(result).toMatchObject({ code: 1, err: '' })
    await test.ctx.fiber.dispose()
  })

  it('streams only the run own session, not a sibling session in the same tree', async () => {
    const test: Bench = await bench({
      afterPrompt(session, message) {
        const sibling = test.ctx.sessions.create(SessionId('session-sibling'), {})
        sibling.append('turn/start', { turn: 9 })
        appendTurn(session, 1, message, 'final answer', true)
      },
    })
    const result = await test.run({ outputFormat: 'stream-json' })
    expect(result.out).not.toContain('"turn":9')
    expect(frames(result.out).at(-1)).toEqual({ type: 'result', finalResponse: 'final answer', turnEnd: 'completed' })
    await test.ctx.fiber.dispose()
  })

  it('fails loud without exiting 0 when the result frame cannot reach stdout', async () => {
    const test = await bench({
      afterPrompt(session, message) { appendTurn(session, 1, message, 'final answer', true) },
    })
    let out = ''
    let err = ''
    const exits: number[] = []
    const exited = new Promise<void>((resolve) => {
      test.ctx.provide('appExit', (code: number) => { exits.push(code); resolve() })
    })
    internals.stdout = {
      write: (chunk: string) => {
        if (chunk.includes('"type":"result"')) throw new Error('EPIPE: broken pipe')
        out += chunk
        return true
      },
    }
    internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
    apply(test.ctx, { task: 'do the thing', outputFormat: 'stream-json' })
    await exited
    expect(exits).toEqual([1])
    expect(err).toBe('dsh: stream-json result frame could not be written: EPIPE: broken pipe\n')
    expect(out).not.toContain('"type":"result"')
    expect(frames(out).at(-1)).toMatchObject({ type: 'event', event: { type: 'turn/end' } })
    await test.ctx.fiber.dispose()
  })

  it('fails loud and writes no result frame when a frame cannot reach stdout', async () => {
    const test = await bench({
      afterPrompt(session, message) { appendTurn(session, 1, message, 'unreachable', true) },
    })
    let err = ''
    const exited = new Promise<number>((resolve) => {
      test.ctx.provide('appExit', resolve)
    })
    internals.stdout = { write: () => { throw new Error('EPIPE: broken pipe') } }
    internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
    apply(test.ctx, { task: 'do the thing', outputFormat: 'stream-json' })
    expect(await exited).toBe(1)
    expect(err).toBe('dsh: stream-json frame for session event "agent/inbox/spliced" (seq 0) could not be written: EPIPE: broken pipe\n')
    await test.ctx.fiber.dispose()
  })

  it('terminates the stream with an empty result frame when the run throws', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    let out = ''
    let err = ''
    internals.stdout = { write: (chunk: string) => { out += chunk; return true } }
    internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
    const exited = new Promise<number>((resolve) => {
      ctx.provide('appExit', resolve)
    })
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
    let streamed: Session | undefined
    ctx.provide('agents', {
      // Commit events the caller has already seen streamed, then fail the run.
      create: ({ sessionId }: { sessionId: SessionId }) => {
        streamed = ctx.sessions.create(sessionId, {})
        streamed.append('turn/start', { turn: 1 })
        return Promise.reject(new Error('factory exploded'))
      },
    } as never)
    apply(ctx, { task: 't', outputFormat: 'stream-json' })
    expect(await exited).toBe(1)
    expect(frames(out)).toEqual([
      { type: 'event', event: streamed?.events[0] },
      { type: 'result', finalResponse: '', turnEnd: null },
    ])
    expect(streamed?.events).toHaveLength(1)
    expect(err).toBe('dsh: factory exploded\n')
    await ctx.fiber.dispose()
  })

  it('reports a direct Agent creation failure', async () => {
    const ctx = new Context()
    let err = ''
    internals.stdout = { write: () => true }
    internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
    const exited = new Promise<number>((resolve) => {
      ctx.provide('appExit', resolve)
    })
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
    ctx.provide('sessions', { flush: () => Promise.resolve(true) } as never)
    ctx.provide('agents', { create: () => Promise.reject(new Error('factory exploded')) } as never)
    apply(ctx, { task: 't', outputFormat: 'text' })
    expect(await exited).toBe(1)
    expect(err).toBe('dsh: factory exploded\n')
    await ctx.fiber.dispose()
  })

  it('stringifies a non-Error Agent creation failure', async () => {
    const ctx = new Context()
    let err = ''
    internals.stdout = { write: () => true }
    internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
    const exited = new Promise<number>((resolve) => {
      ctx.provide('appExit', resolve)
    })
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
    ctx.provide('sessions', { flush: () => Promise.resolve(true) } as never)
    const rejected = {
      then(_resolve: (value: never) => void, reject: (reason: unknown) => void): void {
        reject('factory exploded')
      },
    }
    ctx.provide('agents', { create: () => rejected } as never)
    apply(ctx, { task: 't', outputFormat: 'text' })
    expect(await exited).toBe(1)
    expect(err).toBe('dsh: factory exploded\n')
    await ctx.fiber.dispose()
  })

  it('abandons a run when the tree is disposed during Loader settlement', async () => {
    const ctx = new Context()
    let exited = false
    internals.stdout = { write: () => true }
    internals.stderr = { write: () => true }
    ctx.provide('appExit', () => { exited = true })
    const services = ctx.plugin((child: Context) => {
      child.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
      child.provide('sessions', {} as never)
      child.provide('agents', {} as never)
    })
    await services
    let release: () => void
    const settlement = new Promise<void>((resolve) => { release = resolve })
    ctx.provide('loader', { await: () => settlement } as never)
    apply(ctx, { task: 't', outputFormat: 'text' })
    await services.dispose()
    release!()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(exited).toBe(false)
    await ctx.fiber.dispose()
  })

  it('still writes the empty result frame in stream-json mode when the tree is disposed during Loader settlement', async () => {
    const ctx = new Context()
    let exited = false
    let out = ''
    internals.stdout = { write: (chunk: string) => { out += chunk; return true } }
    internals.stderr = { write: () => true }
    ctx.provide('appExit', () => { exited = true })
    const services = ctx.plugin((child: Context) => {
      child.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
      child.provide('sessions', {} as never)
      child.provide('agents', {} as never)
    })
    await services
    let release: () => void
    const settlement = new Promise<void>((resolve) => { release = resolve })
    ctx.provide('loader', { await: () => settlement } as never)
    apply(ctx, { task: 't', outputFormat: 'stream-json' })
    await services.dispose()
    release!()
    await new Promise(resolve => setTimeout(resolve, 10))
    // Abandonment does not request an exit (unchanged from the text-mode
    // case above) — whatever else is tearing the process down owns that —
    // but a consumer blocking on the result frame must not hang either way.
    expect(exited).toBe(false)
    expect(frames(out)).toEqual([{ type: 'result', finalResponse: '', turnEnd: null }])
    await ctx.fiber.dispose()
  })

  it('fails loud without the launcher-provided exit request', () => {
    const ctx = new Context()
    expect(() => { apply(ctx, { task: 't', outputFormat: 'text' }) }).toThrow('must provide ctx.appExit')
  })

  it('validates config: the task is required and the output format defaults to text', () => {
    expect(() => new Config({} as never)).toThrow()
    expect(() => new Config({ task: 'x', outputFormat: 'jsonl' } as never)).toThrow()
    expect(new Config({ task: 'x' } as never)).toEqual({ task: 'x', outputFormat: 'text' })
    expect(new Config({ task: 'x', outputFormat: 'stream-json' })).toEqual({ task: 'x', outputFormat: 'stream-json' })
  })
})
