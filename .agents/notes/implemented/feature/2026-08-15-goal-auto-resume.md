# Agent Note: Opt-in auto-resuming goals

Status: implemented

English | [中文](2026-08-15-goal-auto-resume.zh.md)

## Problem

A goal survives a restart as durable state but not as work. The [goal domain](2026-07-19-persisted-same-session-goal-domain.md) disarms process-local activation on every `agent/session-start` edge, so a long-horizon objective stops the moment its process ends and stays stopped until a human types a resume. That rule exists to stop a session from silently spending resources when someone merely opens it, and it is the right default. It is also the reason a goal cannot outlive an overnight restart, a crash, or a scheduled redeploy — exactly the horizons a goal is for.

The gap is authorization, not mechanism: the driver already continues an armed goal correctly. Nothing durable records that a human wanted continuation to survive a restart, so on resume there is nothing to distinguish "the human asked for a long-running job" from "the human opened an old session". Adding a persisted activation flag would erase the distinction in the other direction, since a restart would then reacquire authority the human never re-granted.

## Decision

`GoalSnapshot` gains a required durable `autoResume: boolean`, and `dsh-goal-round-driver` gains an `allowAutoResume` deployment switch. The flag records the human's standing authorization; the driver decides, once per resume edge, whether that authorization applies.

### The durable flag

`autoResume` is part of every `goal/change` snapshot, so it replays, forks, and projects like the objective and the round cap. `CreateGoalRequest.autoResume` and `EditGoalRequest.autoResume` are optional inputs; `create()` resolves an omitted value to `false` in the same explicit step that resolves `maxGoalRounds`. `edit` is the only operation permitted to replace it — `requireSameDefinition` pins it across pause, resume, complete, and block, so no phase transition can quietly grant or revoke standing authority. The model- and human-facing mutation paths already require `{kind:'user'}` host attestation in a runtime-root turn, so the opt-in inherits that authority rule instead of introducing another.

The wire is a different boundary and gets a different type. `RemoteCreateGoalRequest` and `RemoteEditGoalRequest` are the Remote-face payloads and carry no `autoResume`, and `remoteExportCreate` / `remoteExportEdit` delegate to the full-typed internal methods — the pattern `remoteExportCreate` already established. Excluding the field at the generated codec is the enforcement: an RPC caller has no host-attested human turn to grant standing authority with, and a codec that cannot represent the field cannot be talked past by a later verb that forgets to check. Same-process callers stay TypeScript-trusted with the full request types.

Adding a required field changes the payload format, so `GOAL_CHANGE_VERSION` moves to `2` and replay refuses version `1` with a named error rather than folding an incomplete snapshot. The `goal` projection's `stateVersion` moves to `5` to discard persisted caches built from the old value.

`GoalService` itself never reads the flag. It stores it, protects it, and still disarms on every session-start edge; the authority question belongs to whoever is willing to spend rounds.

### The driver decision

A resume-sourced `agent/session-start` whose intent is `interactive` sets one unspent `autoResumePending` bit and requests a drive pass. The decision runs in that pass rather than in the listener, because the goal domain disarms on the same edge and listener order between two independently loaded plugins is not a contract worth depending on; at idle every session-start listener has settled. The bit is spent at that first quiescent pass whatever it finds, so a resume edge cannot re-arm a goal some later human action created.

`intent` is new on `ResumeAgentOptions` and on the `agent/session-start` payload, because "a session was resumed" turned out not to mean "a human means to work here". The Host's shared `agentFor` cold-resumes a session for `session.rename`, `session.models`, `session.selectModel`, and the agent-preset swap; without an intent, renaming an archived session would silently start spending model rounds — the exact hazard the disarm rule exists for. Those four call sites pass `maintenance`; every other caller keeps the `interactive` default, including the legacy `/api` prompt path's `ensureSession`, an ordinary Remote session lookup, and a configured agent remounted from `resumeSessionId`. It is deliberately process-local and carries no session event: the round it authorizes is itself durable, so replay reconstructs what happened without also recording why the process started. A concurrent caller joins an in-flight resume rather than starting a second one, so a maintenance caller can only narrow what a lifecycle policy does, never widen it.

Re-arming requires all of: `allowAutoResume`, a durable `active` phase, `autoResume` set, remaining round capacity, and a session header with no `parentSession`. The driver then calls `ctx.goals.resume()` — the same verb a human resume uses — so the reactivation is an ordinary durable mutation and the log shows exactly when automatic continuation resumed. Round accounting needs no special case: `roundsStarted` already folds from admitted goal-sourced `user/message` events, so the resumed lifecycle continues counting toward the same cap. Because that mutation is formally identical to the human one, the driver also appends a log-only `goal/auto-resumed` audit event — `{ goalId, revision, round, roundsRemaining }`, marked `ignorable` — exactly once per successful re-arm, and nothing at all on a human resume, a maintenance resume, a forked lineage, or any refused or failed re-arm. That event is the only thing in the log that says nobody asked.

The excluded cases are exclusions of authority, not of capability. `paused`, `blocked`, and `complete` record decisions the human has not revisited. A fork inherits the objective and its admitted rounds, so two lineages continuing under one round budget would duplicate work — the header check covers both a fresh fork and any later resume of a forked session. A `startup` edge opens no opportunity; `clear` and `compact` are declared `SessionStartSource` members with no producer in the tree today, so they open none either.

### Model and human surfaces

`create_goal` gains a boolean `auto_resume`; `update_goal` gains `auto_resume` as the enum `'' | 'on' | 'off'`, valid only with `edit`. The two spellings differ deliberately. `create_goal` has no unchanged state, so a boolean reads naturally and its strict-schema `false` filler means exactly "off". `update_goal edit` is a partial replacement, where a `false` filler is indistinguishable from deliberate revocation and would silently drop a human's standing authorization — the same reason the existing arguments treat `''` and `0` as omitted. `get_goal` reports `autoResume`, and the shared policy section states that only a direct human request may set it and that a forked session never continues automatically.

`/goal auto-resume on|off` is the human path, and every rendered status carries an `Auto-resume:` line. Any input beginning with `auto-resume` is a setting, so a mistyped setting is an error rather than a new objective.

## Testing

The goal domain pins default resolution, round-trip through create and edit, preservation across every phase transition, edit-only replacement enforced by replay, decoder rejection of a missing or non-boolean flag, and refusal of version `1`. The driver's matrix runs through a real two-lifecycle sequence over `dsh-session-persistence-jsonl`: one context creates and drives a goal, persists, and disposes; a fresh context resumes and must re-arm with the flag, stay disarmed without it, stay disarmed on a forked lineage, stay disarmed under `allowAutoResume: false`, spend the remaining cap rather than resetting it, and never re-arm from `paused`, `blocked`, or `complete`. Tool coverage pins the round trip, the filler semantics, rejection outside `edit`, and refusal of both a creation opt-in and an `edit` opt-in without human attestation. Both wires are pinned against the field: the built-artifact Remote chain smuggles `autoResume: true` through real HTTP on `goals/create` and `goals/edit` and asserts the durable goal stays `false`, and the legacy `/api` schema test asserts the parsed payload has no such property. The apiproxy cold-resume test asserts `sessions.rename` resumes with `maintenance` while an ordinary Remote lookup resumes with `interactive`, and the driver stays disarmed on a maintenance resume. The audit event is pinned both ways: exactly one `goal/auto-resumed` after the automatic re-arm and never after the human `resume` that seeded the same log, and none at all on the unflagged, forked, maintenance, kill-switch, failed-mutation, and paused/blocked/complete rows.

Assembled evidence is three keyless scenarios in `packages/goal/goal-round-driver/tests/goal-auto-resume.e2e.ts`, each booting the real app bin and Loader over a session seeded by `@deepseek-ai/dsh-goal-session-seed` (one home shared with the headless snapshot lane, because a package must not import an example module): a flagged goal continues and reaches its cap with no human resume and exactly one audit event, an unflagged goal stays disarmed with none, and the deployment kill-switch forces disarm. The ACP goal snapshots and every pinned tool-schema expectation were refreshed for the new payload field and tool arguments.

## Alternatives considered

- **Persist activation itself** — rejected for the reason the original domain rejected it: activation answers "may this process continue right now", and a restart must not silently reacquire it. `autoResume` answers a different question — whether the human pre-authorized asking it again — and the driver still has to grant activation explicitly.
- **Let the driver self-arm any active goal on resume** — rejected because it removes the human from the decision entirely and makes every reopened session a resource commitment.
- **Re-arm forked lineages too** — rejected because a fork shares the objective, revision, and round budget with its parent; two lineages continuing it duplicates work and double-spends one cap with no owner.
- **Re-arm on `compact` and `clear` edges as well** — deferred, not rejected. Neither source has a producer today, so if one ever appears, whether it should preserve automatic continuation is a compaction-seam question with its own failure modes; widening the trigger here would have shipped an untested answer to a question nothing yet asks.
- **A boolean `auto_resume` on `update_goal`** — rejected because the strict-schema filler makes `false` unreadable, so a model editing an objective would silently revoke standing authority.
- **Reuse `CreateGoalRequest` on the Remote face and check attestation inside the verb** — rejected because the check would live where a later verb can forget it, while a Remote-face type that cannot express the field makes the codec itself the fence.
- **Log the resume intent as a session event** — rejected; the audit belongs on the decision, not on the input. The intent is process-local input that authorizes nothing by itself and is consumed by the driver that read it, while the re-arm it produces writes a `resume` mutation a human resume could equally have written — so that one carries `goal/auto-resumed`. This is `dsh-approval-auto`'s split, which logs the verdict rather than the prompt that produced it, and both halves hold for one reason: replay needs what changed the session, not why the process started.
- **Keep `GOAL_CHANGE_VERSION` at `1` and read a missing flag as `false`** — rejected because a silent default at the replay boundary hides a truncated or foreign record, and the pre-release stance prefers rejecting old on-disk formats to carrying a compatibility path.

## Consequences

- A human can commit to a long-horizon goal once, and the objective survives restarts without re-authorization each time.
- The authority story stays legible in the log: an auto-resume is a `resume` mutation, indistinguishable in form from the human one and attributable by position to the session-start edge that produced it.
- Deployments that must never continue unattended set `allowAutoResume: false` and keep today's behavior exactly.
- Sessions written before this change no longer replay; the pre-release stance accepts that, and the failure is a named version error rather than a partially decoded goal.
- Forks remain inert by design, so splitting an auto-resuming goal is a deliberate act with a visible cost: the fork needs a human resume.

## Known limitations and deferred work

- No wire can set `autoResume` — neither the generated Typert codec nor the legacy `/api` schema carries the field, so a Web client cannot grant standing authority. The projection carries it for display, and the goal chip is untouched. Adding a remote path would need a wire-level human-attestation story that does not exist yet.
- Two processes resuming the same persisted session both re-arm and both queue rounds, duplicating work against one round budget. This is the same class the fork rule refuses by lineage; the resume path has no equivalent fence because nothing owns cross-process session ownership yet.
- `clear` and `compact` session-start sources have no producer today, so nothing exercises them. If a compaction boundary ever republishes a session, whether it should preserve automatic continuation is a compaction-seam question.
- Nothing bounds automatic continuation other than `maxGoalRounds`; token, currency, and wall-time budgets remain the independent concerns they were.
