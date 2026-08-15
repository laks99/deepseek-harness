/**
 * The one-shot app's command-line provider: it parses the task positional,
 * `--output-format`, and `--help`, then publishes
 * {@link HEADLESS_STARTUP_SERVICE}. The runner is an ordinary consumer whose
 * lazy config waits for that service.
 * @module @deepseek-ai/dsh-headless/startup
 */

import { Command } from 'commander'
import type { Context } from '@deepseek-ai/cordis'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'
import { OUTPUT_FORMATS, type OutputFormat } from './stream-json.ts'

/** Stable Cordis plugin name. */
export const name = 'headless-startup'

/** Services required before the task can be resolved. */
export const inject = ['cmdlineArgs']

/** Service provided by this plugin and injected by the one-shot runner. */
export const HEADLESS_STARTUP_SERVICE = 'headlessStartup'

/** What the runner row reads from {@link HEADLESS_STARTUP_SERVICE}. */
export interface HeadlessStartupValues {
  /** The task text this invocation asked for. */
  task: string
  /** `--output-format`, defaulted to `text` when the invocation did not name one. */
  outputFormat: OutputFormat
}

/** The headless flag family, as commander parsed it. */
interface HeadlessOptions {
  outputFormat: string
}

/**
 * This app's command: the task positional, its flags, its description, and its
 * help text.
 * @returns a fresh program, so one process can parse more than once (tests).
 */
function headlessCommand(): Command {
  return new Command()
    .name('dsh --profile headless')
    .description('Answer one task, print the final assistant message, and exit.')
    .helpOption('-h, --help', 'show this help')
    .argument('[task...]', 'the task text; multiple words are joined by spaces')
    .option('--output-format <format>', `stdout format: ${OUTPUT_FORMATS.join(' or ')}`, 'text')
    .addHelpText('after', `
Examples:
  dsh --profile headless "run the tests"     answer one task and exit
  dsh --profile headless --output-format stream-json "run the tests"
                                             stream one JSON object per line: every session
                                             event as it commits, then the result frame
`)
}

/**
 * Parse and provide the one-shot invocation as an ordinary Cordis service. The
 * command's action publishes the task and output format; a missing or
 * whitespace-only task, or an output format outside {@link OUTPUT_FORMATS}, is
 * a usage error, so on rejection (and on `--help`) nothing is provided.
 * @param ctx - plugin context carrying the command line.
 */
export function apply(ctx: Context): void {
  const program: Command = headlessCommand()
  program.action(() => {
    const task = program.args.join(' ')
    if (task.trim() === '') program.error('error: a task is required, for example: dsh --profile headless "run the tests"')
    const { outputFormat } = program.opts<HeadlessOptions>()
    if (!isOutputFormat(outputFormat)) {
      program.error(`error: --output-format must be ${OUTPUT_FORMATS.join(' or ')}, got ${JSON.stringify(outputFormat)}`)
    }
    ctx.provide(HEADLESS_STARTUP_SERVICE, { task, outputFormat } satisfies HeadlessStartupValues)
  })
  parseCmdline(ctx, program)
}

/**
 * Whether an invocation named a supported output format.
 * @param value - the raw `--output-format` argument.
 * @returns true when the value is one of {@link OUTPUT_FORMATS}.
 */
function isOutputFormat(value: string): value is OutputFormat {
  return (OUTPUT_FORMATS as readonly string[]).includes(value)
}
