/**
 * @deepseek-ai/dsh-headless — one-shot direct Agent driver. The bundle patch
 * rides over dsh-base without Host, HTTP, or browser plugins; this runner
 * creates one Agent through the core registry, drives the task to quiescence,
 * flushes its Session, prints what `outputFormat` selects, and exits.
 *
 * @module @deepseek-ai/dsh-headless
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createStreamJsonWriter, OUTPUT_FORMATS, type OutputFormat, type StreamJsonWriter } from './stream-json.ts'
// Empty type imports carry the loader Context merge for the settlement await
// and the cmdline Context merge for the appExit host value.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-cmdline'

/** Stable Cordis plugin name. */
export const name = 'headless-runner'

/** Core services required before the one-shot turn can start. */
export const inject = ['agentDefaultModel', 'agents', 'sessions']

/** Plugin config: the invocation this app's injected provider service resolved. */
export interface Config {
  /** The prompt text for the single run. */
  task: string
  /** What the run writes to stdout; `text` prints only the final assistant message. */
  outputFormat: OutputFormat
}

export const Config: z<Config> = z.object({
  task: z.string().required(),
  outputFormat: z.union(OUTPUT_FORMATS.map(format => z.const(format))).default('text'),
})

/** Outcome of one owned run interval. */
interface RunOutcome {
  text: string
  reason: SessionEvent<'turn/end'>['data']['reason'] | undefined
}

/** Process-facing effects of one run: output streams plus the launcher's bounded exit request. */
interface HeadlessIo {
  stdout: { write(chunk: string): unknown }
  stderr: { write(chunk: string): unknown }
  /** Request process exit with `code` after the tree disposes. */
  exit(code: number): void
}

/** The process streams the runner writes to; tests substitute captures. */
export const internals: { stdout: HeadlessIo['stdout']; stderr: HeadlessIo['stderr'] } = {
  stdout: process.stdout,
  stderr: process.stderr,
}

/** Aggregate the last assistant text and turn outcome in one owned interval. */
function summarize(events: readonly SessionEvent[], firstSeq: number): RunOutcome {
  let started = false
  let text = ''
  let reason: SessionEvent<'turn/end'>['data']['reason'] | undefined
  for (const event of events) {
    if (event.seq < firstSeq) continue
    if (event.type === 'turn/start') {
      started = true
      continue
    }
    if (!started) continue
    if (event.type === 'assistant/message') {
      const joined = event.data.message.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('')
      if (joined !== '') text = joined
    }
    if (event.type === 'turn/end') reason = event.data.reason
  }
  return { text, reason }
}

/**
 * Report an unexpected direct-driver failure and request a failing exit. An
 * open stream is terminated first: a consumer blocking on the result frame
 * unblocks on every path, with the reason on stderr.
 */
function fail(io: HeadlessIo, stream: StreamJsonWriter | undefined, error: unknown): void {
  stream?.result({ finalResponse: '', turnEnd: null })
  io.stderr.write(`dsh: ${error instanceof Error ? error.message : String(error)}\n`)
  io.exit(1)
}

/**
 * Run one task through a freshly created Agent and request process exit.
 * @param ctx - plugin context carrying the Agent, default model, Session, and launcher IO services.
 * @param config - the run's task text and stdout format.
 * @param io - process-facing effects.
 * @param stream - the open stream-json stdout stream, absent in text mode.
 */
async function run(ctx: Context, config: Config, io: HeadlessIo, stream: StreamJsonWriter | undefined): Promise<void> {
  // Loader siblings mount concurrently. Await the complete application before
  // creating an Agent so its scoped tools and adapters are not half-composed.
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const sessions = ctx.get('sessions')
  // Early process shutdown can dispose the tree while settlement is pending.
  // No Agent, and so no session, ever existed on this path, but a stream-json
  // consumer blocking on the result frame must still unblock.
  if (agents === undefined || defaultModel === undefined || sessions === undefined) {
    stream?.result({ finalResponse: '', turnEnd: null })
    return
  }

  const sessionId = SessionId(`session-${randomUUID()}`)
  // Observe before the Agent exists: the session's opening events (permission
  // preset, sandbox mode, the task's inbox receipt) commit during creation, so
  // a stream installed afterwards would start mid-log.
  const disposeStream = stream === undefined
    ? undefined
    : ctx.on('session/event', (session, event) => {
      if (session.id === sessionId) stream.event(event)
    })

  let outcome: RunOutcome
  try {
    const selection = defaultModel.currentSelection()
    // This bundle composes no preset roster, so the model-facing rows sit in the
    // host plane and the agent reads them from the global layer. A deployment
    // that DOES configure one has to join it here first
    // (@deepseek-ai/dsh-agent-presets README, "Composing a child agent").
    const { agent } = await agents.create({
      sessionId,
      meta: { cwd: process.cwd() },
      agentOptions: { provider: selection.provider, model: selection.model },
      setup: (agentCtx) => {
        const selected: ModelSelectionRef = { current: selection, assembled: undefined }
        installModelSelection(agentCtx, selected)
      },
    })
    await agent.whenIdle()
    const firstSeq = agent.session.seq
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: config.task }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()
    await sessions.flush(agent.session)
    outcome = summarize(agent.session.events, firstSeq)
  } finally {
    // Stop observing at the flush barrier: the result frame is the stream's
    // last line, so nothing this run's teardown appends may follow it.
    disposeStream?.()
  }
  if (stream === undefined) io.stdout.write(outcome.text + '\n')
  else stream.result({ finalResponse: outcome.text, turnEnd: outcome.reason?.kind ?? null })
  // A failed frame already reported the failure and requested exit 1.
  if (stream?.failed === true) return
  if (outcome.reason?.kind === 'error') {
    io.stderr.write(`dsh: ${outcome.reason.error.code}: ${outcome.reason.error.message}\n`)
  }
  io.exit(outcome.reason?.kind === 'completed' ? 0 : 1)
}

/**
 * Mount the one-shot direct driver.
 * @param ctx - plugin context carrying core services and the launcher-provided exit request.
 * @param config - validated task and output-format config.
 */
export function apply(ctx: Context, config: Config): void {
  // Read through the global service store, not the property proxy: appExit is
  // an optional host value, never an injected dependency.
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('headless-runner: the launcher must provide ctx.appExit before the tree mounts')
  }
  const io: HeadlessIo = { stdout: internals.stdout, stderr: internals.stderr, exit }
  // The writer is created here, not inside the run, so a thrown failure can
  // still terminate the stream it may already have written frames to.
  const stream = config.outputFormat === 'stream-json' ? createStreamJsonWriter(io) : undefined
  void run(ctx, config, io, stream).catch((error: unknown) => { fail(io, stream, error) })
}
