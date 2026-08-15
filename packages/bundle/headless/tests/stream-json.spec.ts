/** The supported stream-json frame format: verbatim event frames, one terminal result frame, loud frame failures. */

import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createStreamJsonWriter, type StreamJsonIo } from '../src/stream-json.ts'

/** One capture of everything a writer did to the process. */
interface Capture extends StreamJsonIo {
  out: string[]
  err: string[]
  exits: number[]
}

function capture(overrides: Partial<StreamJsonIo> = {}): Capture {
  const observed = { out: [] as string[], err: [] as string[], exits: [] as number[] }
  return {
    ...observed,
    stdout: { write: (chunk: string) => { observed.out.push(chunk); return true } },
    stderr: { write: (chunk: string) => { observed.err.push(chunk); return true } },
    exit: (code: number) => { observed.exits.push(code) },
    ...overrides,
  }
}

const turnStart: SessionEvent = { type: 'turn/start', seq: 4, time: 1_700_000_000_000, data: { turn: 1 } }

describe('stream-json writer', () => {
  it('writes one line per event carrying the session-log envelope verbatim', () => {
    const io = capture()
    const writer = createStreamJsonWriter(io)
    writer.event(turnStart)
    writer.event({ type: 'step/start', seq: 5, time: 2, data: { turn: 1, step: 1 } })
    expect(io.out).toEqual([
      '{"type":"event","event":{"type":"turn/start","seq":4,"time":1700000000000,"data":{"turn":1}}}\n',
      '{"type":"event","event":{"type":"step/start","seq":5,"time":2,"data":{"turn":1,"step":1}}}\n',
    ])
    expect(io.err).toEqual([])
    expect(io.exits).toEqual([])
    expect(writer.failed).toBe(false)
  })

  it('writes the terminal result frame', () => {
    const io = capture()
    createStreamJsonWriter(io).result({ finalResponse: 'done', turnEnd: 'completed' })
    expect(io.out).toEqual(['{"type":"result","finalResponse":"done","turnEnd":"completed"}\n'])
  })

  it('reports a closed-no-turn interval as a null turn end', () => {
    const io = capture()
    createStreamJsonWriter(io).result({ finalResponse: '', turnEnd: null })
    expect(io.out).toEqual(['{"type":"result","finalResponse":"","turnEnd":null}\n'])
  })

  it('fails loud on an unserializable event instead of skipping the frame', () => {
    const io = capture()
    const writer = createStreamJsonWriter(io)
    const circular: Record<string, unknown> = { turn: 1 }
    circular.self = circular
    writer.event({ type: 'turn/start', seq: 7, time: 3, data: circular } as unknown as SessionEvent)
    expect(writer.failed).toBe(true)
    expect(io.out).toEqual([])
    expect(io.err).toHaveLength(1)
    expect(io.err[0]).toContain('dsh: stream-json frame for session event "turn/start" (seq 7)')
    expect(io.exits).toEqual([1])
  })

  it('fails loud when the frame cannot reach stdout', () => {
    const io = capture({
      stdout: { write: () => { throw new Error('EPIPE: broken pipe') } },
    })
    const writer = createStreamJsonWriter(io)
    writer.event(turnStart)
    expect(writer.failed).toBe(true)
    expect(io.err[0]).toContain('EPIPE: broken pipe')
    expect(io.exits).toEqual([1])
  })

  it('writes nothing more once a frame has failed', () => {
    const io = capture()
    const writer = createStreamJsonWriter(io)
    writer.event({ type: 'turn/start', seq: 7, time: 3, data: { turn: 1n } } as unknown as SessionEvent)
    writer.event(turnStart)
    writer.result({ finalResponse: 'done', turnEnd: 'completed' })
    expect(io.out).toEqual([])
    expect(io.err).toHaveLength(1)
    expect(io.exits).toEqual([1])
  })

  it('reports an unserializable result frame', () => {
    const io = capture()
    const writer = createStreamJsonWriter(io)
    writer.result({ finalResponse: 'x', turnEnd: 1n as unknown as 'completed' })
    expect(writer.failed).toBe(true)
    expect(io.out).toEqual([])
    expect(io.err[0]).toContain('dsh: stream-json result frame')
    expect(io.exits).toEqual([1])
  })

  it('stringifies a non-Error frame failure', () => {
    const io = capture({
      stdout: { write: () => { throw 'stdout is gone' } },
    })
    const writer = createStreamJsonWriter(io)
    writer.result({ finalResponse: 'x', turnEnd: 'completed' })
    expect(io.err[0]).toContain('stdout is gone')
  })
})
