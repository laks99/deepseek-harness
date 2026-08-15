/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-goal-session-seed`.
 * @module @deepseek-ai/dsh-goal-session-seed/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-goal-session-seed'

/** Cordis companion plugin name. */
export const name = 'goal-session-seed-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: this test-support package writes a durable log before
 * any runtime exists and owns no production event stream or mutable data. The
 * goal domain's strict decoder and `dsh-goal-round-driver`'s continuation-prompt
 * invariant judge the seeded log when a scenario boots over it.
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
