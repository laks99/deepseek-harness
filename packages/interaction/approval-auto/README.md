# @deepseek-ai/dsh-approval-auto

English | [中文](README.zh.md)

Auto mode: an opt-in LLM review of permission escalations. The plugin joins the `tools/pre-execute` waterfall, delegates through `next()` first, and acts only when the pipeline below it resolved to `ask` — the point where a human would otherwise be interrupted. One auxiliary model call then decides: `allow` runs the call, `deny` refuses it with the judge's own sentence, and everything else returns the original `ask` untouched. The judge resolves escalations the pipeline already raised; it never creates permission the pipeline was not already prepared to grant. Decision record: [the auto-mode approval judge Agent Note](../../../.agents/notes/proposed/feature/2026-08-14-auto-mode-approval-judge.md).

Shipped in `dsh-base` with `enabled: false`. Disabled, `apply` registers no listener at all, so a composition that carries the row pays nothing.

## Config

```yaml
- id: approval-auto
  name: '@deepseek-ai/dsh-approval-auto'
  config:
    enabled: true          # default false; auto mode is opt-in
    provider: deepseek     # optional review route; must be paired with `model`
    model: deepseek-chat   # default: the session's own last-logged route
    maxOutputTokens: 512   # default; caps one review reply
    timeoutMs: 20000       # default; end-to-end deadline for one review
```

Configuration is validated at load even while disabled, so a half-specified route or an out-of-range limit fails immediately rather than the first time someone flips `enabled`. There is no settings section: auto mode is a deployment decision made in `cordis.yml`, not a per-user toggle.

## Composition order

`tools/pre-execute` listeners run in registration order, and this plugin reviews whatever its own `next()` returns. It therefore has to register BEFORE any plugin whose `ask` it should review — the `dsh-base` patch places its row directly above `permission-rules` for exactly that reason. Mounted after, its `next()` reaches only the registry's default `allow`, and every rule escalation goes to the human unreviewed.

That order also decides what happens further down: a rule's `ask` short-circuits the waterfall, so any later `tools/pre-execute` gate is skipped for that call, and the call still runs when this judge or the human allows it. Register a gate that must judge every call ahead of `permission-rules`.

## Fail-safe rules

The judge only ever narrows or preserves the pending decision. Each of these returns the caller's original `ask`, unchanged and unannotated, so the composed approval seam decides exactly as it would have without the plugin: a `defer` verdict; a reply that is not exactly one JSON object naming a known verdict and a non-empty reason; a review that timed out or was cancelled; a truncated or otherwise non-`stop` reply; a call with no agent to audit to; a composition with no LLM service; and a session with no route to dispatch through.

## Audit

Every review the judge actually ran appends one `approval/auto-review` event carrying the tool name, the verdict, the reason, and the route used. A failed, cancelled, or unparseable review is recorded as `defer` with the cause in `reason`, so the log distinguishes "the judge chose to escalate" from "the judge could not decide" while both behave identically. The event is log-only and `ignorable`, and it is the whole durable trace: the judge injects no prompt text and no message of its own.

## Model Experience

### Reviewed escalation outcome

#### What the model sees

No tool, no schema, and no prompt text is added — the review is a background call the model never participates in. What changes is the result of an escalated call: an allowed one returns its ordinary tool result, and a denied one returns `Error: <the judge's reason>` through the registry's existing refusal path, in place of the escalation reason a human refusal would have carried. Only `tools/pre-execute` escalations change: sandbox-escalation approvals from the bash and fs retry protocol go through `ctx.approval` directly, are never reviewed, and still reach the human exactly as before.

#### Token effect

One auxiliary request per reviewed call, bounded by `maxOutputTokens`; its prompt carries the tool name, the escalation reason, the working directory, the sandbox mode, and the call arguments capped at 4096 bytes with an explicit elision marker. None of it enters the conversation, so the model's own history grows by nothing beyond the refusal sentence a denial already produces.

#### KV Cache effect

None. The review is a separate request with its own system prompt and single message; it neither reads nor extends the conversation's prefix, so no existing KV-cache entry is invalidated.

## Known Limitations and Deferred Work

- **Pre-execute escalations only** — sandbox-escalation approvals from the bash and fs retry protocol go through `ctx.approval` directly and never enter this waterfall, so they still reach the human. Reviewing them needs a seam this plugin does not have.
- **No settings section and no UI toggle** — auto mode is `cordis.yml`-only in v1; a user cannot turn it on or off from a running client.
- **The judge shares the session's route by default** — with no `provider`/`model` configured, reviews run on the same model as the conversation, which is usually larger and costlier than a review needs.
- **Arguments are not redacted** — the review prompt quotes the call arguments verbatim, so a secret in a tool call reaches the review route exactly as it would reach the conversation route.
- **No per-tool policy** — every escalation is reviewed by the same instruction; a deployment cannot exempt one tool or give another a stricter rubric.
- **Verdicts are not cached** — an identical call escalating twice is reviewed twice; a grant that persists belongs to `permission-rules`, not here.
