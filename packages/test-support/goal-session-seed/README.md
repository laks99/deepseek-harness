# `@deepseek-ai/dsh-goal-session-seed`

English | [中文](README.zh.md)

Writes the durable starting point the auto-resume scenarios boot over. `seedAutoResumeGoalSession(cwd, autoResume)` persists one session under `<cwd>/.sessions` whose goal is `active`, has spent round 1 of 2, and carries the given `autoResume` opt-in — so a resumed process has exactly one round of capacity left to spend on its own.

```ts
import { GOAL_AUTO_RESUME_SESSION, seedAutoResumeGoalSession } from '@deepseek-ai/dsh-goal-session-seed'

declare const cwd: string

await seedAutoResumeGoalSession(cwd, true)
// Boot an app whose cordis.yml resumes GOAL_AUTO_RESUME_SESSION.
void GOAL_AUTO_RESUME_SESSION
```

Two scenarios share it: the headless snapshot lane and `dsh-goal-round-driver`'s keyless e2e. It is a package rather than a fixture beside either one because a package must not import an example module, and a second copy of the seed would let the two scenarios diverge silently.

The round-1 prompt is rendered with `renderGoalRoundPrompt` from `dsh-goal-round-driver`, so the seeded log satisfies that package's continuation-prompt invariant wherever it is installed, and the `goal/change` payload carries the goal domain's current `GOAL_CHANGE_VERSION`. Both are load-bearing: a hand-written prompt or a stale version makes every consuming scenario fail at replay rather than at the seed.

## Model Experience

Indirectly, through `renderGoalRoundPrompt` from [`dsh-goal-round-driver`](../../goal/goal-round-driver/README.md), whose retained `<goal_round>` message is the only model-visible content the seed writes.

#### KV Cache effect

The seeded round is the resumed session's reusable prefix; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **The driver edge must stay in `tests/`** — this package imports `renderGoalRoundPrompt` from `dsh-goal-round-driver`, which devDepends on it in return. That dev/peer cycle is invisible to tsconfig references only while the driver's use stays in its tests; importing this seed from the driver's `src/` would make the cycle real and force a restructure.
- **One scenario shape** — the seed hardcodes a two-round cap, one spent round, and an `active` phase, because both consumers assert against exactly that state. Any other durable starting point belongs to its own seeder rather than to options here.
