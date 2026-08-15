# Permission Rules

English | [中文](permission-rules.zh.md)

The standing permission policy of [dsh-permission-rules](../../packages/interaction/permission-rules) (`ctx.permissionRules`, `PermissionRuleService`): a deployment-declared table of allow/deny/ask rules plus the user's durable grants, folded most-restrictive-first and enforced on the `tools/pre-execute` waterfall described in [tools.md](tools.md). It sits beside, not inside, the two knobs [permission-presets.md](permission-presets.md) bundles — a preset selects a [sandbox mode](sandbox.md) and an [approval policy](approval.md) for a whole session, while a rule judges one call by its tool name and arguments. The [package README](../../packages/interaction/permission-rules/README.md) owns configuration examples, composition status, and limitations; the [rules-and-grants Agent Note](../../.agents/notes/proposed/feature/2026-08-14-permission-rules-and-grants.md) owns the rationale.

Source: [`packages/interaction/permission-rules/src/rules.ts`](../../packages/interaction/permission-rules/src/rules.ts)

## Matchers, rules, and grants

A matcher selects calls. Every field it declares must hold, and a matcher naming an argument the call does not carry as a string never selects it.

```ts type-equiv
/**
 * The matcher fields a configured rule and a durable grant share. Every
 * declared field must hold for the matcher to select a call, and a matcher
 * naming an argument the call does not carry never selects it.
 */
interface RuleMatcher {
  /** Exact tool name; a call for any other tool is not selected. */
  tool: string
  /**
   * Prefix of the call's `command` argument, compared after trimming and
   * collapsing whitespace runs on both sides. Only a string `command`
   * argument can satisfy it — this is a literal prefix, not shell syntax.
   */
  commandPrefix?: string
  /**
   * Glob over the call's `path` argument, or `file_path` when the call carries
   * no `path` key at all — a present but non-string `path` is the call's path
   * subject and simply fails to match, rather than falling through to
   * `file_path`. `*` spans one path segment, `**` spans any number; every
   * other character is literal and the pattern is anchored at both ends.
   */
  pathGlob?: string
}
```

Each table compiles its `pathGlob` patterns once — the configured rules when the plugin mounts, the grants when the settings namespace commits — so judging a call only runs finished patterns. A path longer than 4096 characters is a non-match decided before the pattern runs: `**` compiles to `.*`, whose cost grows superlinearly in the path length, and the path comes from model-chosen arguments on a waterfall every tool call passes through. The bound sits just above POSIX `PATH_MAX`, so no path a filesystem tool could act on reaches it.

A rule is a matcher plus the decision it contributes. A grant is a matcher and nothing else — it cannot express `deny` or `ask`, so recording one can never tighten policy.

```ts type-equiv
/** What a matching rule decides for a tool call. */
type RuleAction = 'allow' | 'deny' | 'ask'
```

```ts type-equiv
/** One configured policy row. */
interface Rule extends RuleMatcher {
  /** The decision this row contributes when it selects a call. */
  action: RuleAction
  /** The user- and model-visible sentence explaining the decision. */
  reason?: string
}
```

```ts type-equiv
/**
 * One durable user grant. A grant carries matcher fields only: it never
 * expresses `deny` or `ask`, so storing one cannot tighten policy, and it is
 * consulted solely to suppress an `ask` this plugin's own rules produced.
 */
type Grant = RuleMatcher
```

## The judged call and its decision

```ts type-equiv
/** One tool call as policy sees it. */
interface RuleCall {
  /** The registered tool name the model asked for. */
  toolName: string
  /** The call's parsed arguments, already materialized as lossless JSON. */
  args: JsonValue
}
```

```ts type-equiv
/** The decision the rules produced for one call. */
interface RuleDecision {
  /** The winning action. */
  action: RuleAction
  /** The winning rule's reason, absent when it declared none. */
  reason?: string
}
```

Every rule that selects a call contributes, and the most restrictive wins: `deny` over `ask` over `allow`. Declaration order breaks ties within one action, so it chooses which reason reaches the user and the model but never which action applies. `evaluate` then consults the stored grants at exactly one point — it relaxes its own `ask` to `allow` when a grant matches the call. A configured `deny` never reaches that branch.

The enforcing listener maps `deny` to `{kind: 'deny', reason}` and `ask` to `{kind: 'ask', reason}`, and calls `next()` for `allow` and for a call no rule selected. On the delegating paths a later `tools/pre-execute` listener or a `ToolGuard` still refuses what these rules allowed, which is the monotonicity the [tool pipeline](tools.md) relies on. A `deny` and an `ask` short-circuit the waterfall, as every decision-returning listener does; for `ask` that hands the outcome to the approval seam, which may grant a call a later listener would have refused.

## Configuration and storage

```ts type-equiv
/** The {@link PermissionRuleService} config. */
interface Config {
  /**
   * The deployment's policy table, in declaration order. Every row names a
   * tool exactly; `commandPrefix` and `pathGlob` narrow it further. An empty
   * table judges nothing.
   */
  rules?: Rule[]
}
```

Because grants are reached only from the `ask` branch, a grant whose tool is named by no `ask` row can never take effect; the `/allow` command reports that condition instead of implying blanket permission.

Grants live in the `permission-rules` [settings](settings.md) namespace, so they survive a restart, are hand-editable in the user's settings document, and are shared by every session that document serves. No field is declared `role('secret')`, because a grant carries no credential.

```ts type-equiv
/** The user-owned section of the settings document. */
interface PermissionRulesSettings {
  /** Grants the user recorded, consulted only to suppress a configured `ask`. */
  grants: Grant[]
}
```

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxpermissionrules--permissionruleservice"></a>

### `ctx.permissionRules` — `PermissionRuleService`

Owns the deployment's permission rules and the user's durable grants, and enforces both at `tools/pre-execute`. Two optional children ship over the same service: the `permission-rules` settings section (grants are stored only while a settings provider is composed) and the `/allow` command.

```ts cordis-catalog
/**
 * The effective decision for one call: the configured rules fold most
 * restrictive first, then a stored grant may relax an `ask` — and only an
 * `ask` — to `allow`. A configured `deny` is never reachable by a grant.
 * @param call - the tool call to judge.
 * @returns the decision to enforce, or undefined when no rule selects the call.
 */
evaluate(call: RuleCall): RuleDecision | undefined

/**
 * Record one durable grant. Storing a grant a user already holds changes
 * nothing.
 * @param grant - the matcher to grant.
 * @throws when no settings provider is composed, because a grant that
 * survives only until the process exits is not the promise `/allow` makes.
 */
async addGrant(grant: Grant): Promise<void>
```

Source: [`packages/interaction/permission-rules/src/index.ts:68`](../../packages/interaction/permission-rules/src/index.ts)
<!-- END GENERATED cordis-surface -->
