/**
 * Opt-in automatic review of permission escalations ("auto mode"). The plugin
 * wraps `tools/pre-execute`: it delegates first, and only when the composed
 * pipeline below it resolved to `ask` does it spend one auxiliary model call
 * deciding whether that escalation really needs a human. `allow` runs the call,
 * `deny` refuses it with the judge's own reason, and everything else — a
 * deferral, a failure, a timeout, an unparseable reply, an absent LLM service —
 * returns the original `ask` untouched. The judge can only resolve or return an
 * escalation; it can never create permission the pipeline did not already
 * consider granting.
 *
 * Disabled by default: with `enabled: false` no listener is registered at all,
 * so a composition that ships the row pays nothing.
 *
 * @module @deepseek-ai/dsh-approval-auto
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { BlockAssembler, assertNever, createUserMessage } from '@deepseek-ai/dsh-llm'
import type LlmRuntime from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import { effectiveSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import type { JsonValue, Session } from '@deepseek-ai/dsh-session'
import { MAX_TIMER_DELAY_MS, deadline } from '@deepseek-ai/dsh-timeout'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import {
  APPROVAL_REVIEW_SYSTEM_PROMPT,
  buildReviewPrompt,
  parseVerdict,
} from './judge.ts'
import type { AutoReviewOutcome, AutoReviewVerdict } from './judge.ts'

// The prompt text, the elision helper, and the parser are the judge's private
// mechanism; only the verdict vocabulary reaches the session event's payload.
export type { AutoReviewOutcome, AutoReviewVerdict } from './judge.ts'

/** Cordis plugin name. */
export const name = 'approval-auto'

/** The tool registry owns the `tools/pre-execute` waterfall this plugin joins. */
export const inject = ['tools']

/** Capability-owned timeout reason code for one auxiliary review request. */
export const APPROVAL_REVIEW_TIMEOUT_CODE = 'APPROVAL_REVIEW_TIMEOUT'

/** Message source stamped on the review prompt, so it is never mistaken for user text. */
const REVIEW_SOURCE = { kind: 'plugin', plugin: 'dsh-approval-auto' } as const

/** Exactly one automatic review, as recorded in the session log. */
export interface ApprovalAutoReviewEventData {
  /** Name of the tool whose escalation was reviewed. */
  readonly toolName: string
  /** What the review resolved. */
  readonly verdict: AutoReviewVerdict
  /** The recorded justification: the judge's sentence, or the failure that forced a deferral. */
  readonly reason: string
  /** Provider route the review actually used. */
  readonly provider: string
  /** Model the review actually used. */
  readonly model: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * A pending permission escalation was reviewed by the automatic judge —
     * log-only audit (like `approval/asked`; NOT a surface event, carries no
     * `surfaceOp`), appended exactly once per reviewed call and marked
     * ignorable because losing it cannot change how the rest of the log
     * reconstructs. `verdict` is what the review resolved: `allow` ran the
     * call, `deny` refused it with `reason`, and `defer` escalated to the human
     * with the original ask intact. A review that failed, timed out, or replied
     * outside the required form is also recorded as `defer`, with `reason`
     * naming the cause. `provider` and `model` are the route the review used,
     * which is the session's own route unless the deployment configured one.
     */
    'approval/auto-review': ApprovalAutoReviewEventData
  }
}

/** Deployment policy for the automatic approval judge. */
export interface Config {
  /**
   * Whether escalations are reviewed. Default `false`: auto mode is opt-in,
   * because it converts decisions a human would otherwise make.
   */
  enabled?: boolean
  /** Explicit review provider route; must be paired with `model`. */
  provider?: string
  /** Explicit review model id; must be paired with `provider`. */
  model?: string
  /** Output-token cap for one review reply (default 512). */
  maxOutputTokens?: number
  /** End-to-end deadline for one review request in milliseconds (default 20000). */
  timeoutMs?: number
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(false),
  provider: z.string(),
  model: z.string(),
  maxOutputTokens: z.number().default(512),
  timeoutMs: z.number().default(20_000),
})

/** Validated policy, with the schema's defaults materialized. */
interface ResolvedConfig {
  readonly enabled: boolean
  readonly provider?: string
  readonly model?: string
  readonly maxOutputTokens: number
  readonly timeoutMs: number
}

/** The model route one review dispatches through. */
interface Route {
  readonly provider: string
  readonly model: string
}

/** Reject one non-positive-integer limit at load. */
function assertPositiveInteger(field: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`approval-auto: ${field} must be a positive integer`)
  }
}

/**
 * Validate the deployment's policy. Runs even while disabled, so a route typo
 * fails at load rather than the first time someone flips `enabled`.
 * @throws when the route is half-specified or a limit is out of range.
 */
function resolveConfig(config: Config): ResolvedConfig {
  // schemastery's .default() guarantees these three after validation.
  const enabled = config.enabled as boolean
  const maxOutputTokens = config.maxOutputTokens as number
  const timeoutMs = config.timeoutMs as number
  assertPositiveInteger('maxOutputTokens', maxOutputTokens)
  assertPositiveInteger('timeoutMs', timeoutMs)
  if (timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`approval-auto: timeoutMs must not exceed ${MAX_TIMER_DELAY_MS}`)
  }
  const hasProvider = config.provider !== undefined
  const hasModel = config.model !== undefined
  if (hasProvider !== hasModel) {
    throw new Error('approval-auto: provider and model must be configured together')
  }
  if (hasProvider && (config.provider?.length === 0 || config.model?.length === 0)) {
    throw new Error('approval-auto: provider and model must be non-empty strings')
  }
  return {
    enabled,
    ...config.provider === undefined ? {} : { provider: config.provider },
    ...config.model === undefined ? {} : { model: config.model },
    maxOutputTokens,
    timeoutMs,
  }
}

/** The route the review dispatches through: the configured pair, else the session's last logged one. */
function resolveRoute(config: ResolvedConfig, session: Session): Route | undefined {
  if (config.provider !== undefined && config.model !== undefined) {
    return { provider: config.provider, model: config.model }
  }
  return session.requestHeader()?.config
}

/**
 * Run one review to completion and reduce every failure mode to a deferral, so
 * the caller's only job is to record the outcome and act on it.
 */
async function requestVerdict(
  llm: LlmRuntime,
  config: ResolvedConfig,
  session: Session,
  route: Route,
  exec: ToolExecution,
  ask: Extract<PreToolDecision, { kind: 'ask' }>,
): Promise<AutoReviewOutcome> {
  const sandboxMode = effectiveSandboxMode(session.events)
  const messages: Message[] = [createUserMessage({
    content: [{
      type: 'text',
      text: buildReviewPrompt({
        toolName: exec.name,
        // The registry materialized and froze the arguments as lossless JSON
        // before any listener ran, which is exactly what `JsonValue` asserts.
        argumentsJson: JSON.stringify(exec.arguments as JsonValue),
        ...ask.reason === undefined ? {} : { escalationReason: ask.reason },
        ...session.header.cwd === undefined ? {} : { cwd: session.header.cwd },
        ...sandboxMode === undefined ? {} : { sandboxMode },
      }),
    }],
    source: REVIEW_SOURCE,
  })]
  using callDeadline = deadline(exec.signal, config.timeoutMs, APPROVAL_REVIEW_TIMEOUT_CODE)
  const options: GenerateOptions = {
    provider: route.provider,
    model: route.model,
    messages,
    system: APPROVAL_REVIEW_SYSTEM_PROMPT,
    maxTokens: config.maxOutputTokens,
    sessionId: session.id,
    purpose: 'approval-review',
    signal: callDeadline.signal,
  }
  try {
    const assembler = new BlockAssembler()
    for await (const chunk of llm.stream(options)) {
      callDeadline.signal.throwIfAborted()
      assembler.push(chunk)
    }
    callDeadline.signal.throwIfAborted()
    if (assembler.finish.kind !== 'stop') {
      return { verdict: 'defer', reason: `the review reply ended as "${assembler.finish.kind}"` }
    }
    return parseVerdict(assembler.blocks()
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join(''))
  } catch (error: unknown) {
    // Only cancellation or a dispatch-time failure throws here — the LLM seam
    // reports provider failures after dispatch as a terminal `finish` chunk. A
    // cancellation's thrown value is a `TimeoutReason` or the caller's abort
    // reason, and its stringification names both kind and cause.
    return { verdict: 'defer', reason: `the review request failed: ${String(error)}` }
  }
}

/**
 * Review one pending escalation. Every path that cannot produce an audited
 * verdict — no agent to audit to, no LLM service composed, no route to dispatch
 * through — returns the caller's own `ask` and spends nothing.
 */
async function review(
  ctx: Context,
  config: ResolvedConfig,
  exec: ToolExecution,
  ask: Extract<PreToolDecision, { kind: 'ask' }>,
): Promise<PreToolDecision> {
  const session = exec.agent?.session
  if (session === undefined) return ask
  // Optional consumption: the LLM seam is not injected, so a composition
  // without one (or one that unmounts mid-session) escalates to the human
  // instead of failing the call.
  const llm = ctx.get('llm')
  if (llm === undefined) return ask
  const route = resolveRoute(config, session)
  if (route === undefined) return ask

  const outcome = await requestVerdict(llm, config, session, route, exec, ask)
  session.append('approval/auto-review', {
    toolName: exec.name,
    verdict: outcome.verdict,
    reason: outcome.reason,
    provider: route.provider,
    model: route.model,
  }, { ignorable: true })

  switch (outcome.verdict) {
    case 'allow': return { kind: 'allow' }
    case 'deny': return { kind: 'deny', reason: outcome.reason }
    case 'defer': return ask
    /* v8 ignore start -- AutoReviewVerdict is a closed union; a future member must fail compilation here. */
    default: return assertNever(outcome.verdict, 'AutoReviewVerdict')
    /* v8 ignore stop */
  }
}

/**
 * Install the judge.
 * @param ctx - plugin context; the listener is scoped to it and disposed with it.
 * @param config - validated {@link Config}; the route and limits are re-checked fail-loud here.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveConfig(config)
  if (!resolved.enabled) return
  // Delegate FIRST: the decision this plugin reviews is whatever the listeners
  // registered after it produced, so a rule that asks must run inside this
  // `next()`. Registration order is the composition contract.
  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const downstream = await next()
    return downstream.kind === 'ask' ? review(ctx, resolved, exec, downstream) : downstream
  })
}
