import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { decodeGoalChange } from '@deepseek-ai/dsh-goal'
import { seedAutoResumeGoalSession } from '@deepseek-ai/dsh-goal-session-seed'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

const binScript = fileURLToPath(new URL('../../../../examples/headless-agent/tests/fixtures/headless-driver.ts', import.meta.url))
const repoTsconfig = fileURLToPath(new URL('../../../../tsconfig.json', import.meta.url))

/** Every persisted session log under one run's session root. */
async function jsonlFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const paths = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return jsonlFiles(path)
    return entry.isFile() && entry.name.endsWith('.jsonl') ? [path] : []
  }))
  return paths.flat()
}

const configPath = fileURLToPath(new URL(
  '../../../../examples/headless-agent/tests/fixtures/goal-auto-resume/cordis.yml',
  import.meta.url,
))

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

/** Every automatic re-arm audited on a log. */
function autoResumeAudits(events: readonly SessionEvent[]): SessionEvent<'goal/auto-resumed'>[] {
  return events.filter((event): event is SessionEvent<'goal/auto-resumed'> => event.type === 'goal/auto-resumed')
}

describe('auto-resuming goals through a real cordis.yml and headless process', () => {
  it('continues a flagged goal after a restart without a human resume', async () => {
    let events: SessionEvent[] = []
    const { stderr } = await runLoaderSmoke({
      label: 'goal-auto-resume',
      tempDirPrefix: 'goal-auto-resume-e2e-',
      binScript,
      libBinScript: binScript,
      configPath: configPath,
      binArgs: [configPath, 'stand by while the goal finishes itself'],
      tsconfigPath: repoTsconfig,
      prepare: async cwd => seedAutoResumeGoalSession(cwd, true),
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
    // No human resumed this session, and the log says so: exactly one audit
    // event, marked ignorable so a build that does not know the type can still
    // read the session.
    const audits = autoResumeAudits(events)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      ignorable: true,
      data: { goalId: change.goal.id, round: 2, roundsRemaining: 0 },
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('leaves an unflagged goal disarmed after the same restart', async () => {
    let events: SessionEvent[] = []
    const { stderr } = await runLoaderSmoke({
      label: 'goal-auto-resume-disabled',
      tempDirPrefix: 'goal-auto-resume-off-e2e-',
      binScript,
      libBinScript: binScript,
      configPath: configPath,
      binArgs: [configPath, 'stand by; nothing should continue'],
      tsconfigPath: repoTsconfig,
      prepare: async cwd => seedAutoResumeGoalSession(cwd, false),
      inspect: async (cwd) => { events = await resumedEvents(cwd) },
    })

    expect(stderr).toBe('')
    expect(goalOperations(events)).toEqual(['create'])
    expect(admittedRounds(events)).toEqual([1])
    expect(autoResumeAudits(events)).toEqual([])
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('honors the deployment kill-switch for a flagged goal', async () => {
    let events: SessionEvent[] = []
    const { stderr } = await runLoaderSmoke({
      label: 'goal-auto-resume-kill-switch',
      tempDirPrefix: 'goal-auto-resume-off-config-e2e-',
      binScript,
      libBinScript: binScript,
      configPath: configPath,
      binArgs: [configPath, 'stand by; the deployment forbids auto-resume'],
      tsconfigPath: repoTsconfig,
      env: { DSH_GOAL_ALLOW_AUTO_RESUME: '0' },
      prepare: async cwd => seedAutoResumeGoalSession(cwd, true),
      inspect: async (cwd) => { events = await resumedEvents(cwd) },
    })

    expect(stderr).toBe('')
    expect(goalOperations(events)).toEqual(['create'])
    expect(admittedRounds(events)).toEqual([1])
    expect(autoResumeAudits(events)).toEqual([])
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
