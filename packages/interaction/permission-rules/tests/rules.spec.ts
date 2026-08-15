import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@deepseek-ai/dsh-tools'
import {
  collapseCommand,
  compileRules,
  decisionReason,
  foldRules,
  MAX_GLOB_PATH_CHARS,
  matchesCompiled,
  type Rule,
  type RuleCall,
  type RuleDecision,
  type RuleMatcher,
} from '../src/rules.ts'

/** Compile one matcher and judge one call through it, the way the service does. */
function matches(matcher: RuleMatcher, call: RuleCall): boolean {
  return compileRules([matcher]).some(compiled => matchesCompiled(compiled, call))
}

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

describe('pathGlob matching', () => {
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
    expect(matches({ tool: 'write', pathGlob: pattern }, { toolName: 'write', args: { path: value } })).toBe(expected)
  })
})

describe('matchesCompiled', () => {
  it('requires an exact tool-name match', () => {
    expect(matches({ tool: 'bash' }, { toolName: 'bash', args: {} })).toBe(true)
    expect(matches({ tool: 'bash' }, { toolName: 'bash_two', args: {} })).toBe(false)
    expect(matches({ tool: 'bash' }, { toolName: 'pwsh', args: {} })).toBe(false)
  })

  it('compares commandPrefix against args.command after collapsing whitespace on both sides', () => {
    const matcher = { tool: 'bash', commandPrefix: 'git   push' }
    expect(matches(matcher, { toolName: 'bash', args: { command: 'git push --force' } })).toBe(true)
    expect(matches(matcher, { toolName: 'bash', args: { command: '  git \t push  origin' } })).toBe(true)
    expect(matches(matcher, { toolName: 'bash', args: { command: 'git pull' } })).toBe(false)
  })

  it('does not match a call whose args carry no string command when the matcher declares commandPrefix', () => {
    const matcher = { tool: 'bash', commandPrefix: 'git' }
    expect(matches(matcher, { toolName: 'bash', args: {} })).toBe(false)
    expect(matches(matcher, { toolName: 'bash', args: { command: 7 } })).toBe(false)
    expect(matches(matcher, { toolName: 'bash', args: null })).toBe(false)
    expect(matches(matcher, { toolName: 'bash', args: 'git push' })).toBe(false)
  })

  it('reads pathGlob from args.path, falling back to args.file_path only when the path key is absent', () => {
    const matcher = { tool: 'write', pathGlob: '**/*.env' }
    expect(matches(matcher, { toolName: 'write', args: { path: '/repo/.env' } })).toBe(true)
    expect(matches(matcher, { toolName: 'write', args: { file_path: '/repo/deep/.env' } })).toBe(true)
    expect(matches(matcher, { toolName: 'write', args: { path: '/repo/index.ts' } })).toBe(false)
    // Key presence, not value type, chooses the subject: a present `path` wins
    // whether or not it is a string, so `file_path` cannot rescue either case.
    expect(matches(matcher, { toolName: 'write', args: { path: '/repo/index.ts', file_path: '/repo/.env' } }))
      .toBe(false)
    expect(matches(matcher, { toolName: 'write', args: { path: 12, file_path: '/repo/.env' } })).toBe(false)
    expect(matches(matcher, { toolName: 'write', args: { path: null, file_path: '/repo/.env' } })).toBe(false)
  })

  it('does not match a call whose args carry no string path when the matcher declares pathGlob', () => {
    const matcher = { tool: 'write', pathGlob: '**' }
    expect(matches(matcher, { toolName: 'write', args: {} })).toBe(false)
    expect(matches(matcher, { toolName: 'write', args: { path: 12 } })).toBe(false)
    expect(matches(matcher, { toolName: 'write', args: 'a.ts' })).toBe(false)
  })

  it('treats an empty commandPrefix as every string command, and is not token-aware', () => {
    expect(matches({ tool: 'bash', commandPrefix: '' }, { toolName: 'bash', args: { command: 'anything' } }))
      .toBe(true)
    expect(matches({ tool: 'bash', commandPrefix: '' }, { toolName: 'bash', args: {} })).toBe(false)
    // A prefix is compared character by character, so it also selects a longer word.
    expect(matches({ tool: 'bash', commandPrefix: 'git' }, { toolName: 'bash', args: { command: 'gitleaks detect' } }))
      .toBe(true)
  })

  it('requires every declared matcher field to hold', () => {
    const matcher = { tool: 'bash', commandPrefix: 'rm', pathGlob: '**/*.ts' }
    expect(matches(matcher, { toolName: 'bash', args: { command: 'rm -rf /', path: 'a.ts' } })).toBe(true)
    expect(matches(matcher, { toolName: 'bash', args: { command: 'rm -rf /', path: 'a.md' } })).toBe(false)
    expect(matches(matcher, { toolName: 'bash', args: { command: 'ls', path: 'a.ts' } })).toBe(false)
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
    expect(foldRules(compileRules(rules), { toolName, args })).toEqual(expected)
  })

  it('never mutates the configured table', () => {
    const rules: Rule[] = [askGit, denyAll]
    foldRules(compileRules(rules), { toolName: 'bash', args: { command: 'git push' } })
    expect(rules).toEqual([askGit, denyAll])
  })
})

describe('compileRules', () => {
  it('builds one entry per row, in declaration order, carrying a pattern only where a pathGlob is declared', () => {
    const compiled = compileRules([askGit, { tool: 'write', pathGlob: 'src/*.ts', action: 'deny' }])
    expect(compiled.map(entry => entry.matcher.tool)).toEqual(['bash', 'write'])
    expect(compiled[0]?.pathPattern).toBeUndefined()
    expect(compiled[1]?.pathPattern).toBeInstanceOf(RegExp)
  })

  it('keeps one pattern object per row across any number of matched calls', () => {
    const compiled = compileRules([{ tool: 'write', pathGlob: 'src/**/*.ts' }])
    const pattern = compiled[0]?.pathPattern
    expect(pattern).toBeInstanceOf(RegExp)
    for (let index = 0; index < 100; index += 1) {
      const call = { toolName: 'write', args: { path: `src/a/b${index}.ts` } }
      expect(compiled.some(entry => matchesCompiled(entry, call))).toBe(true)
    }
    expect(compiled[0]?.pathPattern).toBe(pattern)
  })

  it('judges the call through the compiled pattern, never re-reading the source glob', () => {
    // A hand-built entry whose pattern deliberately disagrees with its glob:
    // the pattern is what decides, which is what "compiled once" has to mean.
    const compiled = { matcher: { tool: 'write', pathGlob: 'never/*.ts' }, pathPattern: /^precompiled\.ts$/u }
    expect(matchesCompiled(compiled, { toolName: 'write', args: { path: 'precompiled.ts' } })).toBe(true)
    expect(matchesCompiled(compiled, { toolName: 'write', args: { path: 'never/a.ts' } })).toBe(false)
  })
})

describe('path-length bound', () => {
  const matchAll = { tool: 'write', pathGlob: '**' }
  const pathOf = (length: number): string => 'a'.repeat(length)

  it.each([
    [MAX_GLOB_PATH_CHARS - 1, true],
    [MAX_GLOB_PATH_CHARS, true],
    [MAX_GLOB_PATH_CHARS + 1, false],
  ])('a %i-character path against a match-everything glob is %s', (length, expected) => {
    expect(matches(matchAll, { toolName: 'write', args: { path: pathOf(length) } })).toBe(expected)
  })

  it('refuses an over-long path without running the pattern, so an adversarial path cannot stall the waterfall', () => {
    // Two globstars over a long repeated-segment path is the shape that makes a
    // backtracking matcher expensive; the bound settles it before the pattern runs.
    const matcher = { tool: 'write', pathGlob: 'root/**/needle/**/target.ts' }
    const call = { toolName: 'write', args: { path: `root/${'a/'.repeat(5_000)}other.md` } }
    const started = performance.now()
    expect(matches(matcher, call)).toBe(false)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('still matches a long path that stays within the bound', () => {
    const matcher = { tool: 'write', pathGlob: 'root/**/target.ts' }
    const segments = 'a/'.repeat(1_000)
    expect(matches(matcher, { toolName: 'write', args: { path: `root/${segments}target.ts` } })).toBe(true)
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
