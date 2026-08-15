/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-permission-rules`.
 * @module @deepseek-ai/dsh-permission-rules/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-permission-rules'

/** Cordis companion plugin name. */
export const name = 'permission-rules-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: this package appends no session event and owns no
 * mutable record whose fields two producers could disagree about. Its config
 * table is validated at load, its grants section is validated by the settings
 * schema on every read and write, and the one relation worth asserting — that
 * a grant can never reach a configured `deny` — is a property of `evaluate`'s
 * structure (grants are consulted only inside the `ask` branch), pinned by
 * unit tests rather than observable as a relation between two records.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
