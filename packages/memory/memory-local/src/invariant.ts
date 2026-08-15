/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-memory-local`.
 * @module @deepseek-ai/dsh-memory-local/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-memory-local'

/** Cordis companion plugin name. */
export const name = 'memory-local-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: this backend emits no event sequence of its own, and
 * its stored-file relations are proved at every call by the seam-named errors
 * `INVALID_MEMORY_NAME`, `MEMORY_NAME_CONFLICT`, `MEMORY_TOO_LARGE`,
 * `MEMORY_READ_FAILED`, and `MEMORY_WRITE_FAILED`, which reach callers rather
 * than a diagnostics reporter.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
