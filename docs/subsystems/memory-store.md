# Memory Store

English | [中文](memory-store.zh.md)

The durable memory seam — a [capability seam](../glossary.md#capability-seam) that keeps one workspace's notes so a later session starts knowing what an earlier one learned. Four packages ship today across the seam's three roles: the Service Definition ([dsh-memory](../../packages/memory/memory), `ctx.memoryStore`), one Service Provider ([dsh-memory-local](../../packages/memory/memory-local), owner-private per-workspace files below `DSH_HOME`), and two Consumers — the model-facing `memory` tool, which is what stores a note (§ Consumers), and [dsh-memory-context](../../packages/memory/memory-context), which loads `MEMORY.md` into the request (§ Loading the index). The Service Definition and provider are separate packages because a synced or remote note store is the anticipated second provider.

Memory is not [agent instructions](../../packages/context/agent-instructions) and not a [spill](spill.md). Agent instructions are files a human wrote and checked in, which the harness reads and never writes; a spill is oversized tool output the model retrieves by locator, with no name and no lifetime beyond its session. Memory is the third thing: notes the *model* writes for its own later self, named by it, stored outside the working tree so they survive a clean checkout and never land in a commit.

Source: [`packages/memory/memory/src/types.ts`](../../packages/memory/memory/src/types.ts)

## Roots and names

`root(cwd)` is total and performs no durable write: naming a workspace that has never stored a note yields a root whose `list` is empty and whose `read` answers `undefined`. Absence is the ordinary first-session state, not a failure, which is why the seam has no not-found error code. Two calls naming the same directory — by any spelling that resolves to it — yield roots over the same notes, and two calls naming different directories never do.

`MEMORY_NAME_PATTERN` (`^[A-Za-z0-9_-]+\.md$`) is the only spelling any implementation accepts, and `ensureMemoryName` is what every implementation calls **before** building a path, so a refused name never reaches storage. An accepted name is one path component of ASCII letters, digits, `_`, and `-` followed by `.md`: no separator, dot-segment, drive letter, NUL, whitespace, or non-ASCII character can appear, so it can never traverse out of a root, name a dotted control entry, or spell one note two ways under Unicode normalization.

`MEMORY_INDEX_NAME` is `MEMORY.md`, the one note a deployment loads on every request. The seam fixes the name only; the content is the model's own.

Names are case-sensitive logically — `Deploy.md` and `deploy.md` are two notes — but must not collide physically. `caseCollision(name, stored)` reports the stored entry a new name would alias, and a write that would create one is refused: on a case-insensitive filesystem the second write silently replaces the first, and the same store read on a case-sensitive host would then hold two notes where the writer believed it kept one.

```ts type-equiv
/** One stored memory file, as a listing reports it. */
interface MemoryEntry {
  /** The file's name, matching the seam's accepted spelling. */
  name: string
  /** Exact UTF-8 byte length of the file's current content. */
  bytes: number
}
```

## Reading and writing

```ts type-equiv
/**
 * One workspace's memory files. Obtained from {@link MemoryStore.root} and
 * scoped to the directory the caller named: no operation on a root can reach
 * another workspace's memory.
 */
interface MemoryRoot {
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
```

`write` replaces a note in FULL and publishes it atomically: a failed write leaves the previous content readable, and a concurrent reader observes either the old or the new content, never a partial one. There is no append and no partial edit, so a caller that wants to add one fact sends the whole note.

`indexPath` is available without I/O so a caller can name the file it is about to load or offer to a user, before deciding whether to read it.

## The log record

```ts type-equiv
/** One memory write, as recorded in the session log. */
interface MemoryWrittenEventData {
  /** Name of the file whose content was replaced. */
  readonly name: string
  /** Exact UTF-8 byte length of the content that was written. */
  readonly bytes: number
  /** Lower-case hex SHA-256 of the written content's UTF-8 bytes. */
  readonly digest: string
}
```

`memory/written` is a log-only, non-surface event marked `ignorable` in the envelope: losing it cannot change how the rest of the log reconstructs. The content itself stays in the store, so replaying the log never re-admits memory bytes into the model transcript; the digest is what lets a reader tell whether a later session read back the same content this write stored. The seam declares the event; [dsh-tool-memory](../../packages/memory/tool-memory) is its only producer, appending one record per successful write.

The seam's invariant companion asserts the relationship the seam owns: within one session's log, two records carrying one digest report one byte length, because the digest is defined over the exact bytes the count measures. A disagreement means one record does not describe what was stored, and a reader comparing a file's digest against the log would blame the store for a record's error.

## Failures

```ts type-equiv
/**
 * Every reason a memory operation fails.
 *
 * Closed on purpose. These name storage-substrate-neutral conditions — a
 * remote note store refuses a malformed name, an aliasing name, and an
 * over-cap body for the same reasons a filesystem does — so a sixth member is
 * the seam's decision, not a provider's. Consumers switch on the code and end
 * in `assertNever`, which an open union would make impossible.
 *
 * Absence is NOT a failure: {@link MemoryRoot.read} answers `undefined` for a
 * name nothing is stored under, because a memory file that was never written
 * is the ordinary first-session state.
 */
type MemoryErrorCode =
  /** The name does not match the accepted memory-file spelling. */
  | 'INVALID_MEMORY_NAME'
  /** A stored entry differs from the requested name only by letter case. */
  | 'MEMORY_NAME_CONFLICT'
  /**
   * The text exceeds the implementation's configured per-file byte cap. The
   * cap is the implementation's, so the seam cannot state it: instead every
   * implementation MUST name the refused file, the attempted byte count, and
   * the cap in this error's `message`, and MUST keep host paths out of it, so
   * a Consumer may pass that message to a model and teach it the deployment's
   * limit. The name is required because one `write` call is not the only thing
   * a Consumer may have in flight — a Code Mode sub-dispatch writing several
   * notes gets one message per refusal, and an unnamed one says which cap was
   * hit but not which note to shorten.
   */
  | 'MEMORY_TOO_LARGE'
  /** Stored memory could not be read, for a reason other than absence. */
  | 'MEMORY_READ_FAILED'
  /** The backend refused or failed the write; the previous content is unchanged. */
  | 'MEMORY_WRITE_FAILED'
```

The per-note byte cap is deliberately not the seam's: an implementation configures it. The seam therefore cannot state the limit, and instead obliges every implementation to name the refused file, the attempted byte count, and the cap in the `MEMORY_TOO_LARGE` message and to keep host paths out of it. That obligation is what lets the tool pass the message through, so the model learns the deployment's limit from the refusal alone.

## Consumers

Two Consumers ship, and a deployment mounts them independently: an agent may keep notes without loading them into every request, or load an index maintained by other means.

[dsh-tool-memory](../../packages/memory/tool-memory) is the writing Consumer: the model-facing `memory` tool with `read`, `write`, and `list` commands. The tool and its `tool:memory` prompt section both register under `ctx.inject(['memoryStore'], …)`, so a composition without a backend gets neither — a permanently refusing tool would spend catalog tokens saying so, and a prompt telling the model to keep an index it cannot write would be worse than silence.

The tool resolves the workspace from `agent.session.header.cwd`, falling back to the process directory. A `write` requires an owning agent session because it must be logged where it happened; `read` and `list` log nothing and do not.

## Loading the index

[dsh-memory-context](../../packages/memory/memory-context) is the loading Consumer, and it is what makes a note reach a later session without the model asking. The first entering `agent/pre-step` batch of a session carries `MEMORY.md` as one durable user-role message inside a plugin-owned `<system-reminder>` frame, folded in right after the claimed prompt. It registers under the same optional injection, so without a backend it is inert.

After that first message, another enters only when the stored content differs from what the session can still see. The comparison is between the SHA-256 digest the visible message's typed `memory-context` source carries — the seam's own hash over the same UTF-8 bytes `memory/written` records — and the digest of the content the store answers with, so model-visible text needs no hidden marker and a resumed session recovers its state from its own log. Three things produce a further message: a write in this session, compaction shadowing the message, and a resumed session finding content edited while it was closed.

The update trigger is the seam's own `memory/written` record rather than a tool result: the record exists only after a write succeeded, it is appended to the log of the session that made it — so a matching name is already the right workspace — and a Code Mode sub-dispatch produces it too. There is no watcher, so a write from another session in the same workspace becomes visible at this session's next read, normally its next start.

`maxBytes` (default 16 KiB) bounds the COMPLETE message, frame and notice included, and is refused at load below the smallest message the renderer can emit, because a budget no content fits in is a permanently inert deployment. Content above it is truncated at a line boundary and the message says which byte counts were involved; the source's digest still identifies the complete content, so a later session that reads the same file back is not told the truncated prefix is new. Because memory is model-written text framed by the harness, a literal `</system-reminder>` in the content is escaped and the code fence is one backtick longer than the longest backtick run inside it.

The package's invariant companion asserts what this Consumer owns: within one session's log, two consecutive memory messages carrying one digest while the earlier is still on the surface means a session paid for the same bytes twice, and a message may carry at most the bytes the `memory/written` record under its digest stored.

## The local provider

[dsh-memory-local](../../packages/memory/memory-local) roots its store at `<DSH_HOME>/memory` and gives each workspace one 0700 directory holding one 0600 file per note. The directory name is the full SHA-256 hex of the canonical workspace path: the path itself can exceed a filesystem's name length, carries separators, and would reveal what a user is working on to anyone who can list the memory root. The digest is not truncated, because a collision would silently merge two workspaces' memory.

The canonical path is `fs.realpathSync.native` of the workspace, so a session started through a symlinked checkout reaches the same memory as one started through its target. The native implementation is used rather than Node's JavaScript `realpath`, which lexically collapses `..` before resolving a preceding symlink on some platforms — the same reason the [sandbox](sandbox.md) root derivation uses it. A directory that does not exist cannot be canonicalized, so its lexically resolved spelling is used instead; distinct spellings still produce distinct keys, so the fallback can never merge two workspaces.

Each write runs its case-collision check and its publish under `withFileLock` on the target file, and publishes through `writeFileAtomic` (exclusive-create sibling at 0600, renamed over the target). `DSH_HOME` is machine-shared and one workspace's memory is reachable from every session, so unsynchronized writers would each publish a complete body over the other's with no defined order; readers stay lock-free because the rename commit is atomic. The lock also closes the case-collision race where it matters: a case-insensitive filesystem resolves `Deploy.md.lock` and `deploy.md.lock` to one file, so the two writers serialize.

`maxMemoryFileBytes` (default 64 KiB) caps one note's UTF-8 byte length and is a validated config field, so a deployment changes it from `cordis.yml` and a non-positive or fractional value fails when the plugin loads.

```ts type-equiv
/** Local memory backend configuration. */
interface Config {
  /** Explicit harness home; omitted follows `DSH_HOME`, then `~/.dsh`. */
  dshHome?: string
  /** Maximum UTF-8 bytes accepted for one memory file's content. */
  maxMemoryFileBytes?: number
}
```

`list` orders ascending by UTF-16 code unit rather than a collator, so the listing a model reads does not change with the host's locale. Any entry outside the accepted name pattern — including the writer lock's own `<name>.lock` siblings — is not this store's file and never appears.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxmemorystore--memorystore-abstract-seam"></a>

### `ctx.memoryStore` — `MemoryStore` (abstract seam)

Abstract memory storage service. Subclass, implement root, then load the subclass as a plugin — it registers as `ctx.memoryStore` (one implementation per context; loading a second throws, cordis' standard duplicate-service behavior).

Semantics every implementation must honor:

- root is total and performs no durable write: naming a workspace that has never stored a memory yields a root whose `list` is empty and whose `read` answers `undefined`.
- Two calls naming the same directory — by any spelling that resolves to it — yield roots over the same stored files, and two calls naming different directories never do. Memory does not cross workspaces.
- `write` replaces the named file's content in FULL and publishes it atomically: a failed write leaves the previous content readable, and a concurrent reader observes either the old or the new content, never a partial one.
- Every name entering `read`, `write`, or a listing is validated with ensureMemoryName BEFORE it is joined onto any storage location.

```ts cordis-catalog
/**
 * The memory files belonging to one workspace.
 * @param cwd - the workspace directory whose memory is wanted; implementations canonicalize it.
 * @returns that workspace's root; distinct spellings of one directory share a root.
 */
abstract root(cwd: string): MemoryRoot
```

Source: [`packages/memory/memory/src/index.ts:75`](../../packages/memory/memory/src/index.ts)
<!-- END GENERATED cordis-surface -->
