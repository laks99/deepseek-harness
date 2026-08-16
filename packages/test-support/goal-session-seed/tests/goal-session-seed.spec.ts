import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { foldGoal } from '@deepseek-ai/dsh-goal'
import SessionStore from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { GOAL_AUTO_RESUME_SESSION, seedAutoResumeGoalSession } from '../src/index.ts'

describe('dsh-goal-session-seed', () => {
  const roots: string[] = []

  afterEach(async () => {
    await Promise.allSettled(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  })

  /** Read back the seeded log through the same persistence provider a scenario boots with. */
  async function readSeeded(cwd: string): Promise<readonly SessionEvent[]> {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(cwd, '.sessions'), compression: 'none' })
    try {
      return (await ctx.sessionPersistence.load(GOAL_AUTO_RESUME_SESSION)).events
    } finally {
      await ctx.fiber.dispose()
    }
  }

  it.each([true, false])('seeds an active goal with one spent round and autoResume %s', async (autoResume) => {
    const cwd = await mkdtemp(join(tmpdir(), 'goal-session-seed-'))
    roots.push(cwd)

    await seedAutoResumeGoalSession(cwd, autoResume)

    // The strict goal fold is the same decoder a resumed process runs, so a
    // seed it refuses would fail every consuming scenario at replay instead.
    const folded = foldGoal(await readSeeded(cwd))
    expect(folded.goal).toMatchObject({ phase: 'active', maxGoalRounds: 2, autoResume })
    expect(folded.roundsStarted).toBe(1)
  })
})
