import { describe, expect, it } from 'vitest'
import {
  MEMORY_INDEX_NAME,
  MEMORY_NAME_PATTERN,
  MemoryError,
  caseCollision,
  ensureMemoryName,
  isMemoryName,
} from '@deepseek-ai/dsh-memory'

describe('memory name vocabulary', () => {
  it('accepts the index and ordinary topic names', () => {
    for (const name of [MEMORY_INDEX_NAME, 'a.md', 'Deploy.md', 'build-notes.md', 'api_v2.md', '0.md']) {
      expect(isMemoryName(name)).toBe(true)
      expect(ensureMemoryName(name)).toBe(name)
    }
  })

  it('refuses every spelling that could leave the workspace root or name something other than a note', () => {
    const rejected = [
      '../MEMORY.md',
      '..%2fMEMORY.md',
      'notes/../../MEMORY.md',
      'sub/dir.md',
      'sub\\dir.md',
      '/etc/passwd.md',
      'C:\\Windows\\notes.md',
      '.md',
      '..md',
      'notes.md.',
      'notes.txt',
      'notes',
      'notes.MD',
      'note s.md',
      'note\u0000.md',
      'nöte.md',
      '',
    ]
    for (const name of rejected) {
      expect(isMemoryName(name)).toBe(false)
      expect(() => ensureMemoryName(name)).toThrow(MemoryError)
    }
  })

  it('names the accepted pattern in the refusal so a caller can correct the spelling', () => {
    let raised: unknown
    try {
      ensureMemoryName('../escape.md')
    } catch (error) {
      raised = error
    }
    expect(raised).toBeInstanceOf(MemoryError)
    expect((raised as MemoryError).code).toBe('INVALID_MEMORY_NAME')
    expect((raised as MemoryError).message).toContain(MEMORY_NAME_PATTERN.source)
  })

  it('reports the stored entry a new name would alias on a case-insensitive filesystem', () => {
    expect(caseCollision('memory.md', ['MEMORY.md'])).toBe('MEMORY.md')
    expect(caseCollision('Notes.md', ['MEMORY.md', 'notes.md'])).toBe('notes.md')
    // A byte-identical name is a rewrite of that entry, not a collision.
    expect(caseCollision('MEMORY.md', ['MEMORY.md'])).toBeUndefined()
    expect(caseCollision('notes.md', ['MEMORY.md'])).toBeUndefined()
    expect(caseCollision('notes.md', [])).toBeUndefined()
  })
})
