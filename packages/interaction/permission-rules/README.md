# @deepseek-ai/dsh-permission-rules

English | [中文](README.zh.md)

Standing permission policy over tool calls through `ctx.permissionRules` ([`PermissionRuleService`](src/index.ts)). A deployment declares allow/deny/ask rules in `cordis.yml`; a user records durable grants through `/allow`. Every call is judged at the `tools/pre-execute` waterfall, which is where the [preset](../permission-presets/README.md) layer's sandbox mode and approval policy already meet a call — this package adds the per-call table those two knobs cannot express.

With no rules configured and no grants stored the plugin registers no prompt section, produces no decision, and changes no tool call's outcome. Its one visible trace is `/allow` in the command list; in that state the grants it records stay inert, and the command says so. That is the shipped default in [`dsh-base`](../../bundle/base/cordis.patch.yml).

## Rules

`Config.rules` is an ordered table. Each row names one tool exactly and may narrow it further:

```yaml
- id: permission-rules
  name: '@deepseek-ai/dsh-permission-rules'
  config:
    rules:
      - tool: bash
        commandPrefix: rm -rf
        action: deny
        reason: destructive recursive deletes are refused in this deployment
      - tool: bash
        commandPrefix: git push
        action: ask
      - tool: write
        pathGlob: '**/*.env'
        action: deny
```

`commandPrefix` is a literal prefix of the call's `command` argument, compared after trimming and collapsing whitespace runs on both sides, so `git push` selects `git   push --force`. `pathGlob` is matched against the call's `path` argument, or `file_path` when the call carries no `path` key at all: `*` spans one path segment, `**` spans any number, a globstar segment also matches zero segments, and every other character is literal with the pattern anchored at both ends. Key presence, not value type, chooses the subject, so a present but non-string `path` fails to match rather than falling through to `file_path`. A row that names an argument the call does not carry as a string does not match it. A row naming no tool fails the load.

## Precedence

Every row that selects a call contributes; the most restrictive wins — `deny` over `ask` over `allow`. Declaration order breaks ties within one action, so it chooses which reason the user and the model see but never which action applies. A `deny` produces `{kind: 'deny', reason}`; an `ask` produces `{kind: 'ask', reason}`, which the tool registry routes through `ctx.approval` and denies without a grant. An `allow` and a no-match both call `next()`, so anything these rules permit remains open to refusal by a later `tools/pre-execute` listener or a `ToolGuard`. A `deny` and an `ask` short-circuit the waterfall instead — the same thing [`dsh-hooks-claude-code`](../../hooks/hooks-claude-code/README.md) does — and later listeners never see that call. For `deny` the call is refused either way; for `ask` it matters, because the approval seam may grant a call a later listener would have refused. Register a listener that must judge every call ahead of this one.

## Grants

`/allow <tool> [command-prefix]` records a durable grant: the first token is the tool name, the rest of the line is a literal command prefix. Unknown tool names and an empty line are refused with an error result, and nothing the command does enters the model transcript.

A grant carries matcher fields only — it can never express `deny` or `ask`, so storing one cannot tighten policy — and it is consulted at exactly one point: to relax this plugin's own `ask` to `allow`. A configured `deny` is unreachable from a grant, and a grant never affects another listener's decision. It follows that a grant does nothing at all unless some configured rule with `action: ask` names the same tool; `/allow` checks that condition and says so when it does not hold.

Grants live in the `permission-rules` [settings](../../settings/settings/README.md) namespace under a `grants` key, so they survive a restart, are readable and hand-editable in the user's settings document, and are shared by every session that document serves. No field is declared `role('secret')`, because a grant carries no credential. Without a composed settings provider the service holds no grants and `addGrant` throws rather than pretending a process-lifetime grant is durable.

## Model Experience

### Conditional tool result

#### What the model sees

This plugin registers no prompt section and no tool schema. A `deny` decision replaces the call's outcome with `Error: <reason>`, where `<reason>` is the matched rule's own `reason` or, when it declares none, `tool "<name>" is denied by the deployment permission rules`. An `ask` the user refuses becomes the tool registry's own `Error: the user rejected tool "<name>"`. Every other call is untouched. The model discovers the deployment's policy from these refusals, the same way it discovers the sandbox's — there is no policy statement in the request prefix.

#### Token effect

Zero tokens on every allowed call. A refusal adds one small retained error result.

#### KV Cache effect

Append-only; a refusal follows the reusable request prefix and invalidates no existing KV-cache entry. Changing rules or grants never rewrites the prefix, because this package contributes nothing to it.

## Known Limitations and Deferred Work

- **No shell parsing** — `commandPrefix` is a literal prefix over the whole `command` string. `sh -c 'rm -rf /'`, `cd x && rm -rf /`, and an aliased or quoted spelling of a denied command are not recognized, so a rule table is a guardrail against accident, not a control against an adversarial command line.
- **`commandPrefix` is not token-aware** — the comparison is character by character after whitespace collapsing, so `git` also selects `gitleaks detect`. Include the trailing space (`git `) when a rule means the command and not every command starting with those letters.
- **An empty `commandPrefix` selects every string command** — `''` is a prefix of every string, so such a row is equivalent to naming the tool alone, except that it still requires the call to carry a string `command` argument.
- **`pathGlob` separators are literal `/`** — a Windows tool that reports `C:\repo\.env` does not match `**/*.env`; nothing normalizes separators before the comparison.
- **A path longer than 4096 characters never matches a `pathGlob`** — the pattern is not run at all. `**` compiles to `.*`, whose matching cost grows superlinearly in the path length, and the path comes from model-chosen arguments, so the bound keeps one hostile argument from stalling every tool call. It sits just above POSIX `PATH_MAX`, so no path a filesystem tool could act on reaches it; a row that must refuse such a call names the tool alone, without a `pathGlob`.
- **Fixed argument names** — only `command`, `path`, and `file_path` are read. A tool that names its command or path argument differently can be matched by tool name alone.
- **A grant is inert without a matching `ask` rule** — grants only relax this plugin's own `ask`, so on the shipped empty table `/allow` stores a row that changes nothing until a deployment adds an `ask` rule for that tool. The command's confirmation states this rather than leaving the user to discover it.
- **No editing surface** — grants are added by `/allow` and removed only by editing the settings document; there is no revoke command, listing command, or configuration UI.
- **No per-session or per-agent scoping** — the rule table is process-level and grants are user-level, so neither can differ between two sessions or be limited to one turn. One-shot permission remains `ctx.approval`'s job.
- **The rule table is fixed for the plugin lifetime** — changing rows requires reloading the plugin; only grants change while a deployment runs.
