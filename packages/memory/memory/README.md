# @deepseek-ai/dsh-memory

English | [中文](README.zh.md)

The durable memory seam. `ctx.memoryStore.root(cwd)` returns one workspace's `MemoryRoot`: `read` returns one note's complete content or `undefined`, `write` replaces one note in full, `list` names every stored note with its byte length, and `indexPath` names the always-loaded index without touching the filesystem.

Memory is per workspace and never crosses one. Two calls naming the same directory — by any spelling that resolves to it — share a root; two calls naming different directories never do. `root` performs no durable write, so naming a workspace that has never stored a note yields a root whose `list` is empty and whose `read` answers `undefined`. Absence is the ordinary first-session state, not a failure.

## Names

`MEMORY_NAME_PATTERN` (`^[A-Za-z0-9_-]+\.md$`) is the only spelling any implementation accepts, and `ensureMemoryName` is what every implementation calls **before** building a path — so a refused name never reaches storage at all. An accepted name is one path component of ASCII letters, digits, `_`, and `-` followed by `.md`: no separator, dot-segment, drive letter, NUL, whitespace, or non-ASCII character can appear, so it can never traverse out of a root, name a dotted control entry, or spell one note two ways under Unicode normalization.

`MEMORY_INDEX_NAME` is `MEMORY.md`, the one note a deployment loads on every request. The seam fixes only the name; the content is the model's own.

Names are case-sensitive logically — `Deploy.md` and `deploy.md` are two notes — but must not collide physically. `caseCollision` reports the stored entry a new name would alias, and a write that would create one is refused: on a case-insensitive filesystem the second write silently replaces the first, and the same store read on a case-sensitive host would then hold two notes where the writer believed it kept one.

## The log event

`memory/written` (`MemoryWrittenEventData`) is a log-only, non-surface `SessionEventMap` member marked `ignorable` in the envelope: losing it cannot change how the rest of the log reconstructs. The content itself stays in the store, so replay never re-admits memory bytes into the model transcript; the digest is what lets a reader tell whether a later session read back the same content this write stored. This package declares the event; the Consumer that appends it ships separately.

## Failures

`MemoryError.code` is typed `MemoryErrorCode`, a **closed** union the seam owns rather than free-form strings, so a consumer's switch can end in `assertNever`. The five members name storage-substrate-neutral conditions — a remote note store refuses a malformed name, an aliasing name, and an over-cap body for the same reasons a filesystem does — so adding a sixth is the seam's decision, not a provider's. Consumers route on `code`, never on the prototype chain, so a remote implementation may raise a structurally identical error of its own. Absence is deliberately not a code: `read` answers `undefined`.

The per-note byte cap is **not** the seam's: an implementation configures it. Because of that the seam cannot state the limit, so it obliges every implementation to name the attempted byte count and the cap in the `MEMORY_TOO_LARGE` message and to keep host paths out of it — which is what lets a Consumer pass that message to a model verbatim.

## Model Experience

None, as this seam registers no prompt, tool schema, or result; the model-facing memory tool is a separate Consumer.

#### KV Cache effect

No direct invalidation; a Consumer that puts memory content into a request owns any prefix change.

## Known Limitations and Deferred Work

- **No injection** — the seam stores notes and names the index, but nothing here loads that index into a model request. Until a Consumer does, memory is written and read only when the model asks.
- **No cross-workspace memory** — a fact learned in one checkout is unreachable from another, because a root is scoped to one directory. Sharing needs a second addressing scheme this seam does not define.
- **No automatic extraction** — nothing summarizes a session into memory; every note is written by an explicit call.
- **No garbage collection or retention** — nothing expires a stored note, because the session that would decide it is stale is usually not the one that wrote it.
- **Markdown notes only** — the accepted name ends in `.md`, so structured records (embeddings, tables) need their own vocabulary.
