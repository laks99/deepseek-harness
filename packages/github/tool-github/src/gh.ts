/**
 * Execution plumbing shared by the four `gh_pr_*` tools: the package-owned
 * `GH_*` error vocabulary, the fully-resolved {@link GhSpec} every tool hands
 * over, and one helper that runs the `gh` CLI through `ctx.subprocess` and
 * returns its head-bounded stdout.
 *
 * `gh` is resolved on the PATH once per call rather than probed at load, so a
 * composition boots without it and a PATH change between calls is picked up.
 * The subprocess seam scrubs credential-shaped names from the child
 * environment and inherits `PATH`/`HOME`, so `gh` reads the credentials its own
 * `gh auth login` stored and this package forwards no secret of its own.
 *
 * @module @deepseek-ai/dsh-tool-github/gh
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { TextRetainer } from '@deepseek-ai/dsh-output-retention'
import type { RetainedText } from '@deepseek-ai/dsh-output-retention'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'

/**
 * `gh`'s documented authentication exit code (`gh help exit-codes`: 0 success,
 * 1 failure, 2 cancelled, 4 authentication required). Reading the code the
 * command already returned is why no call runs a separate `gh auth status`
 * pre-flight: one process per tool call, and the classification does not depend
 * on localized or reworded stderr prose.
 */
export const GH_AUTH_EXIT_CODE = 4

/**
 * Environment entries layered onto the subprocess seam's scrubbed parent
 * environment. They neutralize the interactive affordances `gh` enables when it
 * cannot tell it is running unattended: paging would never terminate, ANSI
 * colors would corrupt a parsed diff, a prompt would block forever, and the
 * update notifier would contaminate stderr excerpts.
 */
export const GH_ENV_OVERRIDES: Readonly<Record<string, string>> = {
  NO_COLOR: '1',
  CLICOLOR: '0',
  PAGER: 'cat',
  GH_PAGER: 'cat',
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
}

/**
 * Stable, machine-routable codes for GitHub tool failures.
 * `GH_NOT_INSTALLED` — the `gh` executable is absent from PATH;
 * `GH_NOT_AUTHENTICATED` — `gh` exited with its documented authentication code;
 * `GH_FAILED` — `gh` could not start, was killed, or exited non-zero;
 * `GH_UNEXPECTED_OUTPUT` — `gh` succeeded but its stdout could not be read as
 * the documented JSON or URL; `GH_ABORTED` — the cooperative tool timeout or
 * caller cancellation cut the call short.
 */
export type GithubErrorCode =
  | 'GH_NOT_INSTALLED'
  | 'GH_NOT_AUTHENTICATED'
  | 'GH_FAILED'
  | 'GH_UNEXPECTED_OUTPUT'
  | 'GH_ABORTED'

/**
 * Typed GitHub tool failure. Extends {@link HarnessError} so it carries a
 * stable {@link GithubErrorCode} and chains `cause`; the tool registry exposes
 * `{ name, code }` on `isError` results so permission, retry, and UI layers can
 * branch without parsing messages.
 */
export class GithubError extends HarnessError {
  override readonly code: GithubErrorCode

  constructor(message: string, code: GithubErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}

/** The remediation a model and a user both need when `gh` is absent. */
export const GH_NOT_INSTALLED_MESSAGE =
  'the gh CLI is not installed or not on PATH. Install it with "brew install gh" '
  + 'or from https://cli.github.com, then run "gh auth login".'

/** The remediation for a `gh` that is installed but has no usable credentials. */
export const GH_NOT_AUTHENTICATED_MESSAGE =
  'gh is not authenticated for this host. Run "gh auth login" in a terminal and retry.'

/**
 * One fully-resolved `gh` invocation. Every tool maps its optional model
 * arguments and the plugin config into this shape in an explicit `resolve` step,
 * so nothing downstream applies a defaulting rule of its own.
 */
export interface GhSpec {
  /** Arguments after the resolved `gh` executable; never shell-interpreted. */
  readonly args: readonly string[]
  /** Byte cap on the retained HEAD of this invocation's stdout. */
  readonly stdoutMaxBytes: number
  /**
   * Text written to the child's stdin, which is then closed. Model-authored
   * prose travels this way (`--body-file -`) rather than as an argument, so its
   * size is bounded by this package's own cap instead of the platform's
   * argument-length limit.
   */
  readonly stdin?: string
}

/** Process-lifetime bounds every `gh` invocation shares, resolved from config. */
export interface GhLimits {
  /** Terminate-escalation grace (ms) handed to the subprocess seam. */
  readonly graceMs: number
  /** Cap on the retained stderr tail quoted in `GH_FAILED` messages. */
  readonly stderrMaxBytes: number
}

/** The underlying failure's own message, in the style `classifyExit` quotes stderr. */
function causeDetail(error: unknown): string {
  const message = error instanceof Error ? error.message.split('\n', 1).join('').trim() : String(error).trim()
  return message.length > 0 ? `: ${message}` : '.'
}

/** The abort message every cancelled `gh` call reports. */
const abortError = (toolName: string): GithubError =>
  new GithubError(
    `${toolName} was aborted before completion (tool timeout or caller cancellation)`,
    'GH_ABORTED',
  )

/**
 * Resolve `gh` on the execution world's PATH for THIS call. A resolution
 * failure after the signal aborted is the abort, not a missing binary.
 */
async function resolveGh(ctx: Context, toolName: string, signal: AbortSignal): Promise<string> {
  try {
    return await ctx.subprocess.resolveExecutable('gh', undefined, signal)
  } catch (error: unknown) {
    // The lookup can abort while it is awaited, so a resolution failure after
    // cancellation is the abort rather than a missing binary.
    if (signal.aborted) throw abortError(toolName)
    throw new GithubError(GH_NOT_INSTALLED_MESSAGE, 'GH_NOT_INSTALLED', { cause: error })
  }
}

/**
 * Drain a piped stdout stream into a head retainer. Never rejects: a stream
 * failure is returned so the caller classifies it beside the exit facts, and a
 * caller that gives up on `handle.done` first leaves no unhandled rejection.
 */
async function drainHead(stream: NodeJS.ReadableStream, retainer: TextRetainer): Promise<Error | undefined> {
  try {
    for await (const chunk of stream) {
      retainer.push(chunk)
    }
    return undefined
  } catch (error: unknown) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

/**
 * The first line of the retained stderr as a diagnostic excerpt. A retained
 * tail whose head was dropped can begin mid-line, so a lossy read is labelled
 * rather than quoted as if it were the start of gh's message.
 */
function stderrExcerpt(handle: SubprocessHandle): string {
  const read = handle.collected.stderr?.readFrom(0)
  if (read === undefined) return ''
  const excerpt = read.text.split('\n', 1).join('').trim()
  if (excerpt.length === 0) return ''
  return read.lossy ? `stderr tail: ${excerpt}` : excerpt
}

/** Classify a settled `gh` run that did not exit 0. */
function classifyExit(toolName: string, outcome: SubprocessOutcome, stderr: string): GithubError {
  // The seam reports a terminating signal exactly when the exit code is null,
  // so the signal test also covers the null-code case.
  if (outcome.signal !== null) {
    return new GithubError(`${toolName}: gh was killed by signal ${outcome.signal}.`, 'GH_FAILED')
  }
  if (outcome.exitCode === GH_AUTH_EXIT_CODE) {
    return new GithubError(GH_NOT_AUTHENTICATED_MESSAGE, 'GH_NOT_AUTHENTICATED')
  }
  // `gh` punctuates its own diagnostics, so a quoted excerpt ends the message
  // as gh wrote it rather than acquiring a second terminator.
  return stderr.length > 0
    ? new GithubError(`${toolName} failed (gh exit ${outcome.exitCode}): ${stderr}`, 'GH_FAILED')
    : new GithubError(`${toolName} failed (gh exit ${outcome.exitCode}).`, 'GH_FAILED')
}

/**
 * Run one `gh` invocation to completion and return its head-bounded stdout.
 *
 * The working directory is the calling agent's session cwd when available, else
 * `process.cwd()`, so `gh` resolves the repository the agent is working in.
 * `exec.signal` is forwarded, so the cooperative tool timeout
 * (`@deepseek-ai/dsh-tool-call-timeout-policy`) and caller cancellation
 * terminate the process tree. stdout is piped rather than collected because the
 * seam's bounded collection retains a stream's TAIL, while a truncated diff or
 * JSON document is only useful from its HEAD.
 *
 * @param ctx - the plugin context; execution uses its `subprocess` service.
 * @param exec - the tool execution supplying the session cwd and the abort signal.
 * @param toolName - the model-facing tool name quoted in every failure message.
 * @param spec - the resolved argument vector and this invocation's stdout cap.
 * @param limits - the grace period and stderr excerpt cap resolved from config.
 * @returns the retained stdout head, flagged when the cap dropped bytes.
 */
export async function runGh(
  ctx: Context,
  exec: ToolExecution,
  toolName: string,
  spec: GhSpec,
  limits: GhLimits,
): Promise<RetainedText> {
  if (exec.signal.aborted) throw abortError(toolName)
  const executable = await resolveGh(ctx, toolName, exec.signal)
  const cwd = exec.agent?.session.header.cwd ?? process.cwd()
  let handle: SubprocessHandle
  try {
    handle = ctx.subprocess.spawn({
      argv: [executable, ...spec.args],
      cwd,
      stdio: {
        stdin: spec.stdin === undefined ? 'ignore' : { data: spec.stdin },
        stdout: 'pipe',
        stderr: { maxBytes: limits.stderrMaxBytes },
      },
      graceMs: limits.graceMs,
      signal: exec.signal,
      env: { ...GH_ENV_OVERRIDES },
    } satisfies SubprocessSpawnSpec)
  } catch (error: unknown) {
    // The signal can abort between the pre-check and this call, so a
    // synchronous spawn failure after cancellation is the abort. The static
    // narrowing that proves this re-check "always false" cannot see
    // AbortSignal state changes.
    // oxlint-disable-next-line typescript/no-unnecessary-condition
    if (exec.signal.aborted) throw abortError(toolName)
    throw new GithubError(`${toolName} could not start the gh command${causeDetail(error)}`, 'GH_FAILED', { cause: error })
  }
  const stream = handle.stdout
  if (stream === undefined) {
    handle.terminate()
    throw new GithubError(`${toolName} could not read the gh output stream.`, 'GH_FAILED')
  }
  const retainer = new TextRetainer({ kind: 'head', maxBytes: spec.stdoutMaxBytes })
  const draining = drainHead(stream, retainer)
  let outcome: SubprocessOutcome
  try {
    outcome = await handle.done
  } catch (error: unknown) {
    throw new GithubError(`${toolName} could not start the gh command${causeDetail(error)}`, 'GH_FAILED', { cause: error })
  }
  const streamError = await draining
  // Cancellation observed while the run was awaited outranks the exit facts:
  // the seam terminated the tree, so the non-zero exit is the abort's effect.
  // oxlint-disable-next-line typescript/no-unnecessary-condition
  if (exec.signal.aborted) throw abortError(toolName)
  if (outcome.exitCode !== 0) throw classifyExit(toolName, outcome, stderrExcerpt(handle))
  if (streamError !== undefined) {
    throw new GithubError(`${toolName} could not read the gh output stream${causeDetail(streamError)}`, 'GH_FAILED', { cause: streamError })
  }
  return retainer.finish()
}
