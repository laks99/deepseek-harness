/** Durable memory vocabulary. @module @deepseek-ai/dsh-memory/types */

/** One stored memory file, as a listing reports it. */
export interface MemoryEntry {
  /** The file's name, matching the seam's accepted spelling. */
  name: string
  /** Exact UTF-8 byte length of the file's current content. */
  bytes: number
}

/**
 * One workspace's memory files. Obtained from {@link MemoryStore.root} and
 * scoped to the directory the caller named: no operation on a root can reach
 * another workspace's memory.
 */
export interface MemoryRoot {
  /**
   * Absolute path of this workspace's always-loaded index file. Available
   * without I/O so a caller can name the file it is about to load or offer.
   */
  readonly indexPath: string

  /**
   * Read one memory file's complete content.
   * @param name - the file's name; refused unless it matches the seam's accepted spelling.
   * @returns the content, or undefined when nothing is stored under that name.
   */
  read(name: string): Promise<string | undefined>

  /**
   * Replace one memory file's content in full.
   * @param name - the file's name; refused unless it matches the seam's accepted spelling.
   * @param text - the complete next content.
   * @returns completion once the content is durably visible to other readers.
   */
  write(name: string, text: string): Promise<void>

  /**
   * List every memory file stored for this workspace.
   * @returns the entries in ascending name order; empty when nothing is stored.
   */
  list(): Promise<MemoryEntry[]>
}

/** One memory write, as recorded in the session log. */
export interface MemoryWrittenEventData {
  /** Name of the file whose content was replaced. */
  readonly name: string
  /** Exact UTF-8 byte length of the content that was written. */
  readonly bytes: number
  /** Lower-case hex SHA-256 of the written content's UTF-8 bytes. */
  readonly digest: string
}
