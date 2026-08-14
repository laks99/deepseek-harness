/**
 * Consumer-surface tests for the four `gh_pr_*` tools over a FAKE subprocess
 * service, exercised through `ctx.tools.execute()` so nothing bypasses the tool
 * registry. The fake makes every seam outcome scriptable — a missing `gh`
 * binary, the documented auth exit code, generic failures, signal kills, abort,
 * and oversized stdout — so these tests pin the resolved argv tables, the
 * wire-boundary JSON validation, the diff cap, and the `GH_*` error vocabulary.
 */

import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { ApprovalService } from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { SubprocessCollectedOutputs, SubprocessHandle, SubprocessOutcome, SubprocessOutputRead, SubprocessOutputReader, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import * as ToolGithub from '@deepseek-ai/dsh-tool-github'
import {
  PR_BODY_MAX_BYTES,
  PR_METADATA_MAX_BYTES,
  PR_TITLE_MAX_BYTES,
  PR_VIEW_FIELDS,
  formatDiff,
  parsePullRequest,
  parseUrlOutput,
  resolvePrComment,
  resolvePrCreate,
  resolvePrDiff,
  resolvePrView,
  runGh,
} from '@deepseek-ai/dsh-tool-github'

/** One scripted `gh` run: exit facts plus the bytes each stream produces. */
interface ScriptedRun {
  outcome?: Partial<SubprocessOutcome>
  /** stdout chunks handed to the piped reader, in order. */
  stdout?: readonly string[]
  stderr?: string
  /** Scripts a stderr read whose head slid out of the retained window. */
  stderrLossy?: boolean
  /** Scripts a spawn-level failure: `handle.done` rejects with this value. */
  reject?: unknown
  /** Scripts the defensive branch where the seam hands back no stdout stream. */
  dropStdout?: boolean
  /** Scripts the defensive branch where the seam hands back no stderr reader. */
  dropStderr?: boolean
  /** Scripts a stdout stream that fails after emitting `stdout`. */
  stdoutError?: unknown
}

/** A stdout stream that emits its chunks and then fails. */
function failingStream(chunks: readonly string[], error: unknown): Readable {
  return Readable.from((async function* stream() {
    for (const chunk of chunks) yield Buffer.from(chunk)
    throw error
  })())
}

/** A fixed-response collect-mode reader for the stderr diagnostic tail. */
class FakeReader implements SubprocessOutputReader {
  constructor(private readonly text: string, private readonly lossy = false) {}

  readFrom(_fromByte: number): SubprocessOutputRead {
    return { text: this.text, nextOffset: 0, lossy: this.lossy }
  }
}

/** A scriptable subprocess handle whose stdout is a real piped `Readable`. */
class FakeHandle implements SubprocessHandle {
  readonly pid = 4242
  readonly stdin = undefined
  readonly stdout: Readable | undefined
  readonly stderr = undefined
  readonly collected: SubprocessCollectedOutputs
  readonly done: Promise<SubprocessOutcome>
  terminated = false

  constructor(spec: SubprocessSpawnSpec, run: ScriptedRun) {
    spec.signal?.addEventListener('abort', () => { this.terminated = true }, { once: true })
    this.stdout = run.dropStdout === true
      ? undefined
      : run.stdoutError === undefined
        ? Readable.from(run.stdout ?? [])
        : failingStream(run.stdout ?? [], run.stdoutError)
    this.collected = run.dropStderr === true
      ? {}
      : { stderr: new FakeReader(run.stderr ?? '', run.stderrLossy ?? false) }
    this.done = run.reject === undefined
      ? Promise.resolve({ exitCode: 0, signal: null, ...run.outcome })
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the seam's callers must survive a non-Error rejection
      : Promise.reject(run.reject)
    // A rejected `done` that no test awaits would surface as an unhandled
    // rejection before the tool observes it.
    this.done.catch(() => {})
  }

  terminate(): void { this.terminated = true }

  waitForExit(): Promise<boolean> { return Promise.resolve(true) }
}

/** A scriptable fake subprocess service recording every resolution and spawn. */
class FakeSubprocess extends SubprocessRuntime {
  spawns: SubprocessSpawnSpec[] = []
  resolved: string[] = []
  /** Arms `resolveExecutable` to reject, standing in for a `gh` that is not on PATH. */
  missingExecutable?: Error
  /** Arms the per-spawn script. */
  handler: (spec: SubprocessSpawnSpec) => ScriptedRun = () => ({})
  /** Arms a synchronous `spawn()` throw, as Node does for an invalid argv. */
  spawnThrows?: () => never

  override resolveExecutable(command: string): Promise<string> {
    this.resolved.push(command)
    if (this.missingExecutable !== undefined) return Promise.reject(this.missingExecutable)
    return Promise.resolve(`/usr/local/bin/${command}`)
  }

  override spawnTerminal(): Promise<never> { throw new Error('the gh tools spawn pipes, never terminals') }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.spawns.push(spec)
    if (this.spawnThrows !== undefined) this.spawnThrows()
    return new FakeHandle(spec, this.handler(spec))
  }
}

/**
 * An approval channel that answers every request the same way, standing in for
 * the interactive answerer a desktop or web surface composes. Overriding
 * `request` keeps the audit-log machinery out of these unit tests; the seam's
 * own suite owns that path.
 */
class FakeApproval extends ApprovalService {
  outcome: ApprovalOutcome = 'allowed-once'
  requests: string[] = []

  override request(input: { toolName: string }): Promise<ApprovalOutcome> {
    this.requests.push(input.toolName)
    return Promise.resolve(this.outcome)
  }
}

async function setup(config: ToolGithub.Config = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(FakeSubprocess)
  const subprocess = ctx.subprocess as FakeSubprocess
  const fiber = await ctx.plugin(ToolGithub, config)
  return { ctx, subprocess, fiber }
}

/** Compose an approval channel that answers the outward tools' ask. */
async function withApproval(ctx: Context): Promise<FakeApproval> {
  await ctx.plugin(FakeApproval)
  return ctx.get('approval') as FakeApproval
}

/** A stand-in agent whose session header carries the given cwd. */
const agent = (cwd?: string) => ({ session: { header: { id: 'session-1', ...cwd !== undefined ? { cwd } : {} } } })

/**
 * A stand-in agent whose session also satisfies the real `ApprovalService`'s
 * request precondition: an open turn to enclose the `approval/asked` +
 * `approval/decided` audit pair, and an `append` it can call. `FakeApproval`
 * (above) never reaches this path — it overrides `request` outright — so only
 * a test that mounts the real service needs it.
 */
const approvalAgent = () => ({ session: { events: [{ type: 'turn/start' }], append: () => ({}) } })

let callCounter = 0
function call(
  ctx: Context,
  name: string,
  args: unknown,
  options: { cwd?: string; signal?: AbortSignal; withAgent?: boolean; agent?: NonNullable<ToolExecution['agent']> } = {},
) {
  callCounter += 1
  const base = {
    callId: CallId(`call-${callCounter}`),
    name,
    arguments: args,
    signal: options.signal ?? new AbortController().signal,
  }
  return ctx.tools.execute(options.withAgent === false
    ? base
    : { ...base, agent: options.agent ?? (agent(options.cwd) as unknown as NonNullable<ToolExecution['agent']>) })
}

/** The model-facing text of a settled tool result. */
function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content.map(block => block.type === 'text' ? block.text ?? '' : '').join('')
}

const VIEW_JSON = JSON.stringify({
  number: 42,
  title: 'Add gh tools',
  state: 'OPEN',
  url: 'https://github.com/acme/widget/pull/42',
  author: { id: 'MDQ6', is_bot: false, login: 'octocat', name: 'Mona' },
  baseRefName: 'main',
  headRefName: 'feat/gh',
  body: 'Adds the PR tools.',
})

describe('resolve(request): Spec', () => {
  it('resolves gh_pr_view with neither pr nor repo to the current-branch query', () => {
    expect(resolvePrView({}, 1024)).toEqual({
      args: ['pr', 'view', '--json', PR_VIEW_FIELDS.join(','), '--'],
      stdoutMaxBytes: 1024,
    })
  })

  it('resolves a numeric pr and a repo with the target after the option terminator', () => {
    expect(resolvePrView({ pr: 42, repo: 'acme/widget' }, 1024).args).toEqual([
      'pr', 'view', '--repo', 'acme/widget', '--json', PR_VIEW_FIELDS.join(','), '--', '42',
    ])
  })

  it('passes a string pr target (branch or URL) through unchanged', () => {
    expect(resolvePrView({ pr: 'feat/gh' }, 1024).args).toEqual([
      'pr', 'view', '--json', PR_VIEW_FIELDS.join(','), '--', 'feat/gh',
    ])
  })

  it('resolves gh_pr_diff with the configured diff cap and deterministic color', () => {
    expect(resolvePrDiff({ pr: 7, repo: 'acme/widget' }, 2048)).toEqual({
      args: ['pr', 'diff', '--repo', 'acme/widget', '--color', 'never', '--', '7'],
      stdoutMaxBytes: 2048,
    })
    expect(resolvePrDiff({}, 2048).args).toEqual(['pr', 'diff', '--color', 'never', '--'])
  })

  it('resolves gh_pr_create with the body on stdin and no positional', () => {
    expect(resolvePrCreate({ title: 'T', body: 'B' }, 1024)).toEqual({
      args: ['pr', 'create', '--title', 'T', '--body-file', '-'],
      stdoutMaxBytes: PR_METADATA_MAX_BYTES,
      stdin: 'B',
    })
    expect(resolvePrCreate({ title: 'T', body: 'B', base: 'main', draft: true }, 1024).args).toEqual([
      'pr', 'create', '--title', 'T', '--body-file', '-', '--base', 'main', '--draft',
    ])
    expect(resolvePrCreate({ title: 'T', body: 'B', draft: false }, 1024).args).toEqual([
      'pr', 'create', '--title', 'T', '--body-file', '-',
    ])
  })

  it('resolves gh_pr_comment against the required pr target with the body on stdin', () => {
    expect(resolvePrComment({ pr: 42, body: 'looks good' }, 1024)).toEqual({
      args: ['pr', 'comment', '--body-file', '-', '--', '42'],
      stdoutMaxBytes: PR_METADATA_MAX_BYTES,
      stdin: 'looks good',
    })
  })

  it('rejects blank text arguments the JSON schema cannot constrain', () => {
    expect(() => resolvePrView({ pr: '  ' }, 1024)).toThrow(/invalid pr: expected a non-empty string/)
    expect(() => resolvePrView({ repo: '' }, 1024)).toThrow(/invalid repo: expected a non-empty string/)
    expect(() => resolvePrCreate({ title: ' ', body: 'B' }, 1024)).toThrow(/invalid title: expected a non-empty string/)
    expect(() => resolvePrCreate({ title: 'T', body: '' }, 1024)).toThrow(/invalid body: expected a non-empty string/)
    expect(() => resolvePrCreate({ title: 'T', body: 'B', base: ' ' }, 1024)).toThrow(/invalid base: expected a non-empty string/)
    expect(() => resolvePrComment({ pr: 1, body: ' ' }, 1024)).toThrow(/invalid body: expected a non-empty string/)
  })

  // A dash-leading value reaching gh's command line would become an option:
  // `--web` opens a browser from a read-only tool, and `--edit-last` rewrites
  // the user's previous comment instead of adding one.
  it('refuses a flag-shaped pull-request target', () => {
    const refusal = /invalid pr: a value starting with "-" would be read as a gh option/
    expect(() => resolvePrView({ pr: '--web' }, 1024)).toThrow(refusal)
    expect(() => resolvePrDiff({ pr: '--web' }, 1024)).toThrow(refusal)
    expect(() => resolvePrComment({ pr: '--edit-last', body: 'B' }, 1024)).toThrow(refusal)
    expect(() => resolvePrComment({ pr: '-R', body: 'B' }, 1024)).toThrow(refusal)
  })

  it('refuses a flag-shaped repository or base branch', () => {
    expect(() => resolvePrView({ repo: '--repo=evil/evil' }, 1024))
      .toThrow(/invalid repo: a value starting with "-" would be read as a gh option/)
    expect(() => resolvePrDiff({ repo: '--repo=evil/evil' }, 1024))
      .toThrow(/invalid repo: a value starting with "-" would be read as a gh option/)
    expect(() => resolvePrCreate({ title: 'T', body: 'B', base: '--web' }, 1024))
      .toThrow(/invalid base: a value starting with "-" would be read as a gh option/)
  })

  // Real gh enforces this too: `gh pr view --repo OWNER/REPO` with no target
  // exits 1 with "argument required when using the --repo flag" because it has
  // no current-branch fallback outside the session's own repository.
  it('refuses repo without an explicit pr target', () => {
    const refusal = /invalid repo: gh requires a "pr" target when "repo" is set/
    expect(() => resolvePrView({ repo: 'acme/widget' }, 1024)).toThrow(refusal)
    expect(() => resolvePrDiff({ repo: 'acme/widget' }, 1024)).toThrow(refusal)
    // Setting both is fine — this is what the refusal exists to require.
    expect(() => resolvePrView({ repo: 'acme/widget', pr: 42 }, 1024)).not.toThrow()
    expect(() => resolvePrDiff({ repo: 'acme/widget', pr: 42 }, 1024)).not.toThrow()
  })

  it('keeps every emitted flag ahead of the option terminator', () => {
    for (const args of [
      resolvePrView({ pr: 'x', repo: 'a/b' }, 1024).args,
      resolvePrDiff({ pr: 'x', repo: 'a/b' }, 1024).args,
      resolvePrComment({ pr: 'x', body: 'B' }, 1024).args,
    ]) {
      const terminator = args.indexOf('--')
      expect(terminator).toBeGreaterThan(-1)
      // Anything after the terminator is a positional; gh stops reading options there.
      expect(args.slice(terminator + 1).some(argument => argument.startsWith('-'))).toBe(false)
      expect(args.slice(0, terminator)).not.toContain('--')
    }
  })

  it('refuses an oversized title or body with a named cap', () => {
    expect(() => resolvePrCreate({ title: 'x'.repeat(PR_TITLE_MAX_BYTES + 1), body: 'B' }, 1024))
      .toThrow(/invalid title: 1025 bytes exceeds the title cap of 1024 bytes/)
    expect(() => resolvePrCreate({ title: 'T', body: 'x'.repeat(11) }, 10))
      .toThrow(/invalid body: 11 bytes exceeds the maxBodyBytes cap of 10 bytes/)
    expect(() => resolvePrComment({ pr: 1, body: '€€€€' }, 10))
      .toThrow(/invalid body: 12 bytes exceeds the maxBodyBytes cap of 10 bytes/)
    // The cap is measured in bytes, so an exactly-sized multibyte body passes.
    expect(resolvePrComment({ pr: 1, body: '€€€' }, 9).stdin).toBe('€€€')
  })
})

describe('wire-boundary parsing', () => {
  const retained = (text: string) => ({ text, truncated: false, omittedBytes: { kind: 'none' as const } })

  it('accepts the documented gh fields and tolerates unknown ones', () => {
    const parsed = parsePullRequest('gh_pr_view', retained(JSON.stringify({ ...JSON.parse(VIEW_JSON), extra: 1 })))
    expect(parsed).toEqual({
      number: 42,
      title: 'Add gh tools',
      state: 'OPEN',
      url: 'https://github.com/acme/widget/pull/42',
      author: 'octocat',
      baseRefName: 'main',
      headRefName: 'feat/gh',
      body: 'Adds the PR tools.',
      bodyTruncated: false,
    })
  })

  it('names the missing field when gh omits a required one', () => {
    const { baseRefName: _omitted, ...rest } = JSON.parse(VIEW_JSON) as Record<string, unknown>
    expect(() => parsePullRequest('gh_pr_view', retained(JSON.stringify(rest))))
      .toThrow(/gh_pr_view: gh returned JSON without a valid "baseRefName"/)
  })

  it('names the nested author login when gh returns an author without one', () => {
    expect(() => parsePullRequest('gh_pr_view', retained(JSON.stringify({ ...JSON.parse(VIEW_JSON), author: {} }))))
      .toThrow(/gh_pr_view: gh returned JSON without a valid "author.login"/)
  })

  it('names the number field when gh returns a non-integer number', () => {
    expect(() => parsePullRequest('gh_pr_view', retained(JSON.stringify({ ...JSON.parse(VIEW_JSON), number: '42' }))))
      .toThrow(/gh_pr_view: gh returned JSON without a valid "number"/)
    expect(() => parsePullRequest('gh_pr_view', retained(JSON.stringify({ ...JSON.parse(VIEW_JSON), number: 1.5 }))))
      .toThrow(/gh_pr_view: gh returned JSON without a valid "number"/)
  })

  it('names the author field when gh returns no author object', () => {
    expect(() => parsePullRequest('gh_pr_view', retained(JSON.stringify({ ...JSON.parse(VIEW_JSON), author: 'octocat' }))))
      .toThrow(/gh_pr_view: gh returned JSON without a valid "author"\./)
  })

  it('rejects output that is not a JSON object', () => {
    expect(() => parsePullRequest('gh_pr_view', retained('[]')))
      .toThrow(/gh_pr_view: gh returned JSON that is not an object/)
    expect(() => parsePullRequest('gh_pr_view', retained('not json')))
      .toThrow(/gh_pr_view: gh returned output that is not valid JSON/)
  })

  it('rejects truncated JSON instead of parsing a partial object', () => {
    expect(() => parsePullRequest('gh_pr_view', { text: '{', truncated: true, omittedBytes: { kind: 'exact', count: 9 } }))
      .toThrow(/gh_pr_view: gh produced more output than the tool retains/)
  })

  it('truncates an oversized body at the fixed cap and flags it', () => {
    const body = 'x'.repeat(PR_BODY_MAX_BYTES + 100)
    const parsed = parsePullRequest('gh_pr_view', retained(JSON.stringify({ ...JSON.parse(VIEW_JSON), body })))
    expect(parsed.bodyTruncated).toBe(true)
    expect(Buffer.byteLength(parsed.body, 'utf8')).toBe(PR_BODY_MAX_BYTES)
  })

  it('keeps a body of exactly the cap intact', () => {
    const body = 'y'.repeat(PR_BODY_MAX_BYTES)
    const parsed = parsePullRequest('gh_pr_view', retained(JSON.stringify({ ...JSON.parse(VIEW_JSON), body })))
    expect(parsed.bodyTruncated).toBe(false)
    expect(parsed.body).toBe(body)
  })

  it('reads the created URL from the last non-empty stdout line', () => {
    expect(parseUrlOutput('gh_pr_create', retained('noise\nhttps://github.com/acme/widget/pull/9\n\n')))
      .toBe('https://github.com/acme/widget/pull/9')
  })

  it('rejects output that carries no https URL', () => {
    expect(() => parseUrlOutput('gh_pr_create', retained('done\n')))
      .toThrow(/gh_pr_create: gh printed no pull-request URL/)
    expect(() => parseUrlOutput('gh_pr_create', retained('   \n')))
      .toThrow(/gh_pr_create: gh printed no pull-request URL/)
  })
})

describe('diff cap', () => {
  it('returns an uncut diff unchanged', () => {
    expect(formatDiff({ text: 'diff --git a b', truncated: false, omittedBytes: { kind: 'none' } }, 1024))
      .toBe('diff --git a b')
  })

  it('names the cap and the config field on a cut diff', () => {
    const text = formatDiff({ text: 'head', truncated: true, omittedBytes: { kind: 'exact', count: 900 } }, 1024)
    expect(text).toBe(
      'head\n\n(Diff truncated at the maxDiffBytes cap of 1024 bytes; 900 bytes omitted. '
      + 'Read the changed files directly, or raise the maxDiffBytes config to see the rest.)',
    )
  })

  it('still reports incompleteness when the retainer cannot count what it dropped', () => {
    expect(formatDiff({ text: 'head', truncated: true, omittedBytes: { kind: 'unknown' } }, 1024))
      .toContain('1024 bytes; the rest omitted.')
  })
})

describe('gh_pr_view execution', () => {
  it('resolves gh per call, runs in the session cwd, and renders the pull request', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ stdout: [VIEW_JSON] })
    const result = await call(ctx, 'gh_pr_view', { pr: 42 }, { cwd: '/work/widget' })
    expect(result.isError).toBe(false)
    expect(subprocess.resolved).toEqual(['gh'])
    const spec = subprocess.spawns[0]!
    expect(spec.argv).toEqual(['/usr/local/bin/gh', 'pr', 'view', '--json', PR_VIEW_FIELDS.join(','), '--', '42'])
    expect(spec.cwd).toBe('/work/widget')
    expect(spec.stdio).toMatchObject({ stdin: 'ignore', stdout: 'pipe' })
    expect(spec.env).toMatchObject({ NO_COLOR: '1', GH_PAGER: 'cat', GH_PROMPT_DISABLED: '1' })
    expect(textOf(result)).toBe(
      '#42 Add gh tools [OPEN]\n'
      + 'https://github.com/acme/widget/pull/42\n'
      + 'author: octocat\n'
      + 'feat/gh -> main\n'
      + '\n'
      + 'Adds the PR tools.',
    )
  })

  it('renders a pull request with no description and one whose body was cut', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ stdout: [JSON.stringify({ ...JSON.parse(VIEW_JSON), body: '   ' })] })
    expect(textOf(await call(ctx, 'gh_pr_view', {}))).toContain('\n(No description.)')
    subprocess.handler = () => ({ stdout: [JSON.stringify({ ...JSON.parse(VIEW_JSON), body: 'z'.repeat(PR_BODY_MAX_BYTES + 1) })] })
    expect(textOf(await call(ctx, 'gh_pr_view', {})))
      .toContain('(Body truncated at 8192 bytes; open the pull-request URL for the rest.)')
  })

  it('refuses a run whose signal aborted before the gh lookup', async () => {
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    controller.abort()
    const exec = { name: 'gh_pr_view', signal: controller.signal } as unknown as ToolExecution
    await expect(runGh(ctx, exec, 'gh_pr_view', { args: [], stdoutMaxBytes: 8 }, { graceMs: 1, stderrMaxBytes: 8 }))
      .rejects.toThrow(/gh_pr_view was aborted before completion/)
    expect(subprocess.resolved).toEqual([])
  })

  it('resolves gh again on every call so a PATH change is picked up', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ stdout: [VIEW_JSON] })
    await call(ctx, 'gh_pr_view', {})
    await call(ctx, 'gh_pr_view', {})
    expect(subprocess.resolved).toEqual(['gh', 'gh'])
  })

  it('falls back to the process cwd when the call has no agent', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ stdout: [VIEW_JSON] })
    await call(ctx, 'gh_pr_view', {}, { withAgent: false })
    expect(subprocess.spawns[0]!.cwd).toBe(process.cwd())
  })

  it('reports a missing gh binary with the install remediation', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.missingExecutable = new Error('subprocess-local: command "gh" was not found on PATH')
    const result = await call(ctx, 'gh_pr_view', {})
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(
      'Error: the gh CLI is not installed or not on PATH. Install it with "brew install gh" '
      + 'or from https://cli.github.com, then run "gh auth login".',
    )
    expect(subprocess.spawns).toHaveLength(0)
  })

  it('reports the documented gh authentication exit code with the login remediation', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({
      outcome: { exitCode: 4 },
      stderr: 'To get started with GitHub CLI, please run:  gh auth login\n',
    })
    const result = await call(ctx, 'gh_pr_view', {})
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(
      'Error: gh is not authenticated for this host. Run "gh auth login" in a terminal and retry.',
    )
  })

  it('reports a generic gh failure with its stderr excerpt', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({
      outcome: { exitCode: 1 },
      stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 10000.\n',
    })
    const result = await call(ctx, 'gh_pr_view', {})
    expect(textOf(result)).toBe(
      'Error: gh_pr_view failed (gh exit 1): GraphQL: Could not resolve to a PullRequest with the number of 10000.',
    )
  })

  it('reports a gh failure with no stderr at all', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ outcome: { exitCode: 3 } })
    expect(textOf(await call(ctx, 'gh_pr_view', {}))).toBe('Error: gh_pr_view failed (gh exit 3).')
  })

  it('classifies a signal kill as a failure naming the signal', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ outcome: { exitCode: null, signal: 'SIGKILL' } })
    expect(textOf(await call(ctx, 'gh_pr_view', {}))).toBe('Error: gh_pr_view: gh was killed by signal SIGKILL.')
  })

  it('classifies a spawn-level rejection as a launch failure', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ reject: new Error('EPIPE') })
    // The underlying failure is named: "could not start" alone is undiagnosable.
    expect(textOf(await call(ctx, 'gh_pr_view', {}))).toBe('Error: gh_pr_view could not start the gh command: EPIPE')
  })

  it('classifies a synchronous spawn throw as a launch failure', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.spawnThrows = () => { throw new Error('argv contains a NUL byte') }
    expect(textOf(await call(ctx, 'gh_pr_view', {})))
      .toBe('Error: gh_pr_view could not start the gh command: argv contains a NUL byte')
  })

  it('reports cancellation racing the spawn as an abort', async () => {
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    subprocess.spawnThrows = () => {
      controller.abort()
      throw new Error('spawn raced the abort')
    }
    const result = await call(ctx, 'gh_pr_view', {}, { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(textOf(result)).not.toContain('could not start')
  })

  it('reports cancellation racing the gh lookup as an abort', async () => {
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    subprocess.resolveExecutable = () => {
      controller.abort()
      return Promise.reject(new Error('lookup raced the abort'))
    }
    const result = await call(ctx, 'gh_pr_view', {}, { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(textOf(result)).not.toContain('brew install gh')
  })

  it('classifies a stdout stream failure on an otherwise clean exit', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ stdout: ['{'], stdoutError: new Error('EPIPE') })
    expect(textOf(await call(ctx, 'gh_pr_view', {}))).toBe('Error: gh_pr_view could not read the gh output stream: EPIPE')
  })

  it('names a non-Error spawn rejection by its string form', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ reject: 'spawn refused' })
    expect(textOf(await call(ctx, 'gh_pr_view', {}))).toBe('Error: gh_pr_view could not start the gh command: spawn refused')
  })

  it('omits the detail when the underlying failure carries no message', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ reject: new Error('') })
    expect(textOf(await call(ctx, 'gh_pr_view', {}))).toBe('Error: gh_pr_view could not start the gh command.')
  })

  it('classifies a non-Error stdout stream failure', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ stdout: [], stdoutError: 'stream went away' })
    expect(textOf(await call(ctx, 'gh_pr_view', {})))
      .toBe('Error: gh_pr_view could not read the gh output stream: stream went away')
  })

  it('labels a stderr excerpt whose head the seam dropped', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ outcome: { exitCode: 1 }, stderr: 'solve to a PullRequest', stderrLossy: true })
    // A retained tail can begin mid-line, so it is labelled rather than quoted
    // as though it were the start of gh's own message.
    expect(textOf(await call(ctx, 'gh_pr_view', {})))
      .toBe('Error: gh_pr_view failed (gh exit 1): stderr tail: solve to a PullRequest')
  })

  it('reports a failing exit even when the seam retained no stderr', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ outcome: { exitCode: 1 }, dropStderr: true })
    expect(textOf(await call(ctx, 'gh_pr_view', {}))).toBe('Error: gh_pr_view failed (gh exit 1).')
  })

  it('classifies a missing stdout stream as a launch failure', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ dropStdout: true })
    expect(textOf(await call(ctx, 'gh_pr_view', {}))).toBe('Error: gh_pr_view could not read the gh output stream.')
  })

  it('reports cancellation before the spawn as an abort', async () => {
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    controller.abort()
    const result = await call(ctx, 'gh_pr_view', {}, { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(subprocess.spawns).toHaveLength(0)
  })

  it('reports cancellation observed after the run as an abort', async () => {
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    subprocess.handler = () => {
      controller.abort()
      return { outcome: { exitCode: 0 }, stdout: [VIEW_JSON] }
    }
    const result = await call(ctx, 'gh_pr_view', {}, { signal: controller.signal })
    expect(result.isError).toBe(true)
  })
})

describe('gh_pr_diff execution', () => {
  it('returns the complete diff below the cap', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ stdout: ['diff --git a/x b/x\n', '+added\n'] })
    const result = await call(ctx, 'gh_pr_diff', { pr: 7 })
    expect(textOf(result)).toBe('diff --git a/x b/x\n+added\n')
  })

  it('keeps the HEAD of an oversized diff and appends the cap notice', async () => {
    const { ctx, subprocess } = await setup({ maxDiffBytes: 16 })
    subprocess.handler = () => ({ stdout: ['0123456789abcdef', 'OVERFLOW'] })
    const result = await call(ctx, 'gh_pr_diff', {})
    expect(textOf(result)).toBe(
      '0123456789abcdef\n\n(Diff truncated at the maxDiffBytes cap of 16 bytes; 8 bytes omitted. '
      + 'Read the changed files directly, or raise the maxDiffBytes config to see the rest.)',
    )
    expect(subprocess.spawns[0]!.stdio.stdout).toBe('pipe')
  })

  it('keeps a diff of exactly the cap intact', async () => {
    const { ctx, subprocess } = await setup({ maxDiffBytes: 16 })
    subprocess.handler = () => ({ stdout: ['0123456789abcdef'] })
    expect(textOf(await call(ctx, 'gh_pr_diff', {}))).toBe('0123456789abcdef')
  })

  it('reports an empty diff as a readable notice rather than empty content', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ stdout: [] })
    expect(textOf(await call(ctx, 'gh_pr_diff', {}))).toBe('(The pull request has no changes.)')
  })
})

describe('outward-facing tools', () => {
  it('creates a pull request and returns its URL', async () => {
    const { ctx, subprocess } = await setup()
    const approval = await withApproval(ctx)
    subprocess.handler = () => ({ stdout: ['https://github.com/acme/widget/pull/9\n'] })
    const result = await call(ctx, 'gh_pr_create', { title: 'T', body: 'B', base: 'main' })
    // The publish still goes through the gate; it runs because a channel answered.
    expect(approval.requests).toEqual(['gh_pr_create'])
    expect(result.isError).toBe(false)
    expect(subprocess.spawns[0]!.argv).toEqual([
      '/usr/local/bin/gh', 'pr', 'create', '--title', 'T', '--body-file', '-', '--base', 'main',
    ])
    // The body travels on stdin, so no model prose ever enters the argv.
    expect(subprocess.spawns[0]!.stdio.stdin).toEqual({ data: 'B' })
    expect(textOf(result)).toBe('Opened pull request https://github.com/acme/widget/pull/9')
  })

  it('posts a comment and returns its URL', async () => {
    const { ctx, subprocess } = await setup()
    await withApproval(ctx)
    subprocess.handler = () => ({ stdout: ['https://github.com/acme/widget/pull/9#issuecomment-1\n'] })
    const result = await call(ctx, 'gh_pr_comment', { pr: 9, body: 'ship it' })
    expect(textOf(result)).toBe('Posted comment https://github.com/acme/widget/pull/9#issuecomment-1')
  })

  it('asks for approval before publishing, and denies when no approval channel exists', async () => {
    const { ctx, subprocess } = await setup()
    const result = await call(ctx, 'gh_pr_create', { title: 'T', body: 'B' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(
      'Error: gh_pr_create publishes a new pull request to GitHub; it runs only with explicit user approval.',
    )
    expect(subprocess.spawns).toHaveLength(0)
  })

  // Distinct from the case above: here a real `ApprovalService` IS mounted —
  // matching the shipped `base` + `headless` composition, where the base
  // bundle carries the row unconditionally — but nothing answers
  // `approval/request`. That is a different code path in the seam (the
  // service's own fail-closed default, not ctx.tools's "no approval support
  // mounted" degrade) and it produces a different denial message; both are
  // documented in the README and must not be conflated.
  it('denies with the seam\'s own no-channel reason when a real ApprovalService is mounted but nobody answers', async () => {
    const { ctx, subprocess } = await setup()
    await ctx.plugin(ApprovalService)
    const result = await call(ctx, 'gh_pr_create', { title: 'T', body: 'B' }, {
      agent: approvalAgent() as unknown as NonNullable<ToolExecution['agent']>,
    })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('Error: tool "gh_pr_create" requires approval, but no approval channel is available')
    expect(subprocess.spawns).toHaveLength(0)
  })

  it('asks for approval before commenting', async () => {
    const { ctx, subprocess } = await setup()
    const result = await call(ctx, 'gh_pr_comment', { pr: 9, body: 'hi' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toMatch(/^Error: gh_pr_comment posts a public comment to GitHub;/)
    expect(subprocess.spawns).toHaveLength(0)
  })

  it('lets a sibling deny win over its own ask', async () => {
    const { ctx, subprocess } = await setup()
    const approval = await withApproval(ctx)
    // An appended listener runs INNER in the waterfall, so this package's gate
    // is the outer one: it reaches the deny only by delegating through next(),
    // and must preserve it instead of overwriting it with an ask that the
    // composed channel would happily approve.
    ctx.on('tools/pre-execute', (exec: ToolExecution): Promise<PreToolDecision> =>
      Promise.resolve(exec.name === 'gh_pr_create'
        ? { kind: 'deny', reason: 'deployment policy forbids opening pull requests' }
        : { kind: 'allow' }))
    const result = await call(ctx, 'gh_pr_create', { title: 'T', body: 'B' })
    expect(textOf(result)).toBe('Error: deployment policy forbids opening pull requests')
    expect(approval.requests).toEqual([])
    expect(subprocess.spawns).toHaveLength(0)
  })

  it('denies the publish when the composed channel rejects it', async () => {
    const { ctx, subprocess } = await setup()
    const approval = await withApproval(ctx)
    approval.outcome = 'rejected'
    const result = await call(ctx, 'gh_pr_comment', { pr: 9, body: 'hi' })
    expect(result.isError).toBe(true)
    expect(approval.requests).toEqual(['gh_pr_comment'])
    expect(subprocess.spawns).toHaveLength(0)
  })

  it('leaves the read-shaped tools ungated', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ stdout: [VIEW_JSON] })
    expect((await call(ctx, 'gh_pr_view', {})).isError).toBe(false)
    expect((await call(ctx, 'gh_pr_diff', {})).isError).toBe(false)
  })
})

describe('registration', () => {
  it('registers the four tools with read-shaped concurrency only on the read tools', async () => {
    const { ctx } = await setup()
    const schemas = ctx.tools.schemas()
    expect(schemas.map(schema => schema.name).sort())
      .toEqual(['gh_pr_comment', 'gh_pr_create', 'gh_pr_diff', 'gh_pr_view'])
    const safe = (name: string) => ctx.tools.get(name)?.isConcurrencySafe?.({}) === true
    expect([safe('gh_pr_view'), safe('gh_pr_diff')]).toEqual([true, true])
    expect([safe('gh_pr_create'), safe('gh_pr_comment')]).toEqual([false, false])
  })

  it('contributes the github prompt section', async () => {
    const { ctx } = await setup()
    expect(renderPrompt(await ctx.systemPrompt.assemble())).toContain('Use the gh_pr_* tools for pull-request work')
  })

  it('presents calls and results as generic cards derived only from args', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ stdout: [VIEW_JSON] })
    const view = ctx.tools.get('gh_pr_view')!
    expect(view.presentCall?.({ pr: 42, repo: 'acme/widget' }))
      .toEqual({ card: 'generic', title: 'gh pr view 42 (acme/widget)', kind: 'fetch' })
    expect(view.presentCall?.({})).toEqual({ card: 'generic', title: 'gh pr view (current branch)', kind: 'fetch' })
    expect(ctx.tools.get('gh_pr_create')!.presentCall?.({ title: 'T', body: 'B' }))
      .toEqual({ card: 'generic', title: 'gh pr create "T"', kind: 'other' })
    expect(ctx.tools.get('gh_pr_comment')!.presentCall?.({ pr: 9, body: 'B' }))
      .toEqual({ card: 'generic', title: 'gh pr comment 9', kind: 'other' })
    expect(ctx.tools.get('gh_pr_diff')!.presentCall?.({ pr: 9 }))
      .toEqual({ card: 'generic', title: 'gh pr diff 9', kind: 'fetch' })
  })

  it('rejects an out-of-range cap or budget at load', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(FakeSubprocess)
    await expect(ctx.plugin(ToolGithub, { maxDiffBytes: 0 })).rejects.toThrow(/maxDiffBytes must be a positive integer/)
    await expect(ctx.plugin(ToolGithub, { timeoutMs: 1.5 })).rejects.toThrow(/timeoutMs must be a positive integer/)
    await expect(ctx.plugin(ToolGithub, { graceMs: -1 })).rejects.toThrow(/graceMs must be a positive integer/)
    await expect(ctx.plugin(ToolGithub, { graceMs: MAX_TIMER_DELAY_MS + 1 }))
      .rejects.toThrow(/graceMs must be no greater than/)
    await expect(ctx.plugin(ToolGithub, { stderrMaxBytes: 0 })).rejects.toThrow(/stderrMaxBytes must be a positive integer/)
    await expect(ctx.plugin(ToolGithub, { maxBodyBytes: 0 })).rejects.toThrow(/maxBodyBytes must be a positive integer/)
  })

  it('removes its tools and prompt section when the fiber is disposed', async () => {
    const { ctx, fiber } = await setup()
    await fiber.dispose()
    expect(ctx.tools.schemas().map(schema => schema.name)).toEqual([])
    expect(renderPrompt(await ctx.systemPrompt.assemble())).not.toContain('gh_pr_')
  })

  it('stops gating outward calls once the fiber is disposed', async () => {
    const { ctx, fiber } = await setup()
    await fiber.dispose()
    const result = await call(ctx, 'gh_pr_create', { title: 'T', body: 'B' })
    expect(textOf(result)).toMatch(/unknown tool/i)
  })
})
