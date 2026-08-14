#!/usr/bin/env node
/**
 * Snapshot-only Loader driver: stream one fixture turn of an arbitrary
 * composition in the supported `--output-format stream-json` frames. The format
 * has one home — the shipped writer this imports — so a scenario that mounts no
 * headless runner still pins the product's wire format.
 */

import type { Context } from '@deepseek-ai/cordis'
import { boot, installFailLoud, loadEnv, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { createStreamJsonWriter } from '@deepseek-ai/dsh-headless/stream-json'
import type { StreamJsonResult } from '@deepseek-ai/dsh-headless/stream-json'
import { runFixtureTurn } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

const NAME = 'headless-test-driver'
const [configPath, ...taskParts] = process.argv.slice(2)
if (configPath === undefined || taskParts.length === 0 || taskParts.every(part => part.trim() === '')) {
  throw new Error(`${NAME}: expected <config-path> <task...>`)
}

const uninstallFailLoud = installFailLoud(NAME)
let ctx: Context | undefined
try {
  loadEnv(NAME)
  ctx = await boot(NAME, resolveConfigPath(configPath, undefined))
  const writer = createStreamJsonWriter({
    stdout: process.stdout,
    stderr: process.stderr,
    exit: (code: number) => { process.exitCode = code },
  })
  let turnEnd: StreamJsonResult['turnEnd'] = null
  const result = await runFixtureTurn(ctx, {
    task: taskParts.join(' '),
    onEvent: (_sessionId: string, event: SessionEvent) => {
      if (event.type === 'turn/end') turnEnd = event.data.reason.kind
      writer.event(event)
    },
  })
  writer.result({ finalResponse: result.output, turnEnd })
} catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  await ctx?.fiber.dispose()
  uninstallFailLoud()
}
