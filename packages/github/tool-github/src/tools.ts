/**
 * The four model-facing pull-request tools and their explicit
 * `resolve(request): Spec` steps. Each `resolve*` function is pure: it maps the
 * model's optional arguments plus the plugin config into one complete
 * {@link GhSpec}, so no defaulting rule hides inside an `execute` body.
 *
 * `gh_pr_view` and `gh_pr_diff` are read-shaped and opt into concurrent
 * scheduling. `gh_pr_create` and `gh_pr_comment` publish to GitHub: they stay
 * exclusive, say so in their descriptions, and are gated by this package's
 * `tools/pre-execute` listener.
 *
 * Only the read tools accept a `repo` argument. The outward-facing pair acts on
 * the repository the session is working in, so a mis-targeted publish cannot
 * reach an unrelated repository.
 *
 * @module @deepseek-ai/dsh-tool-github/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView } from '@deepseek-ai/dsh-tools'
import type { GhLimits, GhSpec } from './gh.ts'
import { runGh } from './gh.ts'
import { PR_BODY_ELISION, PR_VIEW_FIELDS, formatDiff, parsePullRequest, parseUrlOutput } from './parse.ts'

/**
 * Byte cap on the stdout of a `gh` invocation whose output is metadata rather
 * than a diff: one `--json` document or one URL line. Fixed rather than
 * configurable — it bounds fields GitHub itself caps, and exceeding it means
 * `gh` returned something the tool cannot read at all.
 */
export const PR_METADATA_MAX_BYTES = 1_048_576

/**
 * Byte cap on a pull-request title. Fixed rather than configurable: a title is
 * the one model-authored value that must travel as an argument, so this bounds
 * the argument vector itself, which is a platform limit rather than a
 * deployment choice. Bodies are not argv — they go to `gh` on stdin.
 */
export const PR_TITLE_MAX_BYTES = 1024

/** Arguments shared by the two read-shaped tools. */
export interface PrTargetArgs {
  /** Pull-request number, URL, or head branch; omitted means the current branch. */
  pr?: number | string
  /** `OWNER/REPO` to read instead of the session's repository. */
  repo?: string
}

/** Arguments of `gh_pr_create`. */
export interface PrCreateArgs {
  title: string
  body: string
  base?: string
  draft?: boolean
}

/** Arguments of `gh_pr_comment`. */
export interface PrCommentArgs {
  pr: number | string
  body: string
}

/**
 * Reject a blank string argument the JSON schema cannot constrain. A bad model
 * argument is not a `gh` failure, so it carries no `GH_*` code: the registry
 * renders it as an ordinary error result, exactly as `bash` does for its own
 * empty-string rejections.
 */
function requireText(name: string, value: string): string {
  if (value.trim().length === 0) {
    throw new Error(`invalid ${name}: expected a non-empty string`)
  }
  return value
}

/**
 * Reject a blank or flag-shaped value for an argument that reaches `gh`'s
 * command line. A pull-request number, URL, branch name, or `OWNER/REPO` can
 * never begin with `-`, so refusing that prefix costs no legitimate input and
 * denies a model argument any way to become a `gh` option — `--web` opening a
 * browser from a read-only tool, or `--edit-last` overwriting the user's
 * previous comment. This is the portable half of the defense:
 * {@link OPTION_TERMINATOR} is what actually ends `gh`'s option parsing, and
 * this check also covers values that travel as flag operands, where a
 * terminator cannot help.
 */
function requireArgument(name: string, value: string): string {
  const text = requireText(name, value)
  if (text.startsWith('-')) {
    throw new Error(`invalid ${name}: a value starting with "-" would be read as a gh option`)
  }
  return text
}

/** Reject a value whose UTF-8 size exceeds a named cap. */
function requireWithinBytes(name: string, value: string, maxBytes: number, capName: string): string {
  const bytes = Buffer.byteLength(value, 'utf8')
  if (bytes > maxBytes) {
    throw new Error(`invalid ${name}: ${bytes} bytes exceeds the ${capName} cap of ${maxBytes} bytes`)
  }
  return value
}

/**
 * Ends `gh`'s option parsing so the pull-request target that follows is read as
 * a positional even when it looks like a flag (verified against gh 2.86:
 * `gh pr view --json … -- --web` resolves `--web` as a branch name instead of
 * opening a browser). Every flag must therefore precede it. `gh pr create`
 * emits no positional at all, so a terminator would protect nothing there and
 * that one command relies on {@link requireArgument} alone.
 */
const OPTION_TERMINATOR = '--'

/** The positional pull-request target, or nothing when the current branch is meant. */
function targetArgs(pr: number | string | undefined): string[] {
  if (pr === undefined) return []
  return [typeof pr === 'number' ? String(pr) : requireArgument('pr', pr)]
}

/** The `--repo` selector, or nothing when the session's repository is meant. */
function repoArgs(repo: string | undefined): string[] {
  return repo === undefined ? [] : ['--repo', requireArgument('repo', repo)]
}

/**
 * Refuse `repo` set without an explicit `pr` target, once `repo` itself is
 * already known to be a well-formed value. `gh` has no "current branch" to
 * fall back on in a repository the session is not working in, and real `gh`
 * enforces exactly that: `gh pr view --repo OWNER/REPO` with no target exits 1
 * with "argument required when using the --repo flag". Refusing here turns
 * the same requirement into a structured tool error the model can act on,
 * instead of a `GH_FAILED` process failure.
 */
function requireTargetWithRepo(args: PrTargetArgs): void {
  if (args.repo !== undefined && args.pr === undefined) {
    throw new Error('invalid repo: gh requires a "pr" target when "repo" is set — pass "pr" together with "repo"')
  }
}

/**
 * Resolve one `gh_pr_view` request into its complete invocation.
 * @param args - the model's optional target and repository.
 * @param stdoutMaxBytes - cap on the retained `--json` document.
 * @returns the resolved argument vector and stdout cap.
 */
export function resolvePrView(args: PrTargetArgs, stdoutMaxBytes: number): GhSpec {
  const repo = repoArgs(args.repo)
  requireTargetWithRepo(args)
  return {
    args: [
      'pr', 'view',
      ...repo,
      '--json', PR_VIEW_FIELDS.join(','),
      OPTION_TERMINATOR, ...targetArgs(args.pr),
    ],
    stdoutMaxBytes,
  }
}

/**
 * Resolve one `gh_pr_diff` request into its complete invocation. Color is
 * disabled explicitly so the diff is the same text whether or not a terminal is
 * attached.
 * @param args - the model's optional target and repository.
 * @param maxDiffBytes - the configured cap on the retained diff head.
 * @returns the resolved argument vector and stdout cap.
 */
export function resolvePrDiff(args: PrTargetArgs, maxDiffBytes: number): GhSpec {
  const repo = repoArgs(args.repo)
  requireTargetWithRepo(args)
  return {
    args: [
      'pr', 'diff',
      ...repo,
      '--color', 'never',
      OPTION_TERMINATOR, ...targetArgs(args.pr),
    ],
    stdoutMaxBytes: maxDiffBytes,
  }
}

/**
 * Resolve one `gh_pr_create` request into its complete invocation. Only the
 * arguments the model supplied appear; nothing is filled in from the branch.
 * @param args - the required title and body plus the optional base branch and draft flag.
 * @param maxBodyBytes - cap on the body delivered to `gh` on stdin.
 * @returns the resolved argument vector, stdout cap, and stdin body.
 */
export function resolvePrCreate(args: PrCreateArgs, maxBodyBytes: number): GhSpec {
  return {
    args: [
      'pr', 'create',
      '--title', requireWithinBytes('title', requireText('title', args.title), PR_TITLE_MAX_BYTES, 'title'),
      '--body-file', '-',
      ...args.base === undefined ? [] : ['--base', requireArgument('base', args.base)],
      ...args.draft === true ? ['--draft'] : [],
    ],
    stdoutMaxBytes: PR_METADATA_MAX_BYTES,
    stdin: requireWithinBytes('body', requireText('body', args.body), maxBodyBytes, 'maxBodyBytes'),
  }
}

/**
 * Resolve one `gh_pr_comment` request into its complete invocation.
 * @param args - the required pull-request target and comment body.
 * @param maxBodyBytes - cap on the body delivered to `gh` on stdin.
 * @returns the resolved argument vector, stdout cap, and stdin body.
 */
export function resolvePrComment(args: PrCommentArgs, maxBodyBytes: number): GhSpec {
  return {
    args: ['pr', 'comment', '--body-file', '-', OPTION_TERMINATOR, ...targetArgs(args.pr)],
    stdoutMaxBytes: PR_METADATA_MAX_BYTES,
    stdin: requireWithinBytes('body', requireText('body', args.body), maxBodyBytes, 'maxBodyBytes'),
  }
}

/** The pending-call label for a read-shaped call against a pull-request target. */
function targetTitle(verb: string, args: PrTargetArgs): GenericCallView {
  const target = args.pr === undefined ? '(current branch)' : String(args.pr)
  const scope = args.repo === undefined ? '' : ` (${args.repo})`
  return { card: 'generic', title: `gh pr ${verb} ${target}${scope}`, kind: 'fetch' }
}

/** The model-facing rendering of one viewed pull request. */
function renderPullRequest(view: ReturnType<typeof parsePullRequest>): string {
  const body = view.body.trim().length === 0 ? '(No description.)' : view.body
  return `#${view.number} ${view.title} [${view.state}]\n`
    + `${view.url}\n`
    + `author: ${view.author}\n`
    + `${view.headRefName} -> ${view.baseRefName}\n`
    + `\n${body}${view.bodyTruncated ? PR_BODY_ELISION : ''}`
}

/** Resolved settings every registered tool shares. */
export interface GithubToolOptions extends GhLimits {
  /** Cap on the retained `gh_pr_diff` head, named in the truncation notice. */
  readonly maxDiffBytes: number
  /** Cooperative tool-call timeout budget (ms) attached to every tool. */
  readonly timeoutMs: number
  /** Cap on a model-authored pull-request or comment body, delivered on stdin. */
  readonly maxBodyBytes: number
}

/**
 * Register the four `gh_pr_*` tools. Registration follows product enablement,
 * not `gh` availability: the tools stay visible on a host without `gh` and fail
 * at execution with `GH_NOT_INSTALLED`, so plugin load order and host state
 * never enter the model-facing schema.
 *
 * @param ctx - plugin context; every registration is an effect scoped to it.
 * @param options - the resolved caps, grace period, and timeout budget.
 */
export function applyGithubTools(ctx: Context, options: GithubToolOptions): void {
  const limits: GhLimits = { graceMs: options.graceMs, stderrMaxBytes: options.stderrMaxBytes }
  const target = {
    pr: {
      oneOf: [{ type: 'integer' }, { type: 'string' }],
      description: 'Pull-request number, URL, or head branch. Omit to use the current branch.',
    },
    repo: {
      type: 'string',
      description: 'OWNER/REPO to read instead of the repository the session is working in. Requires `pr` — '
        + 'there is no current-branch fallback in another repository.',
    },
  } as const

  ctx.tools.register(defineTool({
    name: 'gh_pr_view',
    description: 'Read one GitHub pull request through the gh CLI: its number, title, state, URL, author, '
      + 'base and head branches, and description body. Omit `pr` to read the pull request for the current branch. '
      + 'Use this instead of a bash `gh`/`curl` call so the result is parsed and bounded. '
      + 'This tool only reads; it changes nothing on GitHub.',
    parameters: target,
    timeoutMs: options.timeoutMs,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          number: { type: 'integer', required: true },
          title: { type: 'string', required: true },
          state: { type: 'string', required: true },
          url: { type: 'string', required: true },
          author: { type: 'string', required: true },
          baseRefName: { type: 'string', required: true },
          headRefName: { type: 'string', required: true },
          body: { type: 'string', required: true },
          bodyTruncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderPullRequest(value) }],
    },
    async execute(args: PrTargetArgs, exec) {
      const stdout = await runGh(ctx, exec, 'gh_pr_view', resolvePrView(args, PR_METADATA_MAX_BYTES), limits)
      return parsePullRequest('gh_pr_view', stdout)
    },
    isConcurrencySafe: () => true,
    presentCall: args => targetTitle('view', args),
  }))

  ctx.tools.register(defineTool({
    name: 'gh_pr_diff',
    description: 'Read the unified diff of one GitHub pull request through the gh CLI. Omit `pr` to diff the '
      + 'current branch\'s pull request. The diff is capped and its head is returned, with a notice naming the '
      + 'cap when it is cut — read the changed files directly when you need the rest. '
      + 'This tool only reads; it changes nothing on GitHub.',
    parameters: target,
    timeoutMs: options.timeoutMs,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          diff: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.diff.length === 0 ? '(The pull request has no changes.)' : value.diff,
      }],
    },
    async execute(args: PrTargetArgs, exec) {
      const stdout = await runGh(ctx, exec, 'gh_pr_diff', resolvePrDiff(args, options.maxDiffBytes), limits)
      return { diff: formatDiff(stdout, options.maxDiffBytes), truncated: stdout.truncated }
    },
    isConcurrencySafe: () => true,
    presentCall: args => targetTitle('diff', args),
  }))

  ctx.tools.register(defineTool({
    name: 'gh_pr_create',
    description: 'Open a new pull request on GitHub through the gh CLI. THIS PUBLISHES TO GITHUB: call it only '
      + 'when the user asked for a pull request in this conversation. Write `title` and `body` yourself from the '
      + 'branch\'s commits and diff — read them first — and follow the repository\'s pull-request template or '
      + 'Test Plan conventions when it has them. The pull request is opened from the current branch of the '
      + 'repository the session is working in.',
    parameters: {
      title: { type: 'string', required: true, description: 'Pull-request title.' },
      body: { type: 'string', required: true, description: 'Pull-request description in markdown, written by you from the branch\'s changes.' },
      base: { type: 'string', description: 'Branch to merge into. Omit to use the repository default branch.' },
      draft: { type: 'boolean', description: 'Open the pull request as a draft.' },
    },
    timeoutMs: options.timeoutMs,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { url: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: `Opened pull request ${value.url}` }],
    },
    async execute(args: PrCreateArgs, exec) {
      const stdout = await runGh(ctx, exec, 'gh_pr_create', resolvePrCreate(args, options.maxBodyBytes), limits)
      return { url: parseUrlOutput('gh_pr_create', stdout) }
    },
    presentCall: args => ({ card: 'generic', title: `gh pr create "${args.title}"`, kind: 'other' }),
  }))

  ctx.tools.register(defineTool({
    name: 'gh_pr_comment',
    description: 'Post a comment on a GitHub pull request through the gh CLI. THIS PUBLISHES TO GITHUB and the '
      + 'comment is visible to everyone who can see the repository: call it only when the user asked you to '
      + 'comment in this conversation. The comment goes to a pull request of the repository the session is '
      + 'working in.',
    parameters: {
      pr: {
        oneOf: [{ type: 'integer' }, { type: 'string' }],
        required: true,
        description: 'Pull-request number, URL, or head branch to comment on.',
      } as const,
      body: { type: 'string', required: true, description: 'Comment body in markdown.' },
    },
    timeoutMs: options.timeoutMs,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { url: { type: 'string', required: true } },
      },
      render: (_args, value) => [{ type: 'text', text: `Posted comment ${value.url}` }],
    },
    async execute(args: PrCommentArgs, exec) {
      const stdout = await runGh(ctx, exec, 'gh_pr_comment', resolvePrComment(args, options.maxBodyBytes), limits)
      return { url: parseUrlOutput('gh_pr_comment', stdout) }
    },
    presentCall: args => ({ card: 'generic', title: `gh pr comment ${args.pr}`, kind: 'other' }),
  }))
}
