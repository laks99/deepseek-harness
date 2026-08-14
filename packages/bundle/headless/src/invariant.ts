/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-headless`.
 * @module @deepseek-ai/dsh-headless/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-headless'

/** Cordis companion plugin name. */
export const name = 'headless-invariant'
/** Service required before the companion can register. */
export const inject = ['invariants']

/**
 * No runtime invariant: the relation worth asserting — every frame on stdout
 * against the events committed to the run's session — has a process-external
 * right side. The stream leaves through `process.stdout`, which no listener
 * inside the tree can read back, and mirroring the frames into in-tree state
 * would audit the mirror instead of the output. The runner's whole observable
 * contract (stdout in the selected output format, exit code by turn-end
 * reason) is process-level, owned by the launcher e2e and the headless
 * snapshots, which do read the real stdout.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
