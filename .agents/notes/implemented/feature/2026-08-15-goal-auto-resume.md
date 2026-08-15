# Agent Note: Opt-in auto-resuming goals

Status: implemented

English | [中文](2026-08-15-goal-auto-resume.zh.md)

## Problem

A goal survives a restart as durable state but not as work. The [goal domain](2026-07-19-persisted-same-session-goal-domain.md) disarms process-local activation on every `agent/session-start` edge, so a long-horizon objective stops the moment its process ends and stays stopped until a human types a resume. That rule exists to stop a session from silently spending resources when someone merely opens it, and it is the right default. It is also the reason a goal cannot outlive an overnight restart, a crash, or a scheduled redeploy — exactly the horizons a goal is for.

The gap is authorization, not mechanism: the driver already continues an armed goal correctly. Nothing durable records that a human wanted continuation to survive a restart, so on resume there is nothing to distinguish "the human asked for a long-running job" from "the human opened an old session". Adding a persisted activation flag would erase the distinction in the other direction, since a restart would then reacquire authority the human never re-granted.

## Decision

`GoalSnapshot` gains a required durable `autoResume: boolean`, and `dsh-goal-round-driver` gains an `allowAutoResume` deployment switch. The flag records the human's standing authorization; the driver decides, once per resume edge, whether that authorization applies.

### The durable flag

`autoResume` is part of every `goal/change` snapshot, so it replays, forks, and projects like the objective and the round cap. `CreateGoalRequest.autoResume` and `EditGoalRequest.autoResume` are optional inputs; `create()` resolves an omitted value to `false` in the same explicit step that resolves `maxGoalRounds`. `edit` is the only operation permitted to replace it — `requireSameDefinition` pins it across pause, resume, complete, and block, so no phase transition can quietly grant or revoke standing authority. Both mutation paths already require `{kind:'user'}` host attestation in a runtime-root turn, so the opt-in inherits that authority rule instead of introducing another.

Adding a required field changes the payload format, so `GOAL_CHANGE_VERSION` moves to `2` and replay refuses version `1` with a named error rather than folding an incomplete snapshot. The `goal` projection's `stateVersion` moves to `5` to discard persisted caches built from the old value.

`GoalService` itself never reads the flag. It stores it, protects it, and still disarms on every session-start edge; the authority question belongs to whoever is willing to spend rounds.

### The driver decision

A resume-sourced `agent/session-start` sets one unspent `autoResumePending` bit and requests a drive pass. The decision runs in that pass rather than in the listener, because the goal domain disarms on the same edge and listener order between two independently loaded plugins is not a contract worth depending on; at idle every session-start listener has settled.

Re-arming requires all of: `allowAutoResume`, a durable `active` phase, `autoResume` set, remaining round capacity, and a session header with no `parentSession`. The driver then calls `ctx.goals.resume()` — the same verb a human resume uses — so the reactivation is an ordinary durable mutation and the log shows exactly when automatic continuation resumed. Round accounting needs no special case: `roundsStarted` already folds from admitted goal-sourced `user/message` events, so the resumed lifecycle continues counting toward the same cap.

The excluded cases are exclusions of authority, not of capability. `paused`, `blocked`, and `complete` record decisions the human has not revisited. A fork inherits the objective and its admitted rounds, so two lineages continuing under one round budget would duplicate work — the header check covers both a fresh fork and any later resume of a forked session. `startup`, `clear`, and `compact` edges open no opportunity.

### Model and human surfaces

`create_goal` gains a boolean `auto_resume`; `update_goal` gains `auto_resume` as the enum `'' | 'on' | 'off'`, valid only with `edit`. The two spellings differ deliberately. `create_goal` has no unchanged state, so a boolean reads naturally and its strict-schema `false` filler means exactly "off". `update_goal edit` is a partial replacement, where a `false` filler is indistinguishable from deliberate revocation and would silently drop a human's standing authorization — the same reason the existing arguments treat `''` and `0` as omitted. `get_goal` reports `autoResume`, and the shared policy section states that only a direct human request may set it and that a forked session never continues automatically.

`/goal auto-resume on|off` is the human path, and every rendered status carries an `Auto-resume:` line. Any input beginning with `auto-resume` is a setting, so a mistyped setting is an error rather than a new objective.

## Testing

The goal domain pins default resolution, round-trip through create and edit, preservation across every phase transition, edit-only replacement enforced by replay, decoder rejection of a missing or non-boolean flag, and refusal of version `1`. The driver's matrix runs through a real two-lifecycle sequence over `dsh-session-persistence-jsonl`: one context creates and drives a goal, persists, and disposes; a fresh context resumes and must re-arm with the flag, stay disarmed without it, stay disarmed on a forked lineage, stay disarmed under `allowAutoResume: false`, spend the remaining cap rather than resetting it, and never re-arm from `paused`, `blocked`, or `complete`. Tool coverage pins the round trip, the filler semantics, rejection outside `edit`, and refusal of both a creation opt-in and an `edit` opt-in without human attestation.

Assembled evidence is three keyless scenarios in `packages/goal/goal/tests/goal.e2e.ts`, each booting the real app bin and Loader over a seeded persisted session: a flagged goal continues and reaches its cap with no human resume, an unflagged goal stays disarmed, and the deployment kill-switch forces disarm. The ACP goal snapshots and every pinned tool-schema expectation were refreshed for the new payload field and tool arguments.

## Alternatives considered

- **Persist activation itself** — rejected for the reason the original domain rejected it: activation answers "may this process continue right now", and a restart must not silently reacquire it. `autoResume` answers a different question — whether the human pre-authorized asking it again — and the driver still has to grant activation explicitly.
- **Let the driver self-arm any active goal on resume** — rejected because it removes the human from the decision entirely and makes every reopened session a resource commitment.
- **Re-arm forked lineages too** — rejected because a fork shares the objective, revision, and round budget with its parent; two lineages continuing it duplicates work and double-spends one cap with no owner.
- **Re-arm on `compact` and `clear` edges as well** — deferred, not rejected. Compaction plausibly should preserve automatic continuation, but that is a compaction-seam question with its own failure modes, and widening the trigger here would have shipped it untested.
- **A boolean `auto_resume` on `update_goal`** — rejected because the strict-schema filler makes `false` unreadable, so a model editing an objective would silently revoke standing authority.
- **Keep `GOAL_CHANGE_VERSION` at `1` and read a missing flag as `false`** — rejected because a silent default at the replay boundary hides a truncated or foreign record, and the pre-release stance prefers rejecting old on-disk formats to carrying a compatibility path.

## Consequences

- A human can commit to a long-horizon goal once, and the objective survives restarts without re-authorization each time.
- The authority story stays legible in the log: an auto-resume is a `resume` mutation, indistinguishable in form from the human one and attributable by position to the session-start edge that produced it.
- Deployments that must never continue unattended set `allowAutoResume: false` and keep today's behavior exactly.
- Sessions written before this change no longer replay; the pre-release stance accepts that, and the failure is a named version error rather than a partially decoded goal.
- Forks remain inert by design, so splitting an auto-resuming goal is a deliberate act with a visible cost: the fork needs a human resume.

## Known limitations and deferred work

- The Typert `goal.create` and `goal.edit` remote payloads still carry objective and round cap only, so a Web client cannot set `autoResume`; the projection carries the field for display, and the goal chip is untouched.
- A `compact` or `clear` session-start still disarms an auto-resuming goal, so a goal long enough to compact needs a human resume at that boundary.
- Nothing bounds automatic continuation other than `maxGoalRounds`; token, currency, and wall-time budgets remain the independent concerns they were.
