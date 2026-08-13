import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@deepseek-ai/dsh-tools'
import {
  collapseCommand,
  decisionReason,
  foldRules,
  matchesGlob,
  matchesMatcher,
  type Rule,
  type RuleDecision,
} from '../src/rules.ts'

describe('collapseCommand', () => {
  it.each([
    ['git status', 'git status'],
    ['  git   status  ', 'git status'],
    ['git\tstatus', 'git status'],
    ['git\n  status', 'git status'],
    ['', ''],
    ['   ', ''],
  ])('collapses %j to %j', (input, expected) => {
    expect(collapseCommand(input)).toBe(expected)
  })
})

describe('matchesGlob', () => {
  it.each<[string, string, boolean]>([
    ['src/index.ts', 'src/index.ts', true],
    ['src/index.ts', 'src/other.ts', false],
    ['src/*.ts', 'src/index.ts', true],
    ['src/*.ts', 'src/nested/index.ts', false],
    ['src/**/*.ts', 'src/nested/deep/index.ts', true],
    ['src/**', 'src/nested/index.ts', true],
    ['**/*.env', '/home/laks/.env', true],
    // A `**/` segment also matches zero segments, so a root-level file is selected too.
    ['**/*.env', '.env', true],
    ['src/**/*.ts', 'src/index.ts', true],
    ['src/**/*.ts', 'src/a/b/index.ts', true],
    ['src/**/*.ts', 'other/index.ts', false],
    ['*', 'index.ts', true],
    ['*', 'src/index.ts', false],
    ['**', 'src/index.ts', true],
    // A literal segment carrying regular-expression metacharacters stays literal.
    ['src/a.b(c)+.ts', 'src/a.b(c)+.ts', true],
    ['src/a.b(c)+.ts', 'src/axbXcY_.ts', false],
    // The pattern is anchored at both ends.
    ['src', 'src/index.ts', false],
    ['index.ts', 'src/index.ts', false],
  ])('matches pattern %j against %j as %s', (pattern, value, expected) => {
    expect(matchesGlob(pattern, value)).toBe(expected)
  })
})

describe('matchesMatcher', () => {
  it('requires an exact tool-name match', () => {
    expect(matchesMatcher({ tool: 'bash' }, { toolName: 'bash', args: {} })).toBe(true)
    expect(matchesMatcher({ tool: 'bash' }, { toolName: 'bash_two', args: {} })).toBe(false)
    expect(matchesMatcher({ tool: 'bash' }, { toolName: 'pwsh', args: {} })).toBe(false)
  })

  it('compares commandPrefix against args.command after collapsing whitespace on both sides', () => {
    const matcher = { tool: 'bash', commandPrefix: 'git   push' }
    expect(matchesMatcher(matcher, { toolName: 'bash', args: { command: 'git push --force' } })).toBe(true)
    expect(matchesMatcher(matcher, { toolName: 'bash', args: { command: '  git \t push  origin' } })).toBe(true)
    expect(matchesMatcher(matcher, { toolName: 'bash', args: { command: 'git pull' } })).toBe(false)
  })

  it('does not match a call whose args carry no string command when the matcher declares commandPrefix', () => {
    const matcher = { tool: 'bash', commandPrefix: 'git' }
    expect(matchesMatcher(matcher, { toolName: 'bash', args: {} })).toBe(false)
    expect(matchesMatcher(matcher, { toolName: 'bash', args: { command: 7 } })).toBe(false)
    expect(matchesMatcher(matcher, { toolName: 'bash', args: null })).toBe(false)
    expect(matchesMatcher(matcher, { toolName: 'bash', args: 'git push' })).toBe(false)
  })

  it('reads pathGlob from args.path, falling back to args.file_path only when the path key is absent', () => {
    const matcher = { tool: 'write', pathGlob: '**/*.env' }
    expect(matchesMatcher(matcher, { toolName: 'write', args: { path: '/repo/.env' } })).toBe(true)
    expect(matchesMatcher(matcher, { toolName: 'write', args: { file_path: '/repo/deep/.env' } })).toBe(true)
    expect(matchesMatcher(matcher, { toolName: 'write', args: { path: '/repo/index.ts' } })).toBe(false)
    // Key presence, not value type, chooses the subject: a present `path` wins
    // whether or not it is a string, so `file_path` cannot rescue either case.
    expect(matchesMatcher(matcher, { toolName: 'write', args: { path: '/repo/index.ts', file_path: '/repo/.env' } }))
      .toBe(false)
    expect(matchesMatcher(matcher, { toolName: 'write', args: { path: 12, file_path: '/repo/.env' } })).toBe(false)
    expect(matchesMatcher(matcher, { toolName: 'write', args: { path: null, file_path: '/repo/.env' } })).toBe(false)
  })

  it('does not match a call whose args carry no string path when the matcher declares pathGlob', () => {
    const matcher = { tool: 'write', pathGlob: '**' }
    expect(matchesMatcher(matcher, { toolName: 'write', args: {} })).toBe(false)
    expect(matchesMatcher(matcher, { toolName: 'write', args: { path: 12 } })).toBe(false)
    expect(matchesMatcher(matcher, { toolName: 'write', args: 'a.ts' })).toBe(false)
  })

  it('treats an empty commandPrefix as every string command, and is not token-aware', () => {
    expect(matchesMatcher({ tool: 'bash', commandPrefix: '' }, { toolName: 'bash', args: { command: 'anything' } }))
      .toBe(true)
    expect(matchesMatcher({ tool: 'bash', commandPrefix: '' }, { toolName: 'bash', args: {} })).toBe(false)
    // A prefix is compared character by character, so it also selects a longer word.
    expect(matchesMatcher({ tool: 'bash', commandPrefix: 'git' }, { toolName: 'bash', args: { command: 'gitleaks detect' } }))
      .toBe(true)
  })

  it('requires every declared matcher field to hold', () => {
    const matcher = { tool: 'bash', commandPrefix: 'rm', pathGlob: '**/*.ts' }
    expect(matchesMatcher(matcher, { toolName: 'bash', args: { command: 'rm -rf /', path: 'a.ts' } })).toBe(true)
    expect(matchesMatcher(matcher, { toolName: 'bash', args: { command: 'rm -rf /', path: 'a.md' } })).toBe(false)
    expect(matchesMatcher(matcher, { toolName: 'bash', args: { command: 'ls', path: 'a.ts' } })).toBe(false)
  })
})

/** One precedence-fold case: the configured table, the call, and the expected fold. */
interface FoldCase {
  readonly name: string
  readonly rules: Rule[]
  readonly toolName: string
  readonly args: JsonValue
  readonly expected: RuleDecision | undefined
}

const denyAll: Rule = { tool: 'bash', action: 'deny', reason: 'bash is disabled in this deployment' }
const askGit: Rule = { tool: 'bash', commandPrefix: 'git', action: 'ask', reason: 'git changes need a human' }
const allowGitStatus: Rule = { tool: 'bash', commandPrefix: 'git status', action: 'allow' }

const foldCases: FoldCase[] = [
  {
    name: 'no rules configured leaves the call unjudged',
    rules: [], toolName: 'bash', args: { command: 'ls' }, expected: undefined,
  },
  {
    name: 'no rule matches the call',
    rules: [askGit], toolName: 'bash', args: { command: 'ls' }, expected: undefined,
  },
  {
    name: 'a lone allow match yields allow',
    rules: [allowGitStatus], toolName: 'bash', args: { command: 'git status' }, expected: { action: 'allow' },
  },
  {
    name: 'ask outranks allow regardless of declaration order',
    rules: [askGit, allowGitStatus],
    toolName: 'bash', args: { command: 'git status' },
    expected: { action: 'ask', reason: 'git changes need a human' },
  },
  {
    name: 'ask outranks allow declared first',
    rules: [allowGitStatus, askGit],
    toolName: 'bash', args: { command: 'git status' },
    expected: { action: 'ask', reason: 'git changes need a human' },
  },
  {
    name: 'deny outranks ask and allow',
    rules: [allowGitStatus, askGit, denyAll],
    toolName: 'bash', args: { command: 'git status' },
    expected: { action: 'deny', reason: 'bash is disabled in this deployment' },
  },
  {
    name: 'deny declared first still wins',
    rules: [denyAll, askGit, allowGitStatus],
    toolName: 'bash', args: { command: 'git status' },
    expected: { action: 'deny', reason: 'bash is disabled in this deployment' },
  },
  {
    name: 'the first matching rule of the winning action owns the reason',
    rules: [
      { tool: 'bash', action: 'deny', reason: 'first denial' },
      { tool: 'bash', action: 'deny', reason: 'second denial' },
    ],
    toolName: 'bash', args: {},
    expected: { action: 'deny', reason: 'first denial' },
  },
  {
    name: 'a reasonless winning rule yields a decision with no reason',
    rules: [{ tool: 'bash', action: 'deny' }, askGit],
    toolName: 'bash', args: { command: 'git push' },
    expected: { action: 'deny' },
  },
  {
    name: 'rules for other tools never contribute',
    rules: [{ tool: 'write', action: 'deny', reason: 'no writes' }, allowGitStatus],
    toolName: 'bash', args: { command: 'git status' },
    expected: { action: 'allow' },
  },
]

describe('foldRules', () => {
  it.each(foldCases)('$name', ({ rules, toolName, args, expected }) => {
    expect(foldRules(rules, { toolName, args })).toEqual(expected)
  })

  it('never mutates the configured table', () => {
    const rules: Rule[] = [askGit, denyAll]
    foldRules(rules, { toolName: 'bash', args: { command: 'git push' } })
    expect(rules).toEqual([askGit, denyAll])
  })
})

describe('decisionReason', () => {
  it('prefers the matched rule reason', () => {
    expect(decisionReason('deny', 'bash', 'bash is disabled')).toBe('bash is disabled')
    expect(decisionReason('ask', 'bash', 'needs a human')).toBe('needs a human')
  })

  it('names the tool when the matched rule declares no reason', () => {
    expect(decisionReason('deny', 'bash')).toBe('tool "bash" is denied by the deployment permission rules')
    expect(decisionReason('ask', 'bash')).toBe('tool "bash" needs approval under the deployment permission rules')
  })
})
