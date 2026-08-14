/**
 * Model-facing GitHub pull-request tools backed by the `gh` CLI: `gh_pr_view`,
 * `gh_pr_diff`, `gh_pr_create`, and `gh_pr_comment`. The package owns the tool
 * schemas, the argv resolution, the wire-boundary validation of `gh` output,
 * the prompt guidance, and the approval gate on the two outward-facing tools.
 * Process execution belongs to `ctx.subprocess`; this package never spawns
 * directly and never handles a GitHub credential.
 *
 * @module @deepseek-ai/dsh-tool-github
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { applyGithubTools } from './tools.ts'

export { GH_AUTH_EXIT_CODE, GH_ENV_OVERRIDES, GH_NOT_AUTHENTICATED_MESSAGE, GH_NOT_INSTALLED_MESSAGE, GithubError, runGh } from './gh.ts'
export type { GhLimits, GhSpec, GithubErrorCode } from './gh.ts'
export { PR_BODY_ELISION, PR_BODY_MAX_BYTES, PR_VIEW_FIELDS, formatDiff, parsePullRequest, parseUrlOutput } from './parse.ts'
export type { PullRequestView } from './parse.ts'
export {
  PR_METADATA_MAX_BYTES,
  PR_TITLE_MAX_BYTES,
  applyGithubTools,
  resolvePrComment,
  resolvePrCreate,
  resolvePrDiff,
  resolvePrView,
} from './tools.ts'
export type { GithubToolOptions, PrCommentArgs, PrCreateArgs, PrTargetArgs } from './tools.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-github'

/** Services required before the tools can register. */
export const inject = ['tools', 'subprocess', 'systemPrompt']

/** Default cap on one `gh_pr_diff` result (the `maxDiffBytes` config). */
export const MAX_DIFF_BYTES = 262_144

/** Default cooperative tool-call timeout budget (ms) for every `gh` invocation. */
export const GITHUB_TIMEOUT_MS = 60_000

/** Default terminate-escalation grace period (ms) for a `gh` process. */
export const GITHUB_GRACE_MS = 3_000

/** Default cap in bytes on the retained stderr tail quoted in failure messages. */
export const GITHUB_STDERR_MAX_BYTES = 65_536

/** Default cap in bytes on a model-authored pull-request or comment body. */
export const MAX_BODY_BYTES = 65_536

/**
 * The two tools that publish to GitHub and why each asks before it runs, in the
 * user's terms. This map is the single authority on which calls are gated —
 * a separate name list beside it would be free to drift.
 */
const OUTWARD_ASK_REASONS: Readonly<Record<string, string>> = {
  gh_pr_create: 'gh_pr_create publishes a new pull request to GitHub; it runs only with explicit user approval.',
  gh_pr_comment: 'gh_pr_comment posts a public comment to GitHub; it runs only with explicit user approval.',
}

/** Guidance the model needs across calls, not inside one tool's schema. */
const GITHUB_PROMPT_TEXT =
  'Use the gh_pr_* tools for pull-request work — viewing, diffing, opening, and commenting — and bash git for '
  + 'everything local, such as branches, commits, and the diff of uncommitted work. '
  + 'When you write a pull-request body, read the branch\'s commits and diff first and summarize them yourself, '
  + 'and follow the repository\'s pull-request template or Test Plan conventions when it has them. '
  + 'Never open a pull request or post a comment unless the user asked for it in this conversation.'

/** Prompt order: after the core file, shell, and delegation tool sections. */
const GITHUB_SECTION_ORDER = 118

/** Plugin config: the diff cap, process budgets, and the outward-action gate. */
export interface Config {
  /**
   * Cap in bytes on one `gh_pr_diff` result. The head is kept and a notice
   * naming this field is appended when the diff is cut.
   */
  maxDiffBytes?: number
  /**
   * Cooperative tool-call timeout budget (ms) on all four tools, enforced by
   * `@deepseek-ai/dsh-tool-call-timeout-policy` through `exec.signal`.
   */
  timeoutMs?: number
  /** Terminate-escalation grace (ms) handed to the subprocess seam, bounded by `MAX_TIMER_DELAY_MS`. */
  graceMs?: number
  /** Cap in bytes on the retained stderr tail quoted in `GH_FAILED` messages. */
  stderrMaxBytes?: number
  /**
   * Cap in bytes on a model-authored pull-request or comment body. The body
   * reaches `gh` on stdin, so this bounds what one call publishes rather than
   * the argument vector.
   */
  maxBodyBytes?: number
}

export const Config: z<Config> = z.object({
  maxDiffBytes: z.number().default(MAX_DIFF_BYTES),
  timeoutMs: z.number().default(GITHUB_TIMEOUT_MS),
  graceMs: z.number().default(GITHUB_GRACE_MS),
  stderrMaxBytes: z.number().default(GITHUB_STDERR_MAX_BYTES),
  maxBodyBytes: z.number().default(MAX_BODY_BYTES),
})

/** The shape after schemastery applied every default. */
type ResolvedConfig = Required<Config>

/** Every cap and budget counts bytes or milliseconds; a non-positive value would misbehave silently. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`tool-github: ${name} must be a positive integer`)
  }
}

/**
 * Register the GitHub pull-request tool suite, its prompt section, and the
 * approval gate on the outward-facing pair.
 *
 * @param ctx - plugin context; every registration is an effect scoped to it.
 * @param config - resolved plugin configuration from schemastery.
 */
// oxlint-disable-next-line typescript/require-await -- async keeps a load-time config rejection a rejection, not a synchronous throw
export async function apply(ctx: Context, config: Config): Promise<void> {
  const resolved = config as ResolvedConfig
  assertPositiveInteger('maxDiffBytes', resolved.maxDiffBytes)
  assertPositiveInteger('timeoutMs', resolved.timeoutMs)
  assertPositiveInteger('graceMs', resolved.graceMs)
  if (resolved.graceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`tool-github: graceMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  assertPositiveInteger('stderrMaxBytes', resolved.stderrMaxBytes)
  assertPositiveInteger('maxBodyBytes', resolved.maxBodyBytes)

  ctx.systemPrompt.section({ name: 'tool:github', order: GITHUB_SECTION_ORDER, text: GITHUB_PROMPT_TEXT })

  // The gate ships with the tools that need it, so no composition can mount the
  // outward-facing pair without it, and there is no config that turns it off.
  // Every call delegates through `next()` first so sibling policies still run
  // and a deny from any of them wins: this listener only raises an ask over a
  // decision that was otherwise going to allow.
  ctx.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
    const reason = OUTWARD_ASK_REASONS[exec.name]
    const decision = await next()
    if (reason === undefined || decision.kind !== 'allow') return decision
    return { kind: 'ask', reason }
  })

  applyGithubTools(ctx, {
    maxDiffBytes: resolved.maxDiffBytes,
    timeoutMs: resolved.timeoutMs,
    graceMs: resolved.graceMs,
    stderrMaxBytes: resolved.stderrMaxBytes,
    maxBodyBytes: resolved.maxBodyBytes,
  })
}
