import { createHash } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  normalizeSessionLog,
  normalizeStdout,
  refreshFixtureReplacements,
  scrubRequestHeaders,
  stabilizeRefreshLog,
  tokenizeSessionFixtureCwd,
  type HarvestedLog,
  type NormalizeContext,
} from '@deepseek-ai/dsh-acp-snapshot'
import { LOADER_SMOKE_TEST_TIMEOUT_MS, runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { GOAL_CHANGE_VERSION, GoalId } from '@deepseek-ai/dsh-goal'
import type { GoalSnapshot } from '@deepseek-ai/dsh-goal'
import { renderGoalRoundPrompt } from '@deepseek-ai/dsh-goal-round-driver'
import { GOAL_AUTO_RESUME_SESSION } from './fixtures/goal-auto-resume/resume-goal-agent.ts'
import { workspaceMemoryDir, writeMemoryFile } from '@deepseek-ai/dsh-memory-local'
import {
  decompressZstdFrame,
  scanZstdFrames,
} from '@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts'
import { describe, expect, it } from 'vitest'

const snapshotsDir = join(dirname(fileURLToPath(import.meta.url)), 'snapshots')
const advancedScenarioDir = join(snapshotsDir, 'advanced-toolchain')
const advancedSessionFixture = join(advancedScenarioDir, 'session.jsonl')
const advancedStreamExpected = join(advancedScenarioDir, 'stream-json.expected.jsonl')
const advancedConfigPath = fileURLToPath(new URL('../advanced.cordis.snapshot.yml', import.meta.url))
const ptyScenarioDir = join(snapshotsDir, 'pty-tools')
const ptySessionFixture = join(ptyScenarioDir, 'session.jsonl')
const ptyStreamExpected = join(ptyScenarioDir, 'stream-json.expected.jsonl')
const ptyConfigPath = fileURLToPath(new URL('../pty.cordis.snapshot.yml', import.meta.url))
const goalScenarioDir = join(snapshotsDir, 'goal-tools')
const goalConfigPath = fileURLToPath(new URL('../goal.cordis.snapshot.yml', import.meta.url))
const goalAutoResumeScenarioDir = join(snapshotsDir, 'goal-auto-resume')
const goalAutoResumeConfigPath = fileURLToPath(new URL(
  './fixtures/goal-auto-resume/cordis.yml',
  import.meta.url,
))
const artifactScenarioDir = join(snapshotsDir, 'artifact-tool')
const artifactConfigPath = fileURLToPath(new URL('../artifact.cordis.snapshot.yml', import.meta.url))
const memoryScenarioDir = join(snapshotsDir, 'memory-tool')
const memoryConfigPath = fileURLToPath(new URL('../memory.cordis.snapshot.yml', import.meta.url))
const memoryContextScenarioDir = join(snapshotsDir, 'memory-context')
const memoryContextConfigPath = fileURLToPath(new URL('../memory-context.cordis.snapshot.yml', import.meta.url))
const retryScenarioDir = join(snapshotsDir, 'provider-retry')
const permissionRulesScenarioDir = join(snapshotsDir, 'permission-rules')
const permissionRulesConfigPath = fileURLToPath(new URL('../permission-rules.cordis.snapshot.yml', import.meta.url))
const approvalAutoScenarioDir = join(snapshotsDir, 'approval-auto')
const approvalAutoConfigPath = fileURLToPath(new URL('../approval-auto.cordis.snapshot.yml', import.meta.url))
const retryConfigPath = fileURLToPath(new URL('../retry.cordis.snapshot.yml', import.meta.url))
const compactionScenarioDir = join(snapshotsDir, 'compaction-recovery')
const compactionSessionFixture = join(compactionScenarioDir, 'session.jsonl')
const compactionStreamExpected = join(compactionScenarioDir, 'stream-json.expected.jsonl')
const compactionConfigPath = fileURLToPath(new URL('../compaction.cordis.snapshot.yml', import.meta.url))
const credentialsScenarioDir = join(snapshotsDir, 'missing-credential')
const credentialsConfigPath = fileURLToPath(new URL('../credentials.cordis.snapshot.yml', import.meta.url))
// Same keyless composition as the missing-credential scenario: the endpoint is
// never dialed either way, because a supplied-but-unusable key fails credential
// resolution exactly where an absent one does.
const invalidCredentialScenarioDir = join(snapshotsDir, 'invalid-credential')
const ralphScenarioDir = join(snapshotsDir, 'ralph-loop')
const ralphConfigPath = fileURLToPath(new URL('../ralph.cordis.snapshot.yml', import.meta.url))
// The GitHub scenarios drive a POSIX shell stand-in for `gh`, so they replay
// on macOS/Linux only; the tools' own behavior is pinned by the package's unit
// suite on every platform.
const runsGithubScenario = process.platform !== 'win32'
const itGithub = it.skipIf(!runsGithubScenario)
const githubScenarioDir = join(snapshotsDir, 'github-tools')
const githubMissingScenarioDir = join(snapshotsDir, 'github-missing-gh')
const githubConfigPath = fileURLToPath(new URL('../github.cordis.snapshot.yml', import.meta.url))
const fakeGhPath = fileURLToPath(new URL('./fixtures/fake-gh/gh', import.meta.url))
const settlementScenarioDir = join(snapshotsDir, 'subagent-settlement')
const settlementConfigPath = fileURLToPath(new URL('../subagent-settlement.cordis.snapshot.yml', import.meta.url))
const startupFailureConfigPath = fileURLToPath(new URL('./fixtures/startup-activation-error/cordis.yml', import.meta.url))
const startupFailureExpected = join(snapshotsDir, 'startup-activation-error', 'stderr.expected.txt')
const binScript = fileURLToPath(new URL('./fixtures/headless-driver.ts', import.meta.url))
const dshBinScript = fileURLToPath(new URL('../../../apps/cli/src/bin.ts', import.meta.url))
const tsconfigPath = fileURLToPath(new URL('../../../tsconfig.json', import.meta.url))
const reasoningConfigPath = fileURLToPath(new URL('./fixtures/cli.cordis.yml', import.meta.url))
const deepseekDefaultsConfigPath = fileURLToPath(new URL('./fixtures/deepseek-defaults.cordis.yml', import.meta.url))
const headlessOverlayPath = fileURLToPath(new URL('./fixtures/headless-profile.cordis.yml', import.meta.url))
const headlessSessionExpected = join(snapshotsDir, 'headless-profile', 'session.expected.jsonl')
const headlessStreamExpected = join(snapshotsDir, 'headless-profile', 'stream-json.expected.jsonl')
const headlessFailureExpected = join(snapshotsDir, 'headless-profile', 'stderr.expected.txt')
const cliMockLlmPluginPath = fileURLToPath(new URL('./fixtures/cli-mock-llm.ts', import.meta.url))
const refreshing = process.env.DSH_SNAPSHOT === 'refresh'

/** A session id as the runners mint it: `session-` plus a v4 uuid. */
const SESSION_ID_RE = /session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

interface JsonObject {
  [key: string]: unknown
}

interface PersistedLog {
  readonly content: string
  readonly header: JsonObject
}

interface DeepSeekDefaultsServer {
  readonly url: string
  readonly requests: JsonObject[]
  close(): Promise<void>
}

/** Serve one deterministic DeepSeek-compatible response while retaining its request body. */
async function deepseekDefaultsServer(): Promise<DeepSeekDefaultsServer> {
  const requests: JsonObject[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.on('end', () => {
      requests.push(JSON.parse(body) as JsonObject)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      let keepAlives = 3
      const write = (): void => {
        if (keepAlives-- > 0) {
          response.write(': keep-alive\n\n')
          setTimeout(write, 60)
          return
        }
        response.end([
          'data: {"choices":[{"delta":{"content":"DEFAULTS_OK"}}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
          'data: [DONE]',
          '',
        ].join('\n\n'))
      }
      setTimeout(write, 60)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('DeepSeek defaults snapshot server has no port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise(resolve => server.close(() => { resolve() })),
  }
}

function parseJsonl(content: string): JsonObject[] {
  return content.split('\n')
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as JsonObject)
}

function contextFromLogs(contents: readonly string[]): NormalizeContext {
  const headers = contents.map(content => parseJsonl(content)[0])
  return {
    sessionIds: headers.flatMap(header => typeof header?.id === 'string' ? [header.id] : []),
    cwd: typeof headers[0]?.cwd === 'string' ? headers[0].cwd : '\0no-cwd\0',
  }
}

function normalizeHeadlessStream(rawStdout: string, cwd: string): string {
  const records = parseJsonl(rawStdout)
  if (records.length === 0) throw new Error('headless snapshot emitted no stream-json records')
  const final = records.at(-1)
  if (final?.type !== 'result') throw new Error('headless snapshot did not end with a result record')
  if (records.slice(0, -1).some(record => record.type !== 'event')) {
    throw new Error('headless snapshot emitted a non-event record before its result')
  }

  // The frames carry session-log envelopes, which name no session; scan for the
  // ids an event's data can embed (a delegated child's, for one) so they scrub
  // to a token instead of a bare uuid.
  const sessionIds = [...new Set(rawStdout.match(SESSION_ID_RE) ?? [])]
  const context: NormalizeContext = { sessionIds, cwd }
  const events = records.slice(0, -1).map((record) => {
    if (record.event === null || typeof record.event !== 'object' || Array.isArray(record.event)) {
      throw new Error('headless snapshot emitted an invalid session event')
    }
    return record.event as JsonObject
  })
  const normalizedEvents = parseJsonl(scrubRequestHeaders(normalizeSessionLog(
    `${events.map(event => JSON.stringify(event)).join('\n')}\n`,
    context,
  )))
  const normalizedRecords = records.map((record, index) => index < normalizedEvents.length
    ? { ...record, event: normalizedEvents[index] }
    : record)
  return normalizeStdout(`${normalizedRecords.map(record => JSON.stringify(record)).join('\n')}\n`, context)
}

/** Zero durable goal timestamps inside both metadata records and rendered XML JSON. */
function normalizeGoalTimestamps(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/("(?:createdAt|updatedAt|clearedAt)":)\d+/g, '$10')
  }
  if (Array.isArray(value)) return value.map(normalizeGoalTimestamps)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      ['createdAt', 'updatedAt', 'clearedAt'].includes(key) && typeof item === 'number'
        ? 0
        : normalizeGoalTimestamps(item),
    ]))
  }
  return value
}

/** Normalize the stream's durable goal timestamps after the shared scrubbers. */
/**
 * Persist one session whose auto-resuming goal already spent its first round,
 * so the booted app resumes into exactly one remaining round of capacity.
 * @param cwd - the run's isolated working directory.
 * @returns after the seeded log is on disk.
 */
async function seedAutoResumeSession(cwd: string): Promise<void> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root: join(cwd, '.sessions'), compression: 'none' })
  try {
    const goal: GoalSnapshot = {
      id: GoalId('goal-auto-resume-seed'),
      revision: 1,
      objective: 'Prove an auto-resuming goal continues after a restart',
      phase: 'active',
      maxGoalRounds: 2,
      autoResume: true,
    }
    const events: SessionEvent[] = [
      {
        type: 'goal/change',
        seq: 0,
        time: 10,
        data: {
          kind: 'goal/change',
          version: GOAL_CHANGE_VERSION,
          operation: 'create',
          goal,
          roundsStarted: 0,
          createdAt: 10,
          updatedAt: 10,
        },
      },
      { type: 'turn/start', seq: 1, time: 11, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 2,
        time: 12,
        data: createUserMessage({
          content: renderGoalRoundPrompt({
            ...goal,
            roundsStarted: 0,
            createdAt: 10,
            updatedAt: 10,
            activation: 'armed',
          }, 1),
          source: { kind: 'goal', goalId: goal.id, revision: goal.revision, round: 1 },
        }),
        surfaceOp: 'append',
      },
      { type: 'turn/end', seq: 3, time: 13, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    await ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: GOAL_AUTO_RESUME_SESSION,
      createdAt: 1,
      cwd,
      delegationDepth: 0,
    })
    await ctx.sessionPersistence.append(GOAL_AUTO_RESUME_SESSION, events)
  } finally {
    await ctx.fiber.dispose()
  }
}

function normalizeGoalStream(rawStdout: string, cwd: string): string {
  return parseJsonl(normalizeHeadlessStream(rawStdout, cwd))
    .map(record => JSON.stringify(normalizeGoalTimestamps(record)))
    .join('\n') + '\n'
}

/**
 * Replace the identifiers this run's artifact store minted with a stable
 * token. The identifiers are read off the run's own `artifact/saved` records
 * rather than matched by spelling, so no unrelated value can be tokenized.
 */
function normalizeArtifactStream(rawStdout: string, cwd: string): string {
  const records = parseJsonl(normalizeHeadlessStream(rawStdout, cwd))
  const ids = new Set<string>()
  for (const record of records) {
    const event = record.event as JsonObject | undefined
    if (event?.type !== 'artifact/saved') continue
    const artifactId = (event.data as JsonObject | undefined)?.artifactId
    if (typeof artifactId === 'string') ids.add(artifactId)
  }
  let stream = records.map(record => JSON.stringify(record)).join('\n') + '\n'
  for (const id of ids) stream = stream.split(id).join('{{artifactId}}')
  return stream
}

async function scenarioPrompt(dir: string, label: string): Promise<string> {
  const input = JSON.parse(await readFile(join(dir, 'input.json'), 'utf8')) as {
    steps?: { op?: unknown; text?: unknown }[]
  }
  const prompt = input.steps?.find(step => step.op === 'prompt')?.text
  if (typeof prompt !== 'string') throw new Error(`${label} input has no prompt step`)
  return prompt
}

async function readPersistedLog(file: string): Promise<string> {
  const content = await readFile(file)
  if (!file.endsWith('.zstd')) return content.toString('utf8')
  const scan = scanZstdFrames(content)
  if (scan.tornStart !== undefined) throw new Error(`persisted snapshot log has a torn Zstandard frame: ${file}`)
  const decoded: Buffer[] = []
  for (const frame of scan.frames) {
    decoded.push(await decompressZstdFrame(content.subarray(frame.start, frame.end)))
  }
  return Buffer.concat(decoded).toString('utf8')
}

async function persistedLogs(cwd: string, root: string = join(cwd, '.sessions')): Promise<PersistedLog[]> {
  const files = (await readdir(root, { recursive: true }))
    .filter(file => file.endsWith('.jsonl') || file.endsWith('.jsonl.zstd'))
  return Promise.all(files.map(async (file) => {
    const content = await readPersistedLog(join(root, file))
    return { content, header: parseJsonl(content)[0] ?? {} }
  }))
}

/** Install the keyless product-CLI adapter into the temporary headless profile. */
async function prepareCliMockFixture(cwd: string): Promise<void> {
  const fixtureDir = join(cwd, '.dsh', 'profiles', 'headless', 'snapshot-fixtures')
  await mkdir(fixtureDir, { recursive: true })
  await Promise.all([
    copyFile(cliMockLlmPluginPath, join(fixtureDir, 'cli-mock-llm.ts')),
    writeFile(join(fixtureDir, 'package.json'), '{"type":"module"}\n'),
  ])
}

describe('headless stream-json snapshots', () => {
  it('runs one task through the product headless profile command', async () => {
    const task = 'Prove the product headless profile path with one real tool round trip.'
    const result = await runLoaderSmoke({
      label: 'product headless profile snapshot',
      tempDirPrefix: 'headless-snapshot-profile-',
      binScript: dshBinScript,
      configPath: headlessOverlayPath,
      binArgs: ['--profile', 'headless', '--patch', headlessOverlayPath, task],
      tsconfigPath,
      env: {
        DSH_PERMISSION_MODE: 'danger-full-access',
        DSH_TELEMETRY_DISABLED: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: prepareCliMockFixture,
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd, join(cwd, '.dsh', 'sessions'))
        expect(logs).toHaveLength(1)
        const actual = logs[0]
        if (actual === undefined) throw new Error('the headless profile did not persist its session')
        const context = contextFromLogs([actual.content])
        const session = scrubRequestHeaders(normalizeSessionLog(actual.content, context))
        if (refreshing) await writeFile(headlessSessionExpected, session)
        expect(session).toBe(await readFile(headlessSessionExpected, 'utf8'))
        expect(session).toContain(task)
        expect(session).toContain('CLI tool round trip complete: CLI_TOOL_ROUND_TRIP')
      },
    })

    expect(result.stdout).toBe('CLI tool round trip complete: CLI_TOOL_ROUND_TRIP\n')
    expect(result.stderr).toBe('')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('streams the whole session through the product headless --output-format stream-json', async () => {
    const task = 'Prove the product headless stream-json output format with one real tool round trip.'
    let runCwd = ''
    let persistedSeqs: unknown[] = []
    const result = await runLoaderSmoke({
      label: 'product headless stream-json profile snapshot',
      tempDirPrefix: 'headless-snapshot-profile-stream-',
      binScript: dshBinScript,
      configPath: headlessOverlayPath,
      binArgs: ['--profile', 'headless', '--patch', headlessOverlayPath, '--output-format', 'stream-json', task],
      tsconfigPath,
      env: {
        DSH_PERMISSION_MODE: 'danger-full-access',
        DSH_TELEMETRY_DISABLED: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: async (cwd) => {
        runCwd = cwd
        await prepareCliMockFixture(cwd)
      },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd, join(cwd, '.dsh', 'sessions'))
        const persisted = logs[0]
        if (persisted === undefined) throw new Error('the headless profile did not persist its session')
        persistedSeqs = parseJsonl(persisted.content).slice(1).map(record => record.seq)
      },
    })

    // The stream is the session log: every persisted event reaches stdout, in
    // the order the log recorded it.
    expect(parseJsonl(result.stdout).slice(0, -1).map(record => (record.event as JsonObject).seq))
      .toEqual(persistedSeqs)
    // stdout purity: frames only, no banner and no final text line.
    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(headlessStreamExpected, normalized)
    expect(normalized).toBe(await readFile(headlessStreamExpected, 'utf8'))
    expect(parseJsonl(result.stdout).at(-1)).toEqual({
      type: 'result',
      finalResponse: 'CLI tool round trip complete: CLI_TOOL_ROUND_TRIP',
      turnEnd: 'completed',
    })
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('rejects an unknown output format before booting the tree', async () => {
    const result = await runLoaderSmoke({
      label: 'product headless output-format rejection snapshot',
      tempDirPrefix: 'headless-snapshot-profile-format-',
      binScript: dshBinScript,
      configPath: headlessOverlayPath,
      binArgs: ['--profile', 'headless', '--patch', headlessOverlayPath, '--output-format', 'jsonl', 'unreachable task'],
      tsconfigPath,
      expectedExitCode: 1,
      env: {
        DSH_TELEMETRY_DISABLED: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: prepareCliMockFixture,
    })

    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('error: --output-format must be text or stream-json, got "jsonl"')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('prints a terminal model failure through the product headless profile command', async () => {
    const result = await runLoaderSmoke({
      label: 'product headless profile model failure snapshot',
      tempDirPrefix: 'headless-snapshot-profile-failure-',
      binScript: dshBinScript,
      configPath: headlessOverlayPath,
      binArgs: ['--profile', 'headless', '--patch', headlessOverlayPath, 'Trigger the keyless model failure.'],
      tsconfigPath,
      expectedExitCode: 1,
      env: {
        DSH_CLI_MOCK_FAILURE: '1',
        DSH_TELEMETRY_DISABLED: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: prepareCliMockFixture,
    })

    expect(result.stdout).toBe('\n')
    await expect(result.stderr).toMatchFileSnapshot(headlessFailureExpected)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('prints the original Loader activation error through the assembled one-shot app', async () => {
    const result = await runLoaderSmoke({
      label: 'headless startup activation error snapshot',
      tempDirPrefix: 'headless-snapshot-startup-error-',
      binScript,
      libBinScript: binScript,
      configPath: startupFailureConfigPath,
      binArgs: [startupFailureConfigPath, 'unreachable task'],
      tsconfigPath,
      expectedExitCode: 1,
    })
    // Loader activation fails before any Agent exists, so there are no event
    // frames to precede it — the empty result frame is the stream's only line,
    // proving the failure path terminates the stream like every other path.
    const records = parseJsonl(result.stdout)
    expect(records.slice(0, -1).every(record => record.type === 'event')).toBe(true)
    expect(records.at(-1)).toEqual({ type: 'result', finalResponse: '', turnEnd: null })
    await expect(result.stderr).toMatchFileSnapshot(startupFailureExpected)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('retries a transient provider failure through the one-shot app', async () => {
    const prompt = await scenarioPrompt(retryScenarioDir, 'provider-retry')
    const streamExpected = join(retryScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'provider retry headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-provider-retry-',
      binScript,
      libBinScript: binScript,
      configPath: retryConfigPath,
      binArgs: [retryConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const records = parseJsonl(logs[0]?.content ?? '')
        const retries = records.filter(record => record.type === 'llm/retry')
        expect(retries).toHaveLength(1)
        expect(retries[0]?.data).toMatchObject({
          provider: 'deepseek-official',
          mode: 'normal',
          policyKey: '["normal",1,["RATE_LIMIT"],1,1,0]',
          retry: 1,
          maxRetries: 1,
          delayMs: 1,
          failure: { message: 'snapshot transient failure', code: 'RATE_LIMIT', status: 429 },
        })
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('recovers from context overflow through an assembled compaction', async () => {
    const prompt = await scenarioPrompt(compactionScenarioDir, 'compaction-recovery')
    let expectedSession = await readFile(compactionSessionFixture, 'utf8')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'compaction recovery headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-compaction-recovery-',
      binScript,
      libBinScript: binScript,
      configPath: compactionConfigPath,
      binArgs: [compactionConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: compactionSessionFixture,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const actual = logs[0]
        if (actual === undefined) throw new Error('compaction snapshot did not persist its session')
        const records = parseJsonl(actual.content)
        const types = records.map(record => record.type)
        expect(types.filter(type => type === 'compaction/start')).toHaveLength(1)
        expect(types.filter(type => type === 'compaction/summary')).toHaveLength(1)
        expect(types.filter(type => type === 'compaction/end')).toHaveLength(1)
        const start = types.indexOf('compaction/start')
        const summary = types.indexOf('compaction/summary')
        const replacement = records.findIndex((record) => {
          if (record.type !== 'user/message') return false
          const surfaceOp = record.surfaceOp as JsonObject | undefined
          return surfaceOp?.op === 'replace'
        })
        const end = types.indexOf('compaction/end')
        expect(start).toBeLessThan(summary)
        expect(summary).toBeLessThan(replacement)
        expect(replacement).toBeLessThan(end)
        const summaryRecord = records[summary]
        const summaryData = summaryRecord?.data as JsonObject | undefined
        expect(summaryData?.shadowedSeqs).toEqual(expect.arrayContaining([expect.any(Number)]))
        const final = [...records].reverse().find(record => record.type === 'assistant/message')
        expect(JSON.stringify(final)).toContain('COMPACTION RECOVERED')

        const actualContext = contextFromLogs([actual.content])
        if (refreshing) {
          const harvested: HarvestedLog = {
            id: String(actual.header.id),
            createdAt: Number(actual.header.createdAt),
            content: actual.content,
          }
          const replacements = refreshFixtureReplacements([harvested], [expectedSession])
          expectedSession = tokenizeSessionFixtureCwd(
            stabilizeRefreshLog(actual.content, expectedSession, replacements, actualContext),
          )
          await writeFile(compactionSessionFixture, expectedSession)
        }
        const expectedContext = contextFromLogs([expectedSession])
        expect(scrubRequestHeaders(normalizeSessionLog(actual.content, actualContext)))
          .toBe(scrubRequestHeaders(normalizeSessionLog(expectedSession, expectedContext)))
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(compactionStreamExpected, normalized)
    expect(normalized).toBe(await readFile(compactionStreamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('logs actionable missing-credential guidance through the one-shot app', async () => {
    const streamExpected = join(credentialsScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'missing-credential headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-missing-credential-',
      binScript,
      libBinScript: binScript,
      configPath: credentialsConfigPath,
      binArgs: [credentialsConfigPath, 'say pong'],
      tsconfigPath,
      env: {
        // First-run posture: no key in the environment, none under ./.dsh.
        DEEPSEEK_API_KEY: '',
        DEEPSEEK_BASE_URL: '',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
    })

    // The failure reaches the caller through the stream, not stderr; the
    // recorded transcript below pins the guidance text itself, which names
    // both places a credential can come from and nothing else.
    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
    // The durable failure leads with the credential store — the path that
    // keeps the secret out of configuration files — then names the launching
    // environment, and stops there: configuration carries the reference, so
    // there is no literal-key escape hatch left to offer.
    expect(normalized).toContain(
      'store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it),',
    )
    expect(normalized).toContain('or export DEEPSEEK_API_KEY in the launching environment')
    expect(normalized).not.toContain('as a last resort')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('logs actionable invalid-credential guidance through the one-shot app', async () => {
    const streamExpected = join(invalidCredentialScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'invalid-credential headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-invalid-credential-',
      binScript,
      libBinScript: binScript,
      configPath: credentialsConfigPath,
      binArgs: [credentialsConfigPath, 'say pong'],
      tsconfigPath,
      env: {
        // A key that exists but no HTTP header can carry — the paste the
        // credential guard exists for: without it, `fetch` refuses to build
        // the header and the turn ends on a retried ByteString TypeError.
        DEEPSEEK_API_KEY: 'sk-\u{1F600}pasted-from-a-chat-window',
        DEEPSEEK_BASE_URL: '',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
    // The durable failure names the reference to correct and the writer that
    // usually owns it, and stays true in a composition that mounts no Models
    // page at all.
    expect(normalized).toContain('the API key resolved from DEEPSEEK_API_KEY contains characters')
    expect(normalized).toContain('the web Models page writes it')
    // Neither the key nor its transport-level symptom (the ByteString error)
    // may reach the user: the code point of one character is still the key.
    expect(normalized).not.toContain('pasted-from-a-chat-window')
    expect(normalized).not.toContain('ByteString')
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('logs the model default and a dynamic next-step reasoning effort', async () => {
    const result = await runLoaderSmoke({
      label: 'reasoning effort headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-reasoning-effort-',
      binScript,
      libBinScript: binScript,
      configPath: reasoningConfigPath,
      binArgs: [reasoningConfigPath, 'prove dynamic reasoning effort'],
      tsconfigPath,
    })

    expect(result.stderr).toBe('')
    const headers = parseJsonl(result.stdout)
      .map(record => record.event)
      .filter((event): event is JsonObject => (
        event !== null
        && typeof event === 'object'
        && !Array.isArray(event)
        && 'type' in event
        && event.type === 'request/header'
      ))
      .map((event) => {
        const data = event.data as JsonObject
        return (data.header as JsonObject).config
      })
    expect(headers).toMatchInlineSnapshot(`
      [
        {
          "model": "cli-mock",
          "provider": "cli-mock",
          "reasoningEffort": "high",
        },
        {
          "model": "cli-mock",
          "provider": "cli-mock",
          "reasoningEffort": "off",
        },
      ]
    `)
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('keeps provider comments alive and sends DeepSeek defaults through the one-shot app', async () => {
    const server = await deepseekDefaultsServer()
    try {
      const result = await runLoaderSmoke({
        label: 'DeepSeek adapter defaults headless stream-json snapshot',
        tempDirPrefix: 'headless-snapshot-deepseek-defaults-',
        binScript,
        libBinScript: binScript,
        configPath: deepseekDefaultsConfigPath,
        binArgs: [
          deepseekDefaultsConfigPath,
          'return the deterministic response',
        ],
        tsconfigPath,
        env: {
          // Configuration carries only the reference; the key rides the
          // launching environment, which is the whole credential plane here.
          DEEPSEEK_API_KEY: 'snapshot-key',
          DSH_SNAPSHOT_BASE_URL: server.url,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
        },
      })

      expect(result.stderr).toBe('')
      expect(server.requests).toHaveLength(1)
      expect(server.requests[0]?.max_tokens).toBe(256_000)
      const header = (parseJsonl(result.stdout)
        .map(record => record.event)
        .find((event): event is JsonObject => (
          event !== null
          && typeof event === 'object'
          && !Array.isArray(event)
          && 'type' in event
          && event.type === 'request/header'
        ))?.data as JsonObject | undefined)?.header as JsonObject | undefined
      expect(header?.config).toMatchInlineSnapshot(`
        {
          "maxTokens": 256000,
          "model": "deepseek-v4-flash",
          "provider": "deepseek-official",
          "reasoningEffort": "off",
        }
      `)
      expect(header?.adapterDefaults).toEqual({
        maxTokens: true,
        reasoningEffort: true,
      })
    } finally {
      await server.close()
    }
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('replays the advanced toolchain through the one-shot app', async () => {
    const prompt = await scenarioPrompt(advancedScenarioDir, 'advanced-toolchain')
    const fixtureFiles = [
      advancedSessionFixture,
      join(advancedScenarioDir, 'session.1.jsonl'),
      join(advancedScenarioDir, 'session.2.jsonl'),
    ]
    let expectedSessions = await Promise.all(fixtureFiles.map(file => readFile(file, 'utf8')))
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'advanced headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-advanced-',
      binScript,
      libBinScript: binScript,
      configPath: advancedConfigPath,
      binArgs: [advancedConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: advancedSessionFixture,
        DSH_SNAPSHOT_CHILD_FILES: [
          join(advancedScenarioDir, 'session.1.jsonl'),
          join(advancedScenarioDir, 'session.2.jsonl'),
        ].join(delimiter),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(3)
        const parents = logs.filter(log => typeof log.header.parentSession !== 'string')
        expect(parents).toHaveLength(1)
        const parent = parents[0]
        if (parent === undefined) throw new Error('headless snapshot did not persist its main session')
        const children = logs.filter(log => typeof log.header.parentSession === 'string')
          .sort((left, right) => Number(left.header.createdAt) - Number(right.header.createdAt))
        const actualSessions = [parent, ...children]
        const actualContext = contextFromLogs(actualSessions.map(log => log.content))
        if (refreshing) {
          const harvested = actualSessions.map((log): HarvestedLog => ({
            id: String(log.header.id),
            createdAt: Number(log.header.createdAt),
            ...typeof log.header.parentSession === 'string'
              ? { parentSession: log.header.parentSession }
              : {},
            content: log.content,
          }))
          const replacements = refreshFixtureReplacements(harvested, expectedSessions)
          expectedSessions = await Promise.all(actualSessions.map(async (actual, index) => {
            const existing = expectedSessions[index]
            const file = fixtureFiles[index]
            if (existing === undefined || file === undefined) {
              throw new Error(`headless snapshot has no fixture for persisted log ${index}`)
            }
            const stable = tokenizeSessionFixtureCwd(
              stabilizeRefreshLog(actual.content, existing, replacements, actualContext),
            )
            await writeFile(file, stable)
            return stable
          }))
        }
        const expectedContext = contextFromLogs(expectedSessions)
        for (const [index, actual] of actualSessions.entries()) {
          const expected = expectedSessions[index]
          if (expected === undefined) throw new Error(`headless snapshot has no fixture for persisted log ${index}`)
          expect(scrubRequestHeaders(normalizeSessionLog(actual.content, actualContext)))
            .toBe(scrubRequestHeaders(normalizeSessionLog(expected, expectedContext)))
        }
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(advancedStreamExpected, normalized)
    expect(normalized).toBe(await readFile(advancedStreamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('continues an auto-resuming goal after the process restarts', async () => {
    const streamExpected = join(goalAutoResumeScenarioDir, 'stream-json.expected.jsonl')
    const sessionExpected = join(goalAutoResumeScenarioDir, 'session.expected.jsonl')
    let runCwd = ''
    let sessionLog = ''
    const result = await runLoaderSmoke({
      label: 'goal auto-resume headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-goal-auto-resume-',
      binScript,
      libBinScript: binScript,
      configPath: goalAutoResumeConfigPath,
      binArgs: [goalAutoResumeConfigPath, 'Stand by while the goal finishes itself.'],
      tsconfigPath,
      prepare: async (cwd) => {
        runCwd = cwd
        await seedAutoResumeSession(cwd)
      },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        sessionLog = logs[0]?.content ?? ''
      },
    })

    expect(result.stderr).toBe('')
    const context: NormalizeContext = { sessionIds: [GOAL_AUTO_RESUME_SESSION], cwd: runCwd }
    const session = parseJsonl(scrubRequestHeaders(normalizeSessionLog(sessionLog, context)))
      .map(record => JSON.stringify(normalizeGoalTimestamps(record)))
      .join('\n') + '\n'
    const normalized = normalizeGoalStream(result.stdout, runCwd)
    if (refreshing) {
      await mkdir(goalAutoResumeScenarioDir, { recursive: true })
      await writeFile(streamExpected, normalized)
      await writeFile(sessionExpected, session)
    }
    expect(session).toBe(await readFile(sessionExpected, 'utf8'))
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('replays persisted goal tools through the one-shot app', async () => {
    const prompt = await scenarioPrompt(goalScenarioDir, 'goal-tools')
    const streamExpected = join(goalScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'goal tools headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-goal-tools-',
      binScript,
      libBinScript: binScript,
      configPath: goalConfigPath,
      binArgs: [goalConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: join(goalScenarioDir, 'session.jsonl'),
        DSH_SNAPSHOT_OVERRIDE: join(goalScenarioDir, 'replay.override.json'),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const records = parseJsonl(logs[0]?.content ?? '')
        const calls = records.filter(record => record.type === 'tool/call')
          .map(record => (record.data as JsonObject | undefined)?.name)
        expect(calls).toEqual(['update_goal', 'create_goal', 'get_goal'])
        const probeResult = records.find((record) => {
          if (record.type !== 'tool/result') return false
          const data = record.data as JsonObject | undefined
          const message = data?.message as JsonObject | undefined
          const source = message?.source as JsonObject | undefined
          return source?.callId === 'call_goal_probe'
        })
        const probeData = probeResult?.data as JsonObject | undefined
        const probeMessage = probeData?.message as JsonObject | undefined
        const probeContent = probeMessage?.content as JsonObject[] | undefined
        expect(probeContent?.[0]?.isError).toBe(true)
        expect((probeData?.error as JsonObject | undefined)?.code).toBe('GOAL_NOT_FOUND')
        const goalChanges = records.filter(record => record.type === 'goal/change')
        expect(goalChanges).toHaveLength(1)
        const data = goalChanges[0]?.data as JsonObject | undefined
        const goal = data?.goal as JsonObject | undefined
        expect(data?.operation).toBe('create')
        expect(goal).toMatchObject({
          objective: 'Finish the headless goal-tool snapshot proof',
          phase: 'active',
          maxGoalRounds: 7,
        })
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeGoalStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('refuses a rule-denied write and lets the permitted one through', async () => {
    const prompt = await scenarioPrompt(permissionRulesScenarioDir, 'permission-rules')
    const streamExpected = join(permissionRulesScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'permission rules headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-permission-rules-',
      binScript,
      libBinScript: binScript,
      configPath: permissionRulesConfigPath,
      binArgs: [permissionRulesConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: join(permissionRulesScenarioDir, 'session.jsonl'),
        DSH_SNAPSHOT_OVERRIDE: join(permissionRulesScenarioDir, 'replay.override.json'),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        // The denied call never reached the filesystem; the permitted one did.
        await expect(readFile(join(cwd, '.env'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readFile(join(cwd, 'notes.txt'), 'utf8')).toBe('API_KEY=abc\n')

        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const records = parseJsonl(logs[0]?.content ?? '')
        const denied = records.find((record) => {
          if (record.type !== 'tool/result') return false
          const message = (record.data as JsonObject | undefined)?.message as JsonObject | undefined
          const source = message?.source as JsonObject | undefined
          return source?.callId === 'call_write_env'
        })
        const deniedData = denied?.data as JsonObject | undefined
        const deniedMessage = deniedData?.message as JsonObject | undefined
        const deniedContent = deniedMessage?.content as JsonObject[] | undefined
        expect(deniedContent?.[0]?.isError).toBe(true)
        // The refusal the model reads is the matched rule's own reason, durably
        // logged in the result block rather than reconstructed at render time.
        const deniedBlocks = deniedContent?.[0]?.content as JsonObject[] | undefined
        expect(deniedBlocks?.[0]?.text)
          .toBe('Error: writing environment files is refused in this deployment')
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('lets the automatic review resolve one escalation and refuse the other', async () => {
    const prompt = await scenarioPrompt(approvalAutoScenarioDir, 'approval-auto')
    const streamExpected = join(approvalAutoScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'approval auto headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-approval-auto-',
      binScript,
      libBinScript: binScript,
      configPath: approvalAutoConfigPath,
      binArgs: [approvalAutoConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: join(approvalAutoScenarioDir, 'session.jsonl'),
        DSH_SNAPSHOT_OVERRIDE: join(approvalAutoScenarioDir, 'replay.override.json'),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        // The reviewed-allow write reached the filesystem; the reviewed-deny one did not.
        expect(await readFile(join(cwd, 'notes.txt'), 'utf8')).toBe('build ok\n')
        await expect(readFile(join(cwd, '.env'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const records = parseJsonl(logs[0]?.content ?? '')
        // One audit record per reviewed call, in call order, each marked
        // ignorable because losing it cannot change how the log reconstructs.
        const audit = records.filter(record => record.type === 'approval/auto-review')
        expect(audit.map(record => (record.data as JsonObject).verdict)).toEqual(['allow', 'deny'])
        expect(audit.map(record => record.ignorable)).toEqual([true, true])
        expect((audit[1]?.data as JsonObject).reason)
          .toBe('writing a credentials file is not a routine edit')

        // The refusal the model reads is the judge's own reason, not the rule's
        // escalation text: the review resolved the ask rather than passing it on.
        const denied = records.find((record) => {
          if (record.type !== 'tool/result') return false
          const message = (record.data as JsonObject | undefined)?.message as JsonObject | undefined
          return (message?.source as JsonObject | undefined)?.callId === 'call_write_env'
        })
        const deniedMessage = (denied?.data as JsonObject | undefined)?.message as JsonObject | undefined
        const deniedContent = deniedMessage?.content as JsonObject[] | undefined
        expect(deniedContent?.[0]?.isError).toBe(true)
        const deniedBlocks = deniedContent?.[0]?.content as JsonObject[] | undefined
        expect(deniedBlocks?.[0]?.text).toBe('Error: writing a credentials file is not a routine edit')
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('publishes one artifact version and reports where it lives', async () => {
    const prompt = await scenarioPrompt(artifactScenarioDir, 'artifact-tool')
    const streamExpected = join(artifactScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'artifact tool headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-artifact-tool-',
      binScript,
      libBinScript: binScript,
      configPath: artifactConfigPath,
      binArgs: [artifactConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: join(artifactScenarioDir, 'session.jsonl'),
        DSH_SNAPSHOT_OVERRIDE: join(artifactScenarioDir, 'replay.override.json'),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const records = parseJsonl(logs[0]?.content ?? '')
        // One durable record per published version, marked ignorable because
        // losing it cannot change how the rest of the log reconstructs.
        const saved = records.filter(record => record.type === 'artifact/saved')
        expect(saved).toHaveLength(1)
        const savedData = saved[0]?.data as JsonObject
        expect(savedData).toMatchObject({
          name: 'Release notes',
          mediaType: 'text/markdown',
          version: 1,
          bytes: 69,
        })
        expect(saved[0]?.ignorable).toBe(true)

        // The bytes are in the store, not in the transcript: the model reads
        // one line, and the document itself waits under the published id.
        const artifactId = savedData.artifactId as string
        const stored = await readFile(join(cwd, '.dsh', 'artifacts', 'v1', artifactId, '1.md'), 'utf8')
        expect(stored).toBe('# Release notes\n\n- The artifact tool publishes a versioned document.\n')

        const created = records.find((record) => {
          if (record.type !== 'tool/result') return false
          const message = (record.data as JsonObject | undefined)?.message as JsonObject | undefined
          return (message?.source as JsonObject | undefined)?.callId === 'call_artifact_create'
        })
        const createdMessage = (created?.data as JsonObject | undefined)?.message as JsonObject | undefined
        const createdContent = createdMessage?.content as JsonObject[] | undefined
        expect(createdContent?.[0]?.isError).toBe(false)
        const createdBlocks = createdContent?.[0]?.content as JsonObject[] | undefined
        expect(createdBlocks?.[0]?.text).toBe(`Artifact Release notes v1 saved (id ${artifactId})`)
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeArtifactStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('stores one memory note and records the write without echoing it back', async () => {
    const prompt = await scenarioPrompt(memoryScenarioDir, 'memory-tool')
    const streamExpected = join(memoryScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'memory tool headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-memory-tool-',
      binScript,
      libBinScript: binScript,
      configPath: memoryConfigPath,
      binArgs: [memoryConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: join(memoryScenarioDir, 'session.jsonl'),
        DSH_SNAPSHOT_OVERRIDE: join(memoryScenarioDir, 'replay.override.json'),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const records = parseJsonl(logs[0]?.content ?? '')
        // One durable record per successful write, marked ignorable because
        // losing it cannot change how the rest of the log reconstructs.
        const notes = '# Project memory\n\n- Tests run with `pnpm run test:coverage`.\n'
        const written = records.filter(record => record.type === 'memory/written')
        expect(written).toHaveLength(1)
        expect(written[0]?.data).toEqual({
          name: 'MEMORY.md',
          bytes: Buffer.byteLength(notes, 'utf8'),
          digest: createHash('sha256').update(notes, 'utf8').digest('hex'),
        })
        expect(written[0]?.ignorable).toBe(true)

        // The note is in the store, not in the transcript: the model reads one
        // line back, and the content waits under the workspace's digest.
        const workspaceDigest = createHash('sha256').update(await realpath(cwd), 'utf8').digest('hex')
        expect(await readFile(join(cwd, '.dsh', 'memory', workspaceDigest, 'MEMORY.md'), 'utf8')).toBe(notes)

        const saved = records.find((record) => {
          if (record.type !== 'tool/result') return false
          const message = (record.data as JsonObject | undefined)?.message as JsonObject | undefined
          return (message?.source as JsonObject | undefined)?.callId === 'call_memory_write'
        })
        const savedMessage = (saved?.data as JsonObject | undefined)?.message as JsonObject | undefined
        const savedContent = savedMessage?.content as JsonObject[] | undefined
        expect(savedContent?.[0]?.isError).toBe(false)
        const savedBlocks = savedContent?.[0]?.content as JsonObject[] | undefined
        expect(savedBlocks?.[0]?.text).toBe('Memory MEMORY.md saved (61 bytes).')
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('starts a session already holding the note stored in its workspace', async () => {
    const prompt = await scenarioPrompt(memoryContextScenarioDir, 'memory-context')
    const streamExpected = join(memoryContextScenarioDir, 'stream-json.expected.jsonl')
    // What an earlier session in this workspace left behind, seeded through the
    // real backend helpers so the layout under test is the one the shipped store
    // writes. This scenario proves the loading half; two real sessions sharing
    // one workspace are covered by the agent-loop test in
    // packages/memory/memory-context/tests/memory-context.spec.ts, because
    // runLoaderSmoke mints a fresh cwd per run.
    const inherited = '# Project memory\n\n- Tests run with `pnpm run test:coverage`.\n'
    const updated = `${inherited}- Reviews run through \`gh pr view\`.\n`
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'memory context headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-memory-context-',
      binScript,
      libBinScript: binScript,
      configPath: memoryContextConfigPath,
      binArgs: [memoryContextConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: join(memoryContextScenarioDir, 'session.jsonl'),
        DSH_SNAPSHOT_OVERRIDE: join(memoryContextScenarioDir, 'replay.override.json'),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: async (cwd) => {
        runCwd = cwd
        await writeMemoryFile(workspaceMemoryDir(join(cwd, '.dsh', 'memory'), cwd), 'MEMORY.md', inherited, 65_536)
      },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const records = parseJsonl(logs[0]?.content ?? '')
        const injected = records.filter((record) => {
          if (record.type !== 'user/message') return false
          return ((record.data as JsonObject | undefined)?.source as JsonObject | undefined)?.kind === 'memory-context'
        })

        // Two messages, and no third: the inherited note enters the first
        // request, the write the model made supersedes it, and nothing repeats
        // content the session can already see.
        expect(injected).toHaveLength(2)
        const first = (injected[0]?.data as JsonObject | undefined) ?? {}
        const second = (injected[1]?.data as JsonObject | undefined) ?? {}
        expect(first.source).toEqual({
          kind: 'memory-context',
          form: 'instructions',
          digest: createHash('sha256').update(inherited, 'utf8').digest('hex'),
          bytes: Buffer.byteLength(inherited, 'utf8'),
          baseline: true,
        })
        expect(second.source).toEqual({
          kind: 'memory-context',
          form: 'instructions',
          digest: createHash('sha256').update(updated, 'utf8').digest('hex'),
          bytes: Buffer.byteLength(updated, 'utf8'),
        })
        expect(JSON.stringify(first.content)).toContain('Persistent memory for this workspace')
        expect(JSON.stringify(second.content)).toContain('Updated memory:')

        // The note the model wrote is what a later session would inherit.
        const workspaceDigest = createHash('sha256').update(await realpath(cwd), 'utf8').digest('hex')
        expect(await readFile(join(cwd, '.dsh', 'memory', workspaceDigest, 'MEMORY.md'), 'utf8')).toBe(updated)
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('replays two fresh Ralph rounds through the one-shot app', async () => {
    const prompt = await scenarioPrompt(ralphScenarioDir, 'ralph-loop')
    const streamExpected = join(ralphScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'Ralph loop headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-ralph-loop-',
      binScript,
      libBinScript: binScript,
      configPath: ralphConfigPath,
      binArgs: [ralphConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: join(ralphScenarioDir, 'session.jsonl'),
        DSH_SNAPSHOT_OVERRIDE: join(ralphScenarioDir, 'replay.override.json'),
        DSH_SNAPSHOT_CHILD_FILES: [
          join(ralphScenarioDir, 'session.1.jsonl'),
          join(ralphScenarioDir, 'session.2.jsonl'),
        ].join(delimiter),
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(3)
        const parent = logs.find(log => typeof log.header.parentSession !== 'string')
        if (parent === undefined) throw new Error('Ralph snapshot did not persist its parent session')
        const parentId = parent.header.id
        expect(typeof parentId).toBe('string')
        const children = logs.filter(log => typeof log.header.parentSession === 'string')
          .sort((left, right) => Number(left.header.createdAt) - Number(right.header.createdAt))
        expect(children).toHaveLength(2)
        expect(children.map(child => child.header.parentSession)).toEqual([parentId, parentId])
        expect(children.map(child => child.header.cwd)).toEqual([parent.header.cwd, parent.header.cwd])
        expect(parent.header.delegationDepth).toBe(0)
        expect(children.map(child => child.header.delegationDepth)).toEqual([1, 1])
        expect(children.map(child => child.header.seedLength)).toEqual([undefined, undefined])
        expect(new Set(children.map(child => child.header.id)).size).toBe(2)

        const parentRecords = parseJsonl(parent.content)
        const parentCalls = parentRecords.filter(record => record.type === 'tool/call')
        expect(parentCalls.map(record => (record.data as JsonObject | undefined)?.name)).toEqual(['ralph'])
        const parentResult = parentRecords.find(record => record.type === 'tool/result')
        const parentResultData = parentResult?.data as JsonObject | undefined
        const parentMessage = parentResultData?.message as JsonObject | undefined
        const parentContent = parentMessage?.content as JsonObject[] | undefined
        expect(parentContent?.[0]?.isError).toBe(false)
        expect(JSON.stringify(parentContent?.[0]?.content)).toContain('reported completion after 2 rounds')

        const childRecords = children.map(child => parseJsonl(child.content))
        const childPrompts = childRecords.map((records) => {
          const message = records.find(record => record.type === 'user/message')
          return JSON.stringify((message?.data as JsonObject | undefined)?.content)
        })
        expect(childPrompts[0]).toContain('Ralph round: 1 of 2.')
        expect(childPrompts[0]).toContain('(none — this is the first round)')
        expect(childPrompts[0]).not.toContain('ROUND_ONE_HANDOFF')
        expect(childPrompts[1]).toContain('Ralph round: 2 of 2.')
        expect(childPrompts[1]).toContain('ROUND_ONE_HANDOFF')
        for (const childPrompt of childPrompts) {
          expect(childPrompt).toContain('Prove two fresh Ralph rounds through the shipped headless app.')
          expect(childPrompt).not.toContain('Run a two-round fresh-agent Ralph loop')
        }
        for (const records of childRecords) {
          const calls = records.filter(record => record.type === 'tool/call')
          expect(calls.map(record => (record.data as JsonObject | undefined)?.name))
            .toEqual(['structured_output'])
        }
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('delivers a continuable child result without parent polling', async () => {
    const parentReplay = join(settlementScenarioDir, 'parent.replay.jsonl')
    const parentOverride = join(settlementScenarioDir, 'parent.override.json')
    const childReplay = join(settlementScenarioDir, 'child.replay.jsonl')
    const childExpected = join(settlementScenarioDir, 'child.expected.jsonl')
    const streamExpected = join(settlementScenarioDir, 'stream-json.expected.jsonl')
    const task = 'Start one continuable background subagent and answer from its completion notice. Do not call list_agents, send_message, job_output, or job_list.'
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'continuable settlement headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-subagent-settlement-',
      binScript,
      libBinScript: binScript,
      configPath: settlementConfigPath,
      binArgs: [settlementConfigPath, task],
      tsconfigPath,
      env: {
        // The override fully supplies the parent script; the child fixture
        // remains separate so replay binds it to the fresh child Session.
        DSH_SNAPSHOT_FILE: parentReplay,
        DSH_SNAPSHOT_OVERRIDE: parentOverride,
        DSH_SNAPSHOT_CHILD_FILES: childReplay,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(2)
        const parent = logs.find(log => typeof log.header.parentSession !== 'string')
        const child = logs.find(log => typeof log.header.parentSession === 'string')
        if (parent === undefined || child === undefined) throw new Error('missing persisted parent or child log')

        const parentRecords = parseJsonl(parent.content)
        const calls = parentRecords.filter(record => record.type === 'tool/call')
        expect(calls.map(record => (record.data as JsonObject | undefined)?.name)).toEqual(['subagent'])
        const callArguments = (calls[0]?.data as JsonObject | undefined)?.arguments
        if (typeof callArguments !== 'string') throw new Error('subagent call did not persist its arguments')
        expect(JSON.parse(callArguments)).not.toHaveProperty('run_in_background')

        const notices = parentRecords.flatMap((record) => {
          if (record.type !== 'agent/inbox/spliced') return []
          const inserted = (record.data as JsonObject | undefined)?.inserted
          if (!Array.isArray(inserted)) return []
          return (inserted as JsonObject[]).filter((message) => {
            const source = message.source as JsonObject | undefined
            return source?.kind === 'subagent-settled'
          })
        })
        expect(notices).toHaveLength(1)
        expect(JSON.stringify(notices[0])).toContain('CHILD_RESULT')

        const context = contextFromLogs([parent.content, child.content])
        const normalizedChild = scrubRequestHeaders(normalizeSessionLog(child.content, context))
        if (refreshing) await writeFile(childExpected, normalizedChild)
        expect(normalizedChild).toBe(await readFile(childExpected, 'utf8'))
        expect(normalizedChild).toContain('CHILD_RESULT')
        expect(normalizedChild).not.toContain('"name":"report"')
      },
    })

    expect(result.stderr).toBe('')
    const records = parseJsonl(result.stdout)
    expect(records.at(-1)).toMatchObject({
      type: 'result',
      finalResponse: 'PARENT_RECEIVED_CHILD_RESULT',
    })
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  it('replays persistent PTY tools through the one-shot app', async () => {
    const input = JSON.parse(await readFile(join(ptyScenarioDir, 'input.json'), 'utf8')) as {
      steps?: { op?: unknown; text?: unknown }[]
    }
    const prompt = input.steps?.find(step => step.op === 'prompt')?.text
    if (typeof prompt !== 'string') throw new Error('pty-tools input has no prompt step')
    let expectedSession = await readFile(ptySessionFixture, 'utf8')
    let runCwd = ''
    const result = await runLoaderSmoke({
      label: 'headless persistent PTY snapshot',
      tempDirPrefix: 'headless-snapshot-pty-',
      binScript,
      libBinScript: binScript,
      configPath: ptyConfigPath,
      binArgs: [ptyConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: ptySessionFixture,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const actual = logs[0]
        if (actual === undefined) throw new Error('headless PTY snapshot did not persist its session')
        const actualContext = contextFromLogs([actual.content])
        if (refreshing) {
          const harvested: HarvestedLog = {
            id: String(actual.header.id),
            createdAt: Number(actual.header.createdAt),
            content: actual.content,
          }
          const replacements = refreshFixtureReplacements([harvested], [expectedSession])
          expectedSession = tokenizeSessionFixtureCwd(
            stabilizeRefreshLog(actual.content, expectedSession, replacements, actualContext),
          )
          await writeFile(ptySessionFixture, expectedSession)
        }
        const expectedContext = contextFromLogs([expectedSession])
        expect(scrubRequestHeaders(normalizeSessionLog(actual.content, actualContext)))
          .toBe(scrubRequestHeaders(normalizeSessionLog(expectedSession, expectedContext)))
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(ptyStreamExpected, normalized)
    expect(normalized).toBe(await readFile(ptyStreamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  itGithub('replays the gh-backed pull-request tools through the one-shot app', async () => {
    const prompt = await scenarioPrompt(githubScenarioDir, 'github-tools')
    const streamExpected = join(githubScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    await chmod(fakeGhPath, 0o755)
    const result = await runLoaderSmoke({
      label: 'github pull-request tools headless stream-json snapshot',
      tempDirPrefix: 'headless-snapshot-github-tools-',
      binScript,
      libBinScript: binScript,
      configPath: githubConfigPath,
      binArgs: [githubConfigPath, prompt],
      tsconfigPath,
      env: {
        DSH_SNAPSHOT: 'replay',
        DSH_SNAPSHOT_FILE: join(githubScenarioDir, 'session.jsonl'),
        DSH_SNAPSHOT_OVERRIDE: join(githubScenarioDir, 'replay.override.json'),
        // The stand-in `gh` goes first so the tools resolve it exactly as they
        // resolve a real one — through the subprocess seam's PATH lookup.
        PATH: `${dirname(fakeGhPath)}${delimiter}${process.env.PATH ?? ''}`,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
      },
      prepare: (cwd) => { runCwd = cwd },
      inspect: async (cwd) => {
        const logs = await persistedLogs(cwd)
        expect(logs).toHaveLength(1)
        const records = parseJsonl(logs[0]?.content ?? '')
        expect(records.filter(record => record.type === 'tool/call')
          .map(record => (record.data as JsonObject | undefined)?.name))
          .toEqual(['gh_pr_view', 'gh_pr_diff', 'gh_pr_create'])
        const resultText = (record: JsonObject): string => JSON.stringify(record.data)
        const results = records.filter(record => record.type === 'tool/result')
        expect(results).toHaveLength(3)
        // The read pair succeeds through the real spawn; only the outward call
        // fails, and as a DENIAL rather than a gh failure — this composition
        // mounts no approval channel, so the ask cannot be answered.
        expect(resultText(results[0] as JsonObject)).toContain('feat/github-tools -> master')
        expect(resultText(results[1] as JsonObject)).toContain('Diff truncated at the maxDiffBytes cap of 64 bytes')
        expect(resultText(results[2] as JsonObject))
          .toContain('gh_pr_create publishes a new pull request to GitHub')
      },
    })

    expect(result.stderr).toBe('')
    const normalized = normalizeHeadlessStream(result.stdout, runCwd)
    if (refreshing) await writeFile(streamExpected, normalized)
    expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)

  itGithub('reports the install remediation when gh is not on PATH', async () => {
    const prompt = await scenarioPrompt(githubMissingScenarioDir, 'github-missing-gh')
    const streamExpected = join(githubMissingScenarioDir, 'stream-json.expected.jsonl')
    let runCwd = ''
    // An empty directory this scenario owns and removes, so a stale one can
    // never leak a `gh` into the run that is supposed to find none.
    const emptyPathDir = await mkdtemp(join(tmpdir(), 'dsh-snapshot-empty-path-'))
    try {
      const result = await runLoaderSmoke({
        label: 'github missing-gh headless stream-json snapshot',
        tempDirPrefix: 'headless-snapshot-github-missing-',
        binScript,
        libBinScript: binScript,
        configPath: githubConfigPath,
        binArgs: [githubConfigPath, prompt],
        tsconfigPath,
        env: {
          DSH_SNAPSHOT: 'replay',
          DSH_SNAPSHOT_FILE: join(githubMissingScenarioDir, 'session.jsonl'),
          DSH_SNAPSHOT_OVERRIDE: join(githubMissingScenarioDir, 'replay.override.json'),
          // An empty PATH is what a host without `gh` looks like to the seam's
          // lookup; the child itself is launched from an absolute Node path.
          PATH: emptyPathDir,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' '),
        },
        prepare: (cwd) => { runCwd = cwd },
        inspect: async (cwd) => {
          const logs = await persistedLogs(cwd)
          const records = parseJsonl(logs[0]?.content ?? '')
          const failures = records.filter(record => record.type === 'tool/result'
            && (record.data as JsonObject | undefined)?.error !== undefined)
          expect(failures).toHaveLength(1)
          expect((failures[0]?.data as JsonObject | undefined)?.error).toMatchObject({ code: 'GH_NOT_INSTALLED' })
        },
      })

      expect(result.stderr).toBe('')
      const normalized = normalizeHeadlessStream(result.stdout, runCwd)
      if (refreshing) await writeFile(streamExpected, normalized)
      expect(normalized).toBe(await readFile(streamExpected, 'utf8'))
    } finally {
      await rm(emptyPathDir, { recursive: true, force: true })
    }
  }, LOADER_SMOKE_TEST_TIMEOUT_MS)
})
