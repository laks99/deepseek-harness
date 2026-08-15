/** Test-only Loader plugin that resumes the seeded auto-resume goal session. */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'

export const name = 'resume-goal-agent'
export const inject = ['agents', 'agentLoop', 'sessionPersistence']

/** The session id the test seeds before the process starts. */
export const GOAL_AUTO_RESUME_SESSION = 'goal-auto-resume' as SessionId

/**
 * Resume the seeded session and bind its handle to this fixture's lifetime.
 * @param ctx - settled agent and persistence services from the Loader tree.
 * @returns after the resumed agent is published.
 */
export async function apply(ctx: Context): Promise<void> {
  const handle = await ctx.agents.resume({
    resumeSessionId: GOAL_AUTO_RESUME_SESSION,
    agentOptions: { provider: 'cli-mock', model: 'cli-mock' },
  })
  ctx.effect(() => () => handle.dispose(), 'resume-goal-agent.handle')
}
