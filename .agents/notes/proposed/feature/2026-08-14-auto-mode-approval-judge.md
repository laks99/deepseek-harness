# Agent Note: Auto-mode approval judge

Status: proposed

English | [中文](2026-08-14-auto-mode-approval-judge.zh.md)

## Problem

`dsh-permission-rules` gives a deployment a way to say "ask me about this", and `dsh-user-approval` routes that ask to a human. Both assume a human is there. In an unattended run — a headless task, a scheduled job, an automation client with no approval channel — an `ask` is not a question, it is a refusal: the tool registry degrades an unanswered ask to a deny. The operator's only escape today is to widen the rule table until nothing asks, which trades a narrow interruption for a permanent loss of policy.

What is missing is a third answerer between "a human decides" and "nobody decides": something that can dispose of the routine escalations — a read-shaped call, a scoped edit inside the workspace — and hand the genuinely ambiguous ones to the human anyway. The failure mode to avoid is obvious and asymmetric: a wrong `allow` runs an operation the deployment wanted reviewed, while a wrong `defer` costs one prompt.

## Proposal

`@deepseek-ai/dsh-approval-auto` registers one `tools/pre-execute` listener that delegates through `next()` FIRST and inspects the decision that comes back. If it is not `ask`, it is returned untouched. If it is `ask`, one auxiliary `ctx.llm.stream()` call with `purpose: 'approval-review'` decides.

The placement is the whole design. Reviewing the DOWNSTREAM decision rather than the raw call means the judge never sees a call the composed policy was already content to allow, so it cannot widen permission — it can only resolve an escalation the pipeline itself raised, or return it. `allow` becomes `{kind: 'allow'}`, `deny` becomes `{kind: 'deny', reason}` carrying the judge's own sentence, and every other outcome returns the caller's original `ask` object unchanged: a `defer` verdict, a reply that is not exactly one JSON object naming a known verdict and a non-empty reason, a timeout, a cancellation, a non-`stop` finish, a call with no agent, a composition with no LLM service, and a session with no route. There is no path on which a failure grants permission.

Because listeners run in registration order and the judge reviews what its own `next()` returns, the plugin must register before the plugins whose asks it reviews. The `dsh-base` patch places its row directly above `permission-rules`, and both the row comment and the README state the constraint, because the failure it prevents is silent: mounted after, the judge reviews nothing and every escalation goes to the human as before.

The verdict protocol is deliberately narrow. The system prompt demands exactly one JSON object; the parser accepts exactly that, requires a known verdict and a non-empty reason, and maps everything else to `defer`. A conservative rubric reserves `allow` for calls whose effect is readable off the arguments, names the destructive and exfiltrating shapes for `deny`, and sends everything else — explicitly including any call whose arguments were elided — to `defer`. The prompt carries the tool name, the escalation reason the human would have seen, the working directory, the sandbox mode, and the arguments JSON bounded to 4096 bytes with an explicit head/tail elision marker.

Auto mode is opt-in (`enabled: false`) and, while disabled, registers no listener at all — the row costs one boolean at load and nothing per call. The LLM seam is consumed with `ctx.get('llm')` at call time rather than injected, so the package mounts and no-ops in an LLM-less composition instead of failing it.

### Why an audit event rather than a prompt line

The judged outcome is already model-visible through the path it produces: the tool executes, or its result carries the refusal. Adding prompt text would spend tokens on every request to describe a decision that happens on a small fraction of calls. What the model's transcript cannot show is *why* a call ran unattended, so the durable trace is one log-only `approval/auto-review` event per reviewed call, carrying the tool, the verdict, the reason, and the route. Failed, cancelled, and unparseable reviews are recorded as `defer` with the cause in `reason` — an operator reading the log must be able to tell a judge that chose to escalate from a judge that could not answer, even though the two behave identically.

The event is the first producer of the envelope's `ignorable` marker, so `Session.append` gains the `LogIntent` parameter the session-log-version-mechanism note anticipated: a non-surface event may now be marked ignorable, which is exactly right for a record whose loss cannot change how the rest of the log reconstructs.

## Alternatives considered

**Registering after permission-rules and judging the raw call.** Rejected: a listener that decides before the rules run would have to reproduce the deployment's policy to know what needed reviewing, and a mistaken `allow` would then pre-empt a rule's `deny`. Reviewing the downstream decision makes "the judge cannot widen permission" structural rather than a property of the prompt.

**Answering through `ctx.approval` as an approval provider.** Rejected for v1: the approval seam also carries sandbox-escalation requests from the bash and fs retry protocol, which are a different question ("re-run this with more privilege?") asked with different evidence. Attaching a judge there would silently review those too. Scoping to `tools/pre-execute` keeps the reviewed set exactly the set the README describes, and the limitation is stated rather than papered over.

**Treating a malformed reply as a deny.** Rejected: it fails safe against execution but not against the user, who then sees a refusal nobody decided. `defer` is the honest outcome — the judge did not answer, so the human answers — and it keeps every failure mode identical to not having the plugin.

**Making the review route mandatory.** Rejected: requiring `provider`/`model` would make the plugin unmountable in the common case where the deployment is happy to reuse the session's route. Inheriting the session's last-logged route is the same fallback `compaction-basic` uses, and configuring a small model is the obvious cost optimization rather than a precondition.

**A configurable argument budget.** Rejected: 4096 bytes is a property of the judge's own prompt, not a deployment-varying choice, and the elision is never silent — the instruction tells the judge to defer whenever the marker appears, so the bound cannot turn a `defer` into an `allow` behind an operator's back.

## Acceptance criteria

- An `allow` verdict runs the tool body; a `deny` verdict refuses it and the model-visible result carries the judge's reason, not the escalation reason.
- A `defer` verdict, malformed output, an unknown verdict, a truncated reply, a timeout, a cancellation, an absent LLM service, an absent route, and an agent-less call each return the original ask unchanged.
- Disabled, the plugin registers no listener, makes no model call, and appends no event.
- Exactly one `approval/auto-review` event per reviewed call, including deferrals, each marked `ignorable`.
- Mounted before `permission-rules`, the judge reviews the rule's ask; mounted after, it does not — pinned by a composition test.
- A keyless headless snapshot pins the end-to-end transcript: one reviewed-allow write that lands and one reviewed-deny write that does not.
- A reason cut at the 200-unit bound cuts between code points, so neither the model-visible refusal nor the audit field can carry half a surrogate pair.
- The invariant companion reads every `approval/auto-review` field as `unknown`: a record another build wrote without a `reason` fails as this package's named invariant rather than as a TypeError.

## Risks

**The judge is a model, and models are wrong.** A wrong `allow` runs an operation a human would have refused. The mitigations are structural rather than prompt-based: the judge only ever resolves an escalation the pipeline raised, a configured `deny` never reaches it, the sandbox still confines whatever runs, and auto mode is off unless a deployment turns it on. The rubric's bias toward `defer` is the remaining lever, and it is only a bias.

**Arguments reach the review route verbatim.** A secret in a tool call is quoted into the review prompt. When the review route is the session's own route this changes nothing, but a deployment that points the judge at a different provider widens where that data goes. Redaction is not implemented and is named in the README's limitations.

**Prompt injection through tool arguments.** The reviewed arguments are attacker-influenced text placed in a prompt whose answer is a permission decision. The parser's strictness bounds the damage — an injected reply must still be exactly one JSON object with a known verdict — but a sufficiently persuasive argument string could produce an `allow`. Framing the arguments as JSON and keeping the instruction in the system slot are partial mitigations, not proofs.

**One extra request per escalation.** Latency and cost scale with how often the deployment asks. A rule table that asks about everything turns every call into two model requests; the pressure valve is the rule table, not this plugin.
