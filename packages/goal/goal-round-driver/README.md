# @deepseek-ai/dsh-goal-round-driver

English | [中文](README.zh.md)

Same-session continuation driver for [`ctx.goals`](../goal/README.md). It turns an active, armed goal into sequential [goal rounds](../../../docs/glossary.md#goal-round) through the public `Agent` and session services; the [same-session driver Agent Note](../../../.agents/notes/implemented/feature/2026-07-19-same-session-goal-round-driver.md) owns the race and lifecycle rationale.

## Composition

```yaml
- id: goal
  name: '@deepseek-ai/dsh-goal'

- id: tool-goal
  name: '@deepseek-ai/dsh-tool-goal'

- id: goal-round-driver
  name: '@deepseek-ai/dsh-goal-round-driver'
  config:
    allowAutoResume: true
```

`allowAutoResume` is the deployment kill-switch for [auto-resume](#auto-resume); `false` restores the always-disarmed posture. `maxGoalRounds` belongs to the goal definition, while the model-facing blocked threshold belongs to [`dsh-tool-goal`](../tool-goal/README.md); duplicating either value in the driver could produce divergent policy.

## Round contract

When an exact live agent is idle with an active, armed goal and remaining capacity, the driver first checkpoints pending goal mutations, then reserves `roundsStarted + 1` for the current `{ goalId, revision }`. It queues one `<goal_round>` prompt with `GoalMessageSource`. The `agent/pre-step` listener verifies the complete claimed record and current goal both before and after downstream listeners; only an entered `user/message` increments `roundsStarted`. A reservation rejected as stale does not consume the round number.

`MessageId` identifies the reserved message through durable inbox insertion and claim; it does not identify a turn result. Human messages do not consume the goal cap. If human work enters the inbox before a reservation or joins its pending batch, automatic work yields until the agent becomes idle; a pending automatic prompt in a mixed batch is rejected and re-reserved only after that checkpoint.

The retained prompt names the JSON-quoted objective and `round/maxGoalRounds`, treats the current workspace, tool results, and durable session state as authoritative, requires evidence before completion, and tells the model to leave the goal active when work remains. Quoting preserves multiline or tag-like objective text as data. Goal lifecycle mutations still require the independent authority checks in `dsh-tool-goal`.

## Idle checkpoint

At whole-agent idle, durable goal phase and revision are authoritative. An active, armed goal with capacity reserves its next round; completion, pause, blocking, and edits suppress continuation. The driver does not classify the preceding activity by correlating the goal message with `turn/end`, so provider errors and token limits are not prompt-level goal outcomes.

## Lifecycle and durability

`goal/changed` creates a durability obligation. Before queuing work, the driver awaits `ctx.sessions.flush()` and rechecks both the goal revision and competing input after the await. A flush failure arriving through `agent/error` disarms continuation before another round can start.

Activation is never inherited when this plugin loads over an existing agent. `GoalService.disarm()` removes process-local authority without changing durable phase, revision, or history; explicit human-authorized resume records the later reactivation. The same rule applies after session resume and fork through the goal domain's `agent/session-start` handling.

<a id="auto-resume"></a>

## Auto-resume after a session resume

A goal the human flagged `autoResume` carries standing authorization to continue after the process restarts. An `agent/session-start` edge whose source is `resume` and whose intent is `interactive` opens exactly one re-arm opportunity, spent at the next idle drive pass so that every session-start listener — including the goal domain's own disarm — has already settled. The driver re-arms only when `allowAutoResume` is on, the durable goal is `active` with `autoResume` set and remaining capacity, and the session header carries no `parentSession`. Re-arming commits an ordinary `resume` mutation, so the reactivation is reconstructable from the log exactly like a human resume, and the round cap keeps counting from the durable `roundsStarted` rather than restarting.

Because that mutation is indistinguishable in form from the human one, each successful re-arm also appends one log-only `goal/auto-resumed` audit event naming the goal, the revision the automatic `resume` wrote, the round it authorizes, and the rounds left inside the cap. It is `ignorable`, so a build that does not know the type still reads the session. A human resume, a maintenance resume, a forked lineage, and every refused or failed re-arm append nothing, so the presence of the event is what tells a reader nobody asked for this continuation.

`intent` separates a human who means to work in a session from a caller that only needed a live agent. A Host that renames a session, reads its model catalog, changes its model, or swaps its agent preset resumes it as `maintenance`; touching an archived session that way must not start spending model rounds. Deliberate resume paths keep the `interactive` default: the legacy `/api` prompt path's `ensureSession`, an ordinary Remote session lookup, and a configured agent remounted from `resumeSessionId`. The intent is process-local and never logged: the queued round is itself a durable event, so replay stays coherent without recording why the process resumed.

Everything outside that one case stays disarmed and needs a human. `paused`, `blocked`, and `complete` goals never re-arm, because their durable phase already records a decision the human has not revisited. A forked lineage never re-arms even with the flag set: the fork inherits the objective and its admitted rounds, so two lineages continuing one goal would duplicate work under one round budget. A `startup` session-start opens no opportunity either; `clear` and `compact` are declared `SessionStartSource` members that no producer emits today, so they would open none if one appeared. The driver never sets `autoResume` itself; only a human-attested create or edit through [`dsh-tool-goal`](../tool-goal/README.md) or `/goal` does.

Cancellation removes pending inbox work or leaves an agent-wide aborted state. At the next idle checkpoint the driver pauses a goal with a reserved or admitted attempt so cancellation cannot auto-restart it; cancellation unrelated to a goal attempt only disarms process-local continuation. If the pause mutation fails, the driver falls back to disarming. Plugin teardown closes admission, disarms every live goal, cancels active work with the `parent` cause, and awaits the driver plus agent quiescence while its event fence remains installed.

## Model Experience

### Goal-round prompt

#### What the model sees

Each admitted round is one retained user-role `<goal_round>` block naming the full objective and positive round number. Earlier human messages, goal-state snapshots, assistant output, and tool records remain in the same session history.

#### Token effect

One fixed instruction block plus the objective is added per admitted round. Later requests resend retained rounds until compaction shadows them; no fresh agent or copied conversation prefix is created.

#### KV Cache effect

Append-only within an epoch: each admitted round extends the existing conversation after its reusable prefix. Compaction may replace the derived-history suffix and move the reusable boundary.

## Known Limitations and Deferred Work

- **No independent evaluator** — the model-facing goal policy decides when evidence is sufficient for completion and whether a blocker is semantically unchanged; evaluator-backed certification remains deferred.
- **Same-session execution only** — this package deliberately does not spawn a fresh agent, fork a session prefix, or implement Ralph-style independent attempts; that workflow belongs to its own plugin layer.
- **Accepted-queue unload race** — Cordis plugin unload is asynchronous. A goal prompt already accepted by the agent inbox can begin and consume its round before unload starts; teardown then cancels the request, disarms the goal, and awaits quiescence. No later round starts.
- **Round cap, not resource budget** — token, currency, time, and provider quota policies remain independent. Their session events are not attributed to the goal message or mapped into goal blocker codes.
- **No abnormal auto-retry** — transient provider and persistence failures require a later human-authorized resume rather than an implicit retry policy.
- **Auto-resume covers interactive resume only** — `clear` and `compact` are declared session-start sources with no producer today, so nothing exercises them; if a compaction boundary ever republishes a session, whether it should preserve automatic continuation is an open question that belongs with the compaction seam.
- **No cross-process lock on a resumed goal** — two processes that resume the same persisted session both re-arm and both queue rounds, duplicating work against one round budget. This is the hazard the fork rule already refuses by lineage; the resume path has no equivalent fence because nothing in the harness owns cross-process session ownership yet.
- **A headless stream shows neither goal edge of an auto-resumed run** — the automatic re-arm commits before the stream subscribes and the terminal cap block commits after the last result, so a goal-driven headless run emits no `goal/change` frame for either. The session log carries both, so nothing is durably lost; widening the stream window to cover them is recorded follow-up work.
- **An unattended round fails closed on an approval-gated tool and still spends the round** — no human is present to answer the escalation, so the call is denied and the round is consumed anyway. `maxGoalRounds` is the only bound on that spend. The automatic judge in [`dsh-approval-auto`](../../interaction/approval-auto/README.md) can answer instead, and ships disabled.
