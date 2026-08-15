# Agent Note: Permission rules and durable grants

Status: proposed

English | [中文](2026-08-14-permission-rules-and-grants.zh.md)

## Problem

The harness has no standing permission policy. `dsh-permission-presets` selects a sandbox mode and an approval policy for a session, and `dsh-user-approval` answers one request at a time, but neither can express "never run `rm -rf` in this deployment" or "stop asking me about `git status`". Every approval is one-shot: an answer given in one turn is gone by the next, and a plain tool call that no sandbox intercepts is never questioned at all. A user who wants a rule has nowhere to put it, and a deployment that wants a hard refusal has to write its own `tools/pre-execute` listener.

The two halves are related but not the same. A deployment owns *policy* — rows an operator writes once and every session inherits. A user owns *relief* — "I have seen this ask enough times; stop asking". Folding them into one editable list would let a user's convenience silently widen an operator's refusal, so the design has to keep them distinguishable at the point of decision.

## Proposal

`@deepseek-ai/dsh-permission-rules` provides `ctx.permissionRules` and enforces it on the `tools/pre-execute` waterfall.

`Config.rules` is an ordered table of `{tool, commandPrefix?, pathGlob?, action, reason?}`. A row names one tool exactly; `commandPrefix` is a literal prefix of the call's `command` argument compared after trimming and collapsing whitespace runs on both sides; `pathGlob` is a `*`/`**` glob over `path`, or `file_path` when `path` is absent. A row naming an argument the call does not carry as a string does not match, and a row naming no tool fails the load.

`evaluate(call)` folds every matching row most-restrictive-first — `deny` over `ask` over `allow` — so declaration order chooses which reason is shown and never which action applies. The listener maps `deny` to `{kind: 'deny', reason}` and `ask` to `{kind: 'ask', reason}`; an `allow` and a no-match both call `next()`. That asymmetry is the load-bearing part: on the delegating paths the plugin never grants permission, which is the same monotonicity `ToolGuard` enforces structurally, so an `allow` row cannot disarm a later listener. A returned decision still short-circuits the waterfall, as it must — a `deny` refuses the call outright, and an `ask` hands the outcome to the approval seam, which may grant a call a later listener would have refused. Ordering, not this plugin, decides that case.

Grants are the user's half. `/allow <tool> [command-prefix]` writes a `Grant` — matcher fields only, no action, no reason — into the `permission-rules` settings namespace under `grants`. A grant is consulted at exactly one point: `evaluate` relaxes its own `ask` to `allow` when a grant matches. A configured `deny` never reaches that branch, so nothing a user types can open what an operator closed, and a grant is invisible to every other listener. The same structure makes a grant inert when no `ask` row names its tool — which is the shipped empty-table state — so the command's confirmation states the condition it depends on instead of implying blanket permission.

Living in settings rather than the session log is what makes a grant durable and user-editable: it survives a restart, applies to every session the settings document serves, and can be revoked by deleting a line in a file the user already owns. It carries no credential, so no field is `role('secret')`. Without a composed settings provider the service holds no grants and `addGrant` throws rather than pretending a process-lifetime grant is durable.

The plugin ships mounted in `dsh-base` with an empty table. In that state it registers no prompt section, produces no decision, and changes no behavior.

### Why no prompt section

A refusal is the model's notification. Announcing the rule table in the system prompt would spend tokens on every request to describe a policy that matters on a small fraction of calls, and would rewrite the cached request prefix whenever a grant changed. The sandbox already teaches the same lesson the same way — the model meets the boundary when it reaches it — and the refusal text names the matched rule's `reason`, so the model learns the specific constraint rather than a general warning. The `Error: <reason>` result reaches the durable `tool/result` event through the tool registry's existing denial path, so the model-visible ⟺ logged rule holds with no new session event.

## Alternatives considered

**A three-package capability seam (Service Definition / Provider / Consumer).** Rejected: the roles do not evolve independently. The rule vocabulary, the fold, and the pre-execute listener change together, and there is no second provider in sight — a remote policy service would be a new seam over this one, not a swap of its implementation. The repository rule is to split only when roles evolve apart.

**Storing grants as session events.** Rejected: a grant that lives in one session's log does not survive into the next session, which is the exact complaint that motivates the feature. It would also make grants invisible and uneditable — a user could not see what they had allowed without replaying a log.

**Folding grants into the rule table as `allow` rows.** Rejected: under most-restrictive-wins, an `allow` loses to an `ask`, so a grant expressed that way would never suppress the ask it exists to suppress. Inverting the fold so a grant wins would also let it beat a `deny`. Keeping grants outside the fold and consulting them only in the `ask` branch is what makes "a grant can never reach a deny" true by structure rather than by ordering discipline.

**Short-circuiting on an `allow` match.** Rejected: an explicit `allow` row that returned `{kind: 'allow'}` would end the waterfall and silence every later listener — a hook, a timeout guard, a future policy plugin. An `allow` here means "these rules do not object", not "nothing may object".

**A glob dependency (`picomatch`, `minimatch`).** Rejected for now: neither is a workspace dependency today (`picomatch` reaches the tree only through vendored `hmr`), and the matcher this feature needs is `*`, `**`, and literals — about ten lines with a table-driven test. The repository prefers a maintained dependency when it genuinely deletes owned code and tests; here it would add a dependency to delete less than it costs. Adopting one later is a contained change behind `matchesGlob`.

**Parsing the command line.** Rejected: shell parsing is a large, high-risk surface (quoting, substitution, `&&`, `sh -c`) and getting it half right invites false confidence. A literal prefix is honestly a guardrail against accident, and the README says so where a user will read it.

## Acceptance criteria

- A configured `deny` refuses the call before the tool body runs, and the model-visible result names the matched rule's `reason`, or text naming the tool when the rule declares none.
- A configured `ask` routes through `ctx.approval` and runs the body only on `allowed-once`.
- An `allow` match and a no-match both delegate, and a later `tools/pre-execute` listener can still deny what these rules allowed.
- `/allow` writes a grant that survives a process restart, is readable in the settings document, and is refused loudly for an unknown or empty tool name.
- A stored grant suppresses a matching `ask` and leaves a matching `deny` untouched.
- With no rules and no grants the plugin adds no prompt text and no behavior change; a headless snapshot pins the configured-deny transcript end to end.
- Each `pathGlob` compiles to its pattern once per table — the configured rules at construction, the grants when the settings namespace commits a new array — so judging a call never builds a `RegExp`. `compileRules` is the exported pure step and `matchesCompiled` takes only its output, which is what makes "compiled once" a property of the types rather than of a call-count assertion.
- A candidate path longer than 4096 characters is a non-match decided before the pattern runs, so a model-chosen argument cannot make one `**` glob dominate the `tools/pre-execute` waterfall.

## Risks

**A literal prefix is not a security control.** `sh -c 'rm -rf /'` and `cd x && rm -rf /` defeat a `rm -rf` rule. A reader who mistakes the table for containment will over-trust it; the sandbox remains the containment mechanism, and the README's limitations section says this in the first bullet.

**Fixed argument names.** Only `command`, `path`, and `file_path` are read, so a tool that names its path argument differently can only be matched by tool name. Widening this means either a per-rule argument selector or a tool-declared policy subject; both are larger designs than v1 warrants.

**A grant is broader than the ask that produced it.** `/allow bash git` suppresses every future `ask` matching that prefix in every session, with no expiry and no listing command, and the prefix is not token-aware (`git` also selects `gitleaks`). The mitigation is that grants can only relax an `ask`, never a `deny`, and that the settings document is plain text the user can edit — but a revoke and list surface is the obvious next increment.

**Two overlapping permission layers.** A deployment now has presets, approval policy, and rules. Nothing reconciles them into one explanation for a user asking "why was this refused?", and the refusal text alone does not say which layer refused. Naming the layer in the reason, or a single `/permissions` view over all three, is deferred.
