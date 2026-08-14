/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-tool-github`.
 * @module @deepseek-ai/dsh-tool-github/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-tool-github'

/** Cordis companion plugin name. */
export const name = 'tool-github-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: this package owns no mutable state and no event stream.
 * Each call spawns one `gh` process whose handle it drops at settlement, and
 * the tool registry already asserts registration ownership, so a companion has
 * no authoritative stream of its own to cross-check.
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
