/**
 * Pure permission-rule matching and the most-restrictive-wins fold. Nothing
 * here reads a service, a session, or the settings document: a decision is a
 * function of one configured table and one tool call, so the same fold judges
 * a live call, a stored grant, and a test table.
 *
 * @module @deepseek-ai/dsh-permission-rules/rules
 */

import type { JsonValue } from '@deepseek-ai/dsh-tools'

/** What a matching rule decides for a tool call. */
export type RuleAction = 'allow' | 'deny' | 'ask'

/**
 * The matcher fields a configured rule and a durable grant share. Every
 * declared field must hold for the matcher to select a call, and a matcher
 * naming an argument the call does not carry never selects it.
 */
export interface RuleMatcher {
  /** Exact tool name; a call for any other tool is not selected. */
  tool: string
  /**
   * Prefix of the call's `command` argument, compared after trimming and
   * collapsing whitespace runs on both sides. Only a string `command`
   * argument can satisfy it — this is a literal prefix, not shell syntax.
   */
  commandPrefix?: string
  /**
   * Glob over the call's `path` argument, or `file_path` when the call carries
   * no `path` key at all — a present but non-string `path` is the call's path
   * subject and simply fails to match, rather than falling through to
   * `file_path`. `*` spans one path segment, `**` spans any number; every
   * other character is literal and the pattern is anchored at both ends.
   */
  pathGlob?: string
}

/** One configured policy row. */
export interface Rule extends RuleMatcher {
  /** The decision this row contributes when it selects a call. */
  action: RuleAction
  /** The user- and model-visible sentence explaining the decision. */
  reason?: string
}

/**
 * One durable user grant. A grant carries matcher fields only: it never
 * expresses `deny` or `ask`, so storing one cannot tighten policy, and it is
 * consulted solely to suppress an `ask` this plugin's own rules produced.
 */
export type Grant = RuleMatcher

/** One tool call as policy sees it. */
export interface RuleCall {
  /** The registered tool name the model asked for. */
  toolName: string
  /** The call's parsed arguments, already materialized as lossless JSON. */
  args: JsonValue
}

/** The decision the rules produced for one call. */
export interface RuleDecision {
  /** The winning action. */
  action: RuleAction
  /** The winning rule's reason, absent when it declared none. */
  reason?: string
}

/** Restrictiveness order used by the fold; a higher rank wins. */
const RANK: Record<RuleAction, number> = { allow: 0, ask: 1, deny: 2 }

/** Glob tokens: a globstar segment (`**` with its slash), a bare `**`, a single `*`, or a literal stretch. */
const GLOB_TOKEN = /\*\*\/|\*\*|\*|[^*]+/gu

/** Regular-expression metacharacters escaped inside a glob's literal stretches. */
const REGEXP_META = /[$^.*+?()|{}\[\]\\]/gu

/**
 * Normalize a shell command line for prefix comparison: leading and trailing
 * whitespace is dropped and every internal run collapses to one space, so a
 * rule written `git push` selects `git   push --force` and `  git push  `.
 * @param value - the raw command line or configured prefix.
 * @returns the collapsed form both sides of a prefix comparison use.
 */
export function collapseCommand(value: string): string {
  return value.trim().replace(/\s+/gu, ' ')
}

/**
 * Maximum length of a path a `pathGlob` is tested against; a longer candidate
 * is a non-match and the pattern never runs. A glob's `**` compiles to `.*`,
 * whose matching cost grows superlinearly in the path length, and the path
 * comes from model-chosen tool arguments on the `tools/pre-execute` waterfall —
 * the bound keeps one hostile argument from stalling every tool call. It sits
 * just above POSIX `PATH_MAX`, so no path a filesystem tool could act on
 * reaches it. A security invariant, not a deployment tunable.
 */
export const MAX_GLOB_PATH_CHARS = 4096

/** One glob token as its regular-expression fragment. */
function globFragment(token: string): string {
  if (token === '**/') return '(?:.*/)?'
  if (token === '**') return '.*'
  if (token === '*') return '[^/]*'
  return token.replace(REGEXP_META, '\\$&')
}

/**
 * Compile one `*`/`**` glob to its anchored pattern: `*` stops at `/`, `**`
 * does not, a globstar segment (`**` with its slash) also matches zero
 * segments so a pattern opening with one selects a root-level file too, and
 * every other character stays literal.
 */
function compileGlob(pattern: string): RegExp {
  const source = [...pattern.matchAll(GLOB_TOKEN)].map(([token]) => globFragment(token)).join('')
  return new RegExp(`^${source}$`, 'u')
}

/**
 * One matcher with its `pathGlob` already compiled. Building the pattern is the
 * only non-trivial work a match does, and both tables that hold matchers are
 * fixed between changes — the configured rules for the plugin's lifetime, the
 * grants until the settings namespace commits — so the pattern is built once
 * per row and each judged call only runs it.
 */
export interface CompiledMatcher<T extends RuleMatcher> {
  /** The source rule or grant. */
  readonly matcher: T
  /** The anchored pattern for `matcher.pathGlob`, absent when the row declares none. */
  readonly pathPattern: RegExp | undefined
}

/**
 * Compile one table of rules or grants. The result is what every later call is
 * judged against, so a caller holding one has already paid the whole per-row
 * cost; recompiling belongs at the point the table itself changes.
 * @param matchers - the configured rows, in declaration order.
 * @returns one compiled entry per row, in the same order.
 */
export function compileRules<T extends RuleMatcher>(matchers: readonly T[]): readonly CompiledMatcher<T>[] {
  return matchers.map(matcher => ({
    matcher,
    pathPattern: matcher.pathGlob === undefined ? undefined : compileGlob(matcher.pathGlob),
  }))
}

/** One string-valued argument of a call, or undefined when it is absent or another type. */
function stringArgument(args: JsonValue, key: string): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const value = (args as Record<string, JsonValue | undefined>)[key]
  return typeof value === 'string' ? value : undefined
}

/**
 * The call's path subject: `path` whenever the call carries that key, else
 * `file_path`. Key presence — not value type — chooses between them, so a
 * non-string `path` cannot be rescued by a sibling `file_path`.
 */
function pathArgument(args: JsonValue): JsonValue | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const record = args as Record<string, JsonValue | undefined>
  return 'path' in record ? record.path : record.file_path
}

/**
 * Whether one compiled matcher selects one call. A path longer than
 * {@link MAX_GLOB_PATH_CHARS} is a non-match, decided before the pattern runs.
 * @param compiled - a compiled rule or grant from {@link compileRules}.
 * @param call - the tool call to judge.
 * @returns whether every field the matcher declares holds for this call.
 */
export function matchesCompiled(compiled: CompiledMatcher<RuleMatcher>, call: RuleCall): boolean {
  const { matcher, pathPattern } = compiled
  if (matcher.tool !== call.toolName) return false
  if (matcher.commandPrefix !== undefined) {
    const command = stringArgument(call.args, 'command')
    if (command === undefined) return false
    if (!collapseCommand(command).startsWith(collapseCommand(matcher.commandPrefix))) return false
  }
  if (pathPattern !== undefined) {
    const path = pathArgument(call.args)
    if (typeof path !== 'string') return false
    if (path.length > MAX_GLOB_PATH_CHARS) return false
    if (!pathPattern.test(path)) return false
  }
  return true
}

/**
 * Fold every rule that selects one call into a single decision, most
 * restrictive wins: `deny` outranks `ask`, which outranks `allow`. Ties go to
 * the earliest matching row, so declaration order chooses the reason but never
 * the action.
 * @param rules - the deployment's compiled table, in declaration order.
 * @param call - the tool call to judge.
 * @returns the winning decision, or undefined when no rule selects the call.
 */
export function foldRules(rules: readonly CompiledMatcher<Rule>[], call: RuleCall): RuleDecision | undefined {
  let winner: Rule | undefined
  for (const compiled of rules) {
    if (!matchesCompiled(compiled, call)) continue
    const rule = compiled.matcher
    if (winner === undefined || RANK[rule.action] > RANK[winner.action]) winner = rule
  }
  if (winner === undefined) return undefined
  return { action: winner.action, ...winner.reason === undefined ? {} : { reason: winner.reason } }
}

/**
 * The sentence an enforced decision carries to the model and the user. The
 * matched rule's own reason wins; a rule that declares none falls back to text
 * naming the tool, so a refusal is never anonymous.
 * @param action - the enforced action; `allow` is never enforced.
 * @param toolName - the called tool, used by the fallback text.
 * @param reason - the matched rule's reason, when it declared one.
 * @returns the refusal or approval-request sentence.
 */
export function decisionReason(action: 'deny' | 'ask', toolName: string, reason?: string): string {
  if (reason !== undefined) return reason
  return action === 'deny'
    ? `tool "${toolName}" is denied by the deployment permission rules`
    : `tool "${toolName}" needs approval under the deployment permission rules`
}
