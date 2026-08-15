/**
 * The process boundary between `gh` and the model: `gh --json` output and the
 * URL `gh pr create` / `gh pr comment` print are untrusted wire data, validated
 * here with the same discipline a durable file gets. Unknown fields are
 * tolerated (`gh` adds fields across releases), a missing or wrongly-typed
 * required field fails loud naming that field, and every text this module emits
 * is byte-bounded before it can reach a request.
 *
 * @module @deepseek-ai/dsh-tool-github/parse
 */

import { TextRetainer } from '@deepseek-ai/dsh-output-retention'
import type { RetainedText } from '@deepseek-ai/dsh-output-retention'
import { GithubError } from './gh.ts'

/**
 * Byte cap on the pull-request body one `gh_pr_view` result carries. Fixed
 * rather than configurable: it bounds a field GitHub itself caps, and a
 * deployment that wants the complete body reads the PR URL instead.
 */
export const PR_BODY_MAX_BYTES = 8192

/** The notice a renderer appends when {@link PullRequestView.bodyTruncated} is set. */
export const PR_BODY_ELISION =
  `\n\n(Body truncated at ${PR_BODY_MAX_BYTES} bytes; open the pull-request URL for the rest.)`

/** The `--json` fields every `gh_pr_view` call requests, in stable order. */
export const PR_VIEW_FIELDS = [
  'number',
  'title',
  'state',
  'url',
  'author',
  'baseRefName',
  'headRefName',
  'body',
] as const

/** One pull request as the model sees it: the requested fields, body-bounded. */
export interface PullRequestView {
  number: number
  title: string
  state: string
  url: string
  /** The author's login, lifted out of `gh`'s nested author object. */
  author: string
  baseRefName: string
  headRefName: string
  /** The body, cut to {@link PR_BODY_MAX_BYTES} when longer. */
  body: string
  /** Whether {@link body} was cut. */
  bodyTruncated: boolean
}

/** A complete stdout head, or a loud failure when the cap dropped bytes. */
function completeOutput(toolName: string, stdout: RetainedText): string {
  if (stdout.truncated) {
    throw new GithubError(
      `${toolName}: gh produced more output than the tool retains; the response could not be read.`,
      'GH_UNEXPECTED_OUTPUT',
    )
  }
  return stdout.text
}

/** A required string field, or a failure naming the exact field path. */
function requiredString(toolName: string, source: Record<string, unknown>, field: string): string {
  const value = source[field]
  if (typeof value !== 'string') {
    throw new GithubError(`${toolName}: gh returned JSON without a valid "${field}".`, 'GH_UNEXPECTED_OUTPUT')
  }
  return value
}

/** Cut a body to {@link PR_BODY_MAX_BYTES} on a UTF-8 boundary. */
function boundBody(body: string): { body: string; bodyTruncated: boolean } {
  const retainer = new TextRetainer({ kind: 'head', maxBytes: PR_BODY_MAX_BYTES })
  retainer.push(body)
  const retained = retainer.finish()
  return { body: retained.text, bodyTruncated: retained.truncated }
}

/**
 * Validate one `gh pr view --json` document into a {@link PullRequestView}.
 *
 * @param toolName - the model-facing tool name quoted in every failure message.
 * @param stdout - the retained stdout head of the `gh` run.
 * @returns the validated pull request with a byte-bounded body.
 */
export function parsePullRequest(toolName: string, stdout: RetainedText): PullRequestView {
  const text = completeOutput(toolName, stdout)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error: unknown) {
    throw new GithubError(`${toolName}: gh returned output that is not valid JSON.`, 'GH_UNEXPECTED_OUTPUT', { cause: error })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new GithubError(`${toolName}: gh returned JSON that is not an object.`, 'GH_UNEXPECTED_OUTPUT')
  }
  const source = parsed as Record<string, unknown>
  const number = source['number']
  if (typeof number !== 'number' || !Number.isInteger(number)) {
    throw new GithubError(`${toolName}: gh returned JSON without a valid "number".`, 'GH_UNEXPECTED_OUTPUT')
  }
  return {
    number,
    title: requiredString(toolName, source, 'title'),
    state: requiredString(toolName, source, 'state'),
    url: requiredString(toolName, source, 'url'),
    author: authorLogin(toolName, source['author']),
    baseRefName: requiredString(toolName, source, 'baseRefName'),
    headRefName: requiredString(toolName, source, 'headRefName'),
    ...boundBody(requiredString(toolName, source, 'body')),
  }
}

/** The login inside `gh`'s nested author object; the surrounding ids are dropped. */
function authorLogin(toolName: string, author: unknown): string {
  if (typeof author !== 'object' || author === null || Array.isArray(author)) {
    throw new GithubError(`${toolName}: gh returned JSON without a valid "author".`, 'GH_UNEXPECTED_OUTPUT')
  }
  const login = (author as Record<string, unknown>)['login']
  if (typeof login !== 'string') {
    throw new GithubError(`${toolName}: gh returned JSON without a valid "author.login".`, 'GH_UNEXPECTED_OUTPUT')
  }
  return login
}

/**
 * Read the pull-request or comment URL `gh` printed on success. `gh` writes its
 * progress lines to stderr and the resulting URL to stdout, so the last
 * non-empty stdout line is the URL.
 *
 * @param toolName - the model-facing tool name quoted in every failure message.
 * @param stdout - the retained stdout head of the `gh` run.
 * @returns the printed `https:` URL.
 */
export function parseUrlOutput(toolName: string, stdout: RetainedText): string {
  const lines = completeOutput(toolName, stdout).split('\n').map(line => line.trim()).filter(line => line.length > 0)
  const last = lines.at(-1)
  if (last === undefined || !/^https:\/\/\S+$/.test(last)) {
    throw new GithubError(`${toolName}: gh printed no pull-request URL.`, 'GH_UNEXPECTED_OUTPUT')
  }
  return last
}

/**
 * Render a retained diff, appending the cap notice when the head was cut.
 *
 * @param retained - the retained diff head from the `gh` run.
 * @param maxDiffBytes - the cap that produced it, named in the notice.
 * @returns the model-facing diff text.
 */
export function formatDiff(retained: RetainedText, maxDiffBytes: number): string {
  if (!retained.truncated) return retained.text
  // A retainer that cannot count what it dropped still owes the model the fact
  // that the diff is incomplete.
  const omitted = retained.omittedBytes.kind === 'exact'
    ? `${retained.omittedBytes.count} bytes omitted`
    : 'the rest omitted'
  return `${retained.text}\n\n(Diff truncated at the maxDiffBytes cap of ${maxDiffBytes} bytes; ${omitted}. `
    + 'Read the changed files directly, or raise the maxDiffBytes config to see the rest.)'
}
