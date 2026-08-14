# 权限规则

[English](permission-rules.md) | 中文

[dsh-permission-rules](../../packages/interaction/permission-rules)（`ctx.permissionRules`、`PermissionRuleService`）提供的常驻权限策略：一张由部署方声明的 allow／deny／ask 规则表，加上用户的持久授权，以最严格者优先折叠，并在 [tools.md](tools.md) 描述的 `tools/pre-execute` waterfall（瀑布式事件）上执行。它位于 [permission-presets.md](permission-presets.md) 所组合的两个调节项之旁，而非其内部——预设为整个会话选择[沙箱模式](sandbox.md)与[审批策略](approval.md)，而规则按工具名与参数判定单次调用。[包 README](../../packages/interaction/permission-rules/README.md) 拥有配置示例、组合状态与限制；[规则与授权 Agent Note](../../.agents/notes/proposed/feature/2026-08-14-permission-rules-and-grants.md) 拥有理由。

来源：[`packages/interaction/permission-rules/src/rules.ts`](../../packages/interaction/permission-rules/src/rules.ts)

## 匹配器、规则与授权

匹配器负责选中调用。它声明的每个字段都必须成立；若匹配器命名的参数在该调用中并非字符串，则它永不选中该调用。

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

每张表的 `pathGlob` 模式只编译一次——配置规则在插件挂载时编译，授权在 settings 命名空间提交时编译——因此判定一次调用只运行已编译好的模式。长度超过 4096 个字符的路径在模式运行之前就判为不匹配：`**` 会编译为 `.*`，其开销随路径长度超线性增长，而路径来自模型选择的参数，且每一次工具调用都要经过这条 waterfall。该上界略高于 POSIX `PATH_MAX`，因此文件系统工具真正能操作的路径都不会触及。

规则是匹配器加上它贡献的判定。授权只是匹配器本身——它无法表达 `deny` 或 `ask`，因此记录一条授权绝不可能收紧策略。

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

## 被判定的调用及其判定结果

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

每一条选中该调用的规则都会参与判定，最严格者胜出：`deny` 胜过 `ask`，`ask` 胜过 `allow`。声明顺序只在同一 action 内部决定平局，因此它选择哪一条 reason 会到达用户和模型，而绝不决定生效的是哪个 action。随后 `evaluate` 只在唯一一处查阅已存储的授权——当授权匹配该调用时，把它自己的 `ask` 放宽为 `allow`。已配置的 `deny` 永远到不了那个分支。

执行监听器把 `deny` 映射为 `{kind: 'deny', reason}`，把 `ask` 映射为 `{kind: 'ask', reason}`，并对 `allow` 以及未被任何规则选中的调用调用 `next()`。在委派路径上，后续的 `tools/pre-execute` 监听器或 `ToolGuard` 仍能拒绝这些规则已放行的调用，而这正是[工具流水线](tools.md)所依赖的单调性。`deny` 与 `ask` 会短路整条 waterfall，正如每个返回判定的监听器一样；对 `ask` 而言，这把结果交给了审批 seam，而它可能放行一次后续监听器本会拒绝的调用。

## 配置与存储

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

由于只有 `ask` 分支才会触及授权，因此没有任何 `ask` 行命名其工具的授权永远不会生效；`/allow` 命令会报告这一条件，而不是暗示已获得全面许可。

授权存放在 `permission-rules` [settings](settings.md) namespace 中，因此它们能在重启后存续，可在用户的 settings 文档中手工编辑，并由该文档服务的每个会话共享。没有任何字段声明为 `role('secret')`，因为授权不携带凭据。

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
