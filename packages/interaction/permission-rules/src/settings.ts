/**
 * The `permission-rules` settings namespace: the durable, user-editable home
 * of the grants `/allow` writes. A grant carries no credential, so no field is
 * declared `role('secret')` and the section stays readable and hand-editable
 * in the settings document a user already owns.
 *
 * @module @deepseek-ai/dsh-permission-rules/settings
 */

import z from '@deepseek-ai/schemastery'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import type { Grant } from './rules.ts'

/** Settings namespace this plugin owns. */
export const PERMISSION_RULES_SETTINGS_NAMESPACE = settingsNamespace('permission-rules')

/** The user-owned section of the settings document. */
export interface PermissionRulesSettings {
  /** Grants the user recorded, consulted only to suppress a configured `ask`. */
  grants: Grant[]
}

/** Schema resolving the `permission-rules` section; an absent section is no grants. */
export const PERMISSION_RULES_SETTINGS_SCHEMA: z<PermissionRulesSettings> = z.object({
  grants: z.array(z.object({
    tool: z.string().required(),
    commandPrefix: z.string(),
    pathGlob: z.string(),
  })).default([]),
})

/**
 * Whether two grants select exactly the same calls. Compared field by field
 * rather than by matching behavior, so re-recording a grant a user already
 * holds is a no-op instead of a duplicate row in their settings document.
 * @param left - one stored grant.
 * @param right - the candidate grant.
 * @returns whether every matcher field is identical.
 */
export function sameGrant(left: Grant, right: Grant): boolean {
  return left.tool === right.tool
    && left.commandPrefix === right.commandPrefix
    && left.pathGlob === right.pathGlob
}
