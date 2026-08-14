/**
 * Standing permission policy over tool calls. A deployment declares
 * allow/deny/ask rules in `cordis.yml`; a user records durable grants through
 * `/allow`. Every call is judged at `tools/pre-execute`: the rules fold most
 * restrictive first, a grant may suppress only this plugin's own `ask`, and an
 * `allow` or a no-match delegates so no later listener loses its say.
 *
 * With no rules configured and no grants stored the plugin contributes no
 * prompt text and no decision — the model learns the deployment's policy from
 * refusals, exactly as it learns the sandbox's.
 *
 * @module @deepseek-ai/dsh-permission-rules
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { JsonValue, PreToolDecision } from '@deepseek-ai/dsh-tools'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type { SettingsScope } from '@deepseek-ai/dsh-settings'
// Type-only: resolves ctx.commands for the optional command child.
import type {} from '@deepseek-ai/dsh-commands'
import { compileRules, decisionReason, foldRules, matchesCompiled } from './rules.ts'
import type { CompiledMatcher, Grant, Rule, RuleCall, RuleDecision } from './rules.ts'
import {
  PERMISSION_RULES_SETTINGS_NAMESPACE,
  PERMISSION_RULES_SETTINGS_SCHEMA,
  sameGrant,
} from './settings.ts'
import type { PermissionRulesSettings } from './settings.ts'

export * from './rules.ts'
export * from './settings.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    permissionRules: PermissionRuleService
  }
}

/** The registered command name, without its leading slash. */
const ALLOW_COMMAND = 'allow'

/** Usage line returned when `/allow` receives no tool name. */
const ALLOW_USAGE = `usage: /${ALLOW_COMMAND} <tool> [command-prefix]`

/** `/allow` input split: the tool name, then the rest of the line verbatim. */
const ALLOW_INPUT = /^(\S+)(?:\s+(.*))?$/su

/** The grants of a composition with no settings provider; one value, so the compiled table it keys stays cached. */
const NO_GRANTS: readonly Grant[] = []

/** The {@link PermissionRuleService} config. */
export interface Config {
  /**
   * The deployment's policy table, in declaration order. Every row names a
   * tool exactly; `commandPrefix` and `pathGlob` narrow it further. An empty
   * table judges nothing.
   */
  rules?: Rule[]
}

/**
 * Owns the deployment's permission rules and the user's durable grants, and
 * enforces both at `tools/pre-execute`. Two optional children ship over the
 * same service: the `permission-rules` settings section (grants are stored
 * only while a settings provider is composed) and the `/allow` command.
 */
export class PermissionRuleService extends Service {
  // Inline schema call: the config catalog walks `static Config` statically.
  static Config: z<Config> = z.object({
    rules: z.array(z.object({
      tool: z.string().required(),
      commandPrefix: z.string(),
      pathGlob: z.string(),
      action: z.union(['allow', 'deny', 'ask'] as const).required(),
      reason: z.string(),
    })).default([]),
  })

  static inject = ['tools']

  private readonly configuredRules: readonly Rule[]
  private readonly compiledRules: readonly CompiledMatcher<Rule>[]
  private compiledGrants: { source: readonly Grant[]; matchers: readonly CompiledMatcher<Grant>[] } | undefined
  private settings: SettingsScope<PermissionRulesSettings> | undefined

  constructor(ctx: Context, config: Config) {
    super(ctx, 'permissionRules')
    // The schema defaulted the table — the cast records that runtime fact.
    this.configuredRules = config.rules as Rule[]
    for (const [index, rule] of this.configuredRules.entries()) {
      if (rule.tool.trim() === '') {
        throw new Error(`permission-rules: rule ${index} names no tool; every rule must name exactly one tool`)
      }
    }
    // The configured table cannot change while the plugin is mounted, so its
    // globs compile here and every judged call runs the finished patterns.
    this.compiledRules = compileRules(this.configuredRules)

    ctx.inject(['settings'], (settingsCtx) => {
      this.settings = settingsCtx.settings.register(
        PERMISSION_RULES_SETTINGS_NAMESPACE,
        PERMISSION_RULES_SETTINGS_SCHEMA,
      )
      settingsCtx.effect(() => () => {
        this.settings = undefined
      }, 'permissionRules.settings()')
    })

    ctx.on('tools/pre-execute', (exec, next): Promise<PreToolDecision> => {
      // The registry materialized and froze the arguments as lossless JSON
      // before any listener runs, which is exactly what `JsonValue` asserts.
      const decision = this.evaluate({ toolName: exec.name, args: exec.arguments as JsonValue })
      if (decision === undefined || decision.action === 'allow') return next()
      const reason = decisionReason(decision.action, exec.name, decision.reason)
      return Promise.resolve<PreToolDecision>(decision.action === 'deny'
        ? { kind: 'deny', reason }
        : { kind: 'ask', reason })
    })

    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.commands.register({
        name: ALLOW_COMMAND,
        description: 'Grant standing permission for a tool, optionally limited to a command prefix',
        input: { hint: '<tool> [command-prefix]' },
        handler: ({ agent, rawInput }) => this.grantFromCommand(agent, rawInput),
      })
    })
  }

  /**
   * The grants currently stored for this user, in the order they were
   * recorded. Empty while no settings provider is composed, so a deployment
   * without durable settings simply holds no grants.
   * @returns the stored grants.
   */
  get grants(): readonly Grant[] {
    return this.settings?.get().grants ?? NO_GRANTS
  }

  /**
   * The stored grants with their globs compiled. The settings service swaps one
   * frozen resolved value per commit, so the compiled table is rebuilt exactly
   * when the stored array is replaced — not on the calls in between.
   */
  private get grantMatchers(): readonly CompiledMatcher<Grant>[] {
    const source = this.grants
    if (this.compiledGrants?.source !== source) {
      this.compiledGrants = { source, matchers: compileRules(source) }
    }
    return this.compiledGrants.matchers
  }

  /**
   * The effective decision for one call: the configured rules fold most
   * restrictive first, then a stored grant may relax an `ask` — and only an
   * `ask` — to `allow`. A configured `deny` is never reachable by a grant.
   * @param call - the tool call to judge.
   * @returns the decision to enforce, or undefined when no rule selects the call.
   */
  evaluate(call: RuleCall): RuleDecision | undefined {
    const decision = foldRules(this.compiledRules, call)
    if (decision?.action !== 'ask') return decision
    return this.grantMatchers.some(grant => matchesCompiled(grant, call)) ? { action: 'allow' } : decision
  }

  /**
   * Whether any configured rule could ever produce the `ask` a grant for this
   * tool would relax. It is the necessary condition for a grant to do
   * anything: with no `ask` row naming the tool, `evaluate` settles before it
   * consults grants, so the stored row is inert until the deployment adds one.
   * @param tool - the tool name a grant would name.
   * @returns whether an `ask` row names it.
   */
  private asksFor(tool: string): boolean {
    return this.configuredRules.some(rule => rule.action === 'ask' && rule.tool === tool)
  }

  /**
   * Record one durable grant. Storing a grant a user already holds changes
   * nothing.
   * @param grant - the matcher to grant.
   * @throws when no settings provider is composed, because a grant that
   * survives only until the process exits is not the promise `/allow` makes.
   */
  async addGrant(grant: Grant): Promise<void> {
    const settings = this.settings
    if (settings === undefined) {
      throw new Error('permission-rules: no settings provider is composed, so a grant cannot be stored durably')
    }
    const grants = settings.get().grants
    if (grants.some(stored => sameGrant(stored, grant))) return
    await settings.update({ grants: [...grants, grant] })
  }

  /** Parse one `/allow` line, store the grant it names, and report the outcome. */
  private async grantFromCommand(scope: ScopeKey, rawInput: string) {
    const match = ALLOW_INPUT.exec(rawInput.trim())
    if (match === null) return { kind: 'error' as const, text: ALLOW_USAGE }
    const [, tool, prefix] = match
    /* v8 ignore next -- the first capture group is required whenever ALLOW_INPUT matches */
    if (tool === undefined) return { kind: 'error' as const, text: ALLOW_USAGE }
    if (this.ctx.tools.get(tool, scope) === undefined) {
      return { kind: 'error' as const, text: `unknown tool "${tool}"` }
    }
    const grant: Grant = { tool, ...prefix === undefined ? {} : { commandPrefix: prefix } }
    try {
      await this.addGrant(grant)
    } catch (error: unknown) {
      return { kind: 'error' as const, text: `could not store the grant: ${error instanceof Error ? error.message : String(error)}` }
    }
    // A grant only ever relaxes this plugin's own `ask`, so the confirmation
    // states that condition rather than implying blanket permission, and says
    // outright when the live rule table can never produce it.
    const subject = prefix === undefined
      ? `every ${tool} call`
      : `${tool} commands starting with "${prefix}"`
    const granted = `granted: ${subject}, when a permission rule would otherwise ask`
    return {
      kind: 'success' as const,
      text: this.asksFor(tool)
        ? granted
        : `${granted}. No configured rule currently asks for this tool, so this grant has no effect until one is added.`,
    }
  }
}

export default PermissionRuleService
