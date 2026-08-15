import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { decodeGoalChange, GOAL_CHANGE_VERSION, GoalId } from '@deepseek-ai/dsh-goal'
import type { GoalSnapshot } from '@deepseek-ai/dsh-goal'
import { renderGoalRoundPrompt } from '@deepseek-ai/dsh-goal-round-driver'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { GOAL_AUTO_RESUME_SESSION } from '../../../../examples/headless-agent/tests/fixtures/goal-auto-resume/resume-goal-agent.ts'

const binScript = fileURLToPath(new URL('../../../../examples/headless-agent/tests/fixtures/headless-driver.ts', import.meta.url))
const configPath = fileURLToPath(new URL(
  '../../../../examples/headless-agent/tests/fixtures/goal-domain/cordis.yml',
  import.meta.url,
))
const repoTsconfig = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))

async function jsonlFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const paths = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return jsonlFiles(path)
    return entry.isFile() && entry.name.endsWith('.jsonl') ? [path] : []
  }))
  return paths.flat()
}

describe('goal domain through a real cordis.yml and headless process', () => {
  it('persists the Loader-mounted snapshot without starting a goal round', async () => {
    let events: SessionEvent[] = []
    const { stdout, stderr } = await runLoaderSmoke({
      label: 'goal-domain',
      tempDirPrefix: 'goal-domain-e2e-',
      binScript,
      libBinScript: binScript,
      configPath,
      binArgs: [configPath, 'prove the persisted goal domain'],
      tsconfigPath: repoTsconfig,
      inspect: async (cwd) => {
        const logs = await jsonlFiles(join(cwd, '.sessions'))
        expect(logs).toHaveLength(1)
        const lines = (await readFile(logs[0] as string, 'utf8')).trimEnd().split('\n')
        events = lines.slice(1).map(line => JSON.parse(line) as SessionEvent)
      },
    })
    expect(stderr).toBe('')
    const result = JSON.parse(stdout.trimEnd().split('\n').at(-1) ?? '') as Record<string, unknown>
    expect(result).toMatchObject({
      type: 'result',
    })
    expect(result['finalResponse']).toBeTypeOf('string')
    expect(result['finalResponse']).toContain('CLI tool round trip complete')
    expect(events.filter(event => event.type === 'turn/end')).toHaveLength(1)

    const changes = events.filter(event => event.type === 'goal/change')
    expect(changes).toHaveLength(1)
    const context = changes[0]
    if (context?.type !== 'goal/change') throw new Error('expected goal change event')
    const change = decodeGoalChange(context.data)
    if (change === undefined) throw new Error('expected durable goal change')
    expect(change).toMatchObject({
      operation: 'create',
      roundsStarted: 0,
      goal: {
        revision: 1,
        objective: 'Prove the composed goal survives in the session log',
        phase: 'active',
        maxGoalRounds: 7,
      },
    })
    expect(JSON.stringify(context)).not.toContain('activation')
    // No admitted continuation round ran; the goal change itself is independent
    // from model-visible user messages.
    expect(events.filter(event => event.type === 'user/message'
      && event.data.source.kind === 'goal' && event.data.source.round > 0)).toHaveLength(0)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})

const autoResumeConfigPath = fileURLToPath(new URL(
  '../../../../examples/headless-agent/tests/fixtures/goal-auto-resume/cordis.yml',
  import.meta.url,
))

/** Persist one session whose durable goal already ran its first round. */
async function seedAutoResumeSession(cwd: string, autoResume: boolean): Promise<void> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root: join(cwd, '.sessions'), compression: 'none' })
  try {
    const goal: GoalSnapshot = {
      id: GoalId('goal-auto-resume-seed'),
      revision: 1,
      objective: 'Prove an auto-resuming goal continues after a restart',
      phase: 'active',
      maxGoalRounds: 2,
      autoResume,
    }
    const events: SessionEvent[] = [
      {
        type: 'goal/change',
        seq: 0,
        time: 10,
        data: {
          kind: 'goal/change',
          version: GOAL_CHANGE_VERSION,
          operation: 'create',
          goal,
          roundsStarted: 0,
          createdAt: 10,
          updatedAt: 10,
        },
      },
      { type: 'turn/start', seq: 1, time: 11, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 2,
        time: 12,
        data: createUserMessage({
          content: renderGoalRoundPrompt({
            ...goal,
            roundsStarted: 0,
            createdAt: 10,
            updatedAt: 10,
            activation: 'armed',
          }, 1),
          source: { kind: 'goal', goalId: goal.id, revision: goal.revision, round: 1 },
        }),
        surfaceOp: 'append',
      },
      { type: 'turn/end', seq: 3, time: 13, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    await ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: GOAL_AUTO_RESUME_SESSION,
      createdAt: 1,
      cwd,
      delegationDepth: 0,
    })
    await ctx.sessionPersistence.append(GOAL_AUTO_RESUME_SESSION, events)
  } finally {
    await ctx.fiber.dispose()
  }
}

/** Read the resumed session's durable log after the process exits. */
async function resumedEvents(cwd: string): Promise<SessionEvent[]> {
  const logs = await jsonlFiles(join(cwd, '.sessions'))
  expect(logs).toHaveLength(1)
  const lines = (await readFile(logs[0] as string, 'utf8')).trimEnd().split('\n')
  return lines.slice(1).map(line => JSON.parse(line) as SessionEvent)
}

/** Admitted continuation rounds recorded on a durable log. */
function admittedRounds(events: readonly SessionEvent[]): number[] {
  return events.flatMap(event => event.type === 'user/message'
    && event.data.source.kind === 'goal' && event.data.source.round > 0
    ? [event.data.source.round]
    : [])
}

/** Durable goal mutations recorded on a log, in order. */
function goalOperations(events: readonly SessionEvent[]): string[] {
  return events.flatMap(event => event.type === 'goal/change'
    ? [(event.data as { operation: string }).operation]
    : [])
}

describe('auto-resuming goals through a real cordis.yml and headless process', () => {
  it('continues a flagged goal after a restart without a human resume', async () => {
    let events: SessionEvent[] = []
    const { stderr } = await runLoaderSmoke({
      label: 'goal-auto-resume',
      tempDirPrefix: 'goal-auto-resume-e2e-',
      binScript,
      libBinScript: binScript,
      configPath: autoResumeConfigPath,
      binArgs: [autoResumeConfigPath, 'stand by while the goal finishes itself'],
      tsconfigPath: repoTsconfig,
      prepare: async cwd => seedAutoResumeSession(cwd, true),
      inspect: async (cwd) => { events = await resumedEvents(cwd) },
    })

    expect(stderr).toBe('')
    // The driver re-armed the goal itself, then spent the remaining round.
    expect(goalOperations(events)).toEqual(['create', 'resume', 'block'])
    expect(admittedRounds(events)).toEqual([1, 2])
    const blocked = events.filter(event => event.type === 'goal/change'
      && (event.data as { operation: string }).operation === 'block')
    const change = decodeGoalChange(blocked[0]?.data)
    if (change === undefined || change.operation === 'clear') throw new Error('expected a blocked goal snapshot')
    expect(change.goal).toMatchObject({
      phase: 'blocked',
      autoResume: true,
      blockedReason: { code: 'round-limit' },
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('leaves an unflagged goal disarmed after the same restart', async () => {
    let events: SessionEvent[] = []
    const { stderr } = await runLoaderSmoke({
      label: 'goal-auto-resume-disabled',
      tempDirPrefix: 'goal-auto-resume-off-e2e-',
      binScript,
      libBinScript: binScript,
      configPath: autoResumeConfigPath,
      binArgs: [autoResumeConfigPath, 'stand by; nothing should continue'],
      tsconfigPath: repoTsconfig,
      prepare: async cwd => seedAutoResumeSession(cwd, false),
      inspect: async (cwd) => { events = await resumedEvents(cwd) },
    })

    expect(stderr).toBe('')
    expect(goalOperations(events)).toEqual(['create'])
    expect(admittedRounds(events)).toEqual([1])
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('honors the deployment kill-switch for a flagged goal', async () => {
    let events: SessionEvent[] = []
    const { stderr } = await runLoaderSmoke({
      label: 'goal-auto-resume-kill-switch',
      tempDirPrefix: 'goal-auto-resume-off-config-e2e-',
      binScript,
      libBinScript: binScript,
      configPath: autoResumeConfigPath,
      binArgs: [autoResumeConfigPath, 'stand by; the deployment forbids auto-resume'],
      tsconfigPath: repoTsconfig,
      env: { DSH_GOAL_ALLOW_AUTO_RESUME: '0' },
      prepare: async cwd => seedAutoResumeSession(cwd, true),
      inspect: async (cwd) => { events = await resumedEvents(cwd) },
    })

    expect(stderr).toBe('')
    expect(goalOperations(events)).toEqual(['create'])
    expect(admittedRounds(events)).toEqual([1])
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
