/**
 * Shared seeder for the auto-resume scenarios. The snapshot lane and the
 * driver's keyless e2e boot the same composition against the same durable
 * starting point, so the seed has one home and cannot drift between them.
 * @module goal-auto-resume-seed
 */

import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { GOAL_CHANGE_VERSION, GoalId } from '@deepseek-ai/dsh-goal'
import type { GoalSnapshot } from '@deepseek-ai/dsh-goal'
import { renderGoalRoundPrompt } from '@deepseek-ai/dsh-goal-round-driver'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { GOAL_AUTO_RESUME_SESSION } from './resume-goal-agent.ts'

/** Durable objective the seeded goal carries. */
const OBJECTIVE = 'Prove an auto-resuming goal continues after a restart'

/**
 * Persist one session whose goal already spent its first round, leaving exactly
 * one round of capacity for the resumed process to spend on its own.
 * @param cwd - the run's isolated working directory.
 * @param autoResume - the human's durable opt-in recorded on the goal.
 * @returns after the seeded log is on disk.
 */
export async function seedAutoResumeGoalSession(cwd: string, autoResume: boolean): Promise<void> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root: join(cwd, '.sessions'), compression: 'none' })
  try {
    const goal: GoalSnapshot = {
      id: GoalId('goal-auto-resume-seed'),
      revision: 1,
      objective: OBJECTIVE,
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
          // The package's own renderer, so the seeded round satisfies the
          // driver's continuation-prompt invariant wherever it is installed.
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
