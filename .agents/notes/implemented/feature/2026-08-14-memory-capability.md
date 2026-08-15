# Agent Note: Memory seam, local provider, and the memory tool

Status: implemented

English | [中文](2026-08-14-memory-capability.zh.md)

## Problem

The harness forgot everything between sessions. It reads instruction files a human wrote and checked in ([`dsh-agent-instructions`](../../../../packages/context/agent-instructions)), but nothing the agent itself learns survives the session that learned it: how this project's tests are actually run, which command the maintainer prefers, that a directory is generated and must not be edited. Every session rediscovers the same facts, spending tokens and tool calls on work a previous session already did.

The adjacent storage seams solve different problems. [`dsh-spill`](../../../../packages/spill/spill) owns oversized tool output the model retrieves by locator, with no name and no lifetime beyond its session. [`dsh-attachment`](../../../../packages/attachment/attachment) owns immutable binary the model *consumes*, addressed by content digest, so a rewrite is a different object. Writing notes into the working tree was the other obvious option and is worse than nothing: they would land in commits, be wiped by a clean checkout, and mix machine-written state into a human-reviewed repository.

## Decision

Ship the storage and tool halves of the capability as a three-package family.

`@deepseek-ai/dsh-memory` is the Service Definition on `ctx.memoryStore`, with one operation: `root(cwd)` returns a `MemoryRoot` — `indexPath`, `read`, `write`, `list` — scoped to one workspace. It owns the accepted note names, the `MEMORY.md` index name, `MemoryError` with its closed `code`, and the `memory/written` log event.

`@deepseek-ai/dsh-memory-local` is the first Service Provider: one owner-private 0700 directory per workspace below `<DSH_HOME>/memory`, one 0600 file per note.

`@deepseek-ai/dsh-tool-memory` is the Consumer: the model-facing `memory` tool with `read`, `write`, and `list`, plus the `tool:memory` prompt section that tells the model what is worth saving.

### The root is per workspace, and that is the whole scope

A memory root is keyed to one directory, and no operation on a root can reach another's. This is the decision that makes memory safe to write without review: a fact learned in one checkout cannot leak into an unrelated project's context, so the failure mode of a wrong note is bounded to the workspace that produced it.

`root(cwd)` is synchronous and performs no durable write, so a caller can name `indexPath` — the file it is about to load or offer — without awaiting anything or creating a directory for a workspace that never stores a note. Absence is the ordinary first-session state, which is why `read` answers `undefined` rather than raising, and why the closed error union deliberately has no not-found member.

The local provider keys the directory by the full SHA-256 of the canonical workspace path. The path itself is unusable as a directory name: it carries separators, can exceed a filesystem's name length, and would tell anyone who lists the memory root what the user is working on. The digest is not truncated, because a collision silently merges two workspaces' memory and 64 characters cost nothing.

Canonicalization is `realpathSync.native`, matching [`dsh-sandbox`](../../../../packages/sandbox/sandbox)'s root derivation and for the same reason: Node's JavaScript `realpath` lexically collapses `..` before resolving a preceding symlink on some platforms, while the native call follows the filesystem's own component-by-component lookup — which is what `chdir` and every tool operating in the workspace see. A session started through a symlinked checkout therefore reaches the same memory as one started through its target, and a case-insensitive filesystem reports one on-disk casing for both. A directory that does not exist cannot be canonicalized, so its lexically resolved spelling is used instead; distinct spellings still produce distinct keys, so the fallback can never merge two workspaces.

### Names are validated before a path exists, and may not alias by case

`^[A-Za-z0-9_-]+\.md$` is one path component and nothing else: no separator, dot-segment, drive letter, NUL, whitespace, or non-ASCII character survives it. Validation happens in the seam, called by every implementation **before** joining the name onto a storage location, so a traversing name never becomes a path at all rather than becoming one that a later check rejects. The refusal names the pattern, so a caller can correct the spelling from the message alone.

Names are case-sensitive logically — `Deploy.md` and `deploy.md` are two notes — but must not collide physically, so a write whose lowercase form matches a stored entry's is refused unless the names are byte-identical. Without the rule, one store is two different things depending on the host: a case-insensitive filesystem silently replaces the first note with the second, and the same directory read on a case-sensitive host holds two notes where the writer believed it kept one.

The writer lock closes the race on the platform where it matters. The lock is a sibling of the target file, so a case-insensitive filesystem resolves `Deploy.md.lock` and `deploy.md.lock` to one file and the two writers serialize — the second sees the first's entry. On a case-sensitive filesystem the two are genuinely separate files that cannot overwrite each other, so the check there only keeps the store readable on both kinds of host, and a simultaneous first write of each spelling can leave both. That is an accepted gap, recorded in the provider README.

### Writes are locked and atomic, through the shared utility

Every write runs its collision check and its publish under `withFileLock` on the target file and commits through `writeFileAtomic`, both from [`dsh-atomic-write`](../../../../packages/util/atomic-write). `DSH_HOME` is shared by every session and process on the machine, and this design deliberately makes one workspace's memory reachable from all of them, so "one process owns the store" is not available as an argument: two unsynchronized writers would each publish a complete body over the other's with no defined order.

The utility is used as-is rather than hand-rolling a staged write with its own fsyncs. `writeFileAtomic` documents crash durability as out of scope, which would matter if a note had a second file — a separate metadata record whose commit must be ordered after the body's. It does not: one note is one file, so the atomic rename alone gives a reader the old or the new content and nothing between, and there is no pair that could land half-written. Crash durability is therefore a genuine gap rather than a met requirement, and the honest consequence is a stale note after a crash, recorded in the README rather than papered over.

`mkdir`'s mode is masked by the umask and an existing directory keeps its own, so the memory root and each workspace directory are explicitly `chmod`ed to 0700. A world-readable location would let another local user read what an agent recorded about a project, or plant a file the next session loads as its own memory.

### The event records the write, not the note

`memory/written` carries the name, the byte count, and the SHA-256 of the content — never the content. The note stays in the store, so replaying a log never re-admits memory bytes into the model transcript, and a log stays the size of the writes rather than the size of the notes. The digest is what makes the record useful anyway: a reader can tell whether the file it reads back is still the content the record describes.

It is log-only, non-surface, and `ignorable`, appended by the tool at the commit point. The seam declares it because the seam owns the vocabulary a reader must interpret.

The seam's invariant asserts the relation the payload's own definition creates: within one session's log, two records carrying one digest report one byte length, because the digest is over the exact bytes the count measures. A disagreement means one record does not describe what was stored, and a reader comparing a file against the log would blame the store for a record's error. Comparison is per session because two sessions may legitimately write one workspace's memory and no order holds between their logs. The tool's invariant asserts production: every record is appended inside a `memory` tool call bracket, matched by tool NAME rather than package identity, because a deployment may mount a different Consumer under that name and the record would still belong to that call.

### The tool registers only with a store, and so does its prompt

Both the tool and the `tool:memory` section register under `ctx.inject(['memoryStore'], …)`. The store is what makes the capability exist, so a composition without one gets neither: a permanently refusing tool would spend catalog tokens on every request to say so, and a prompt telling the model to keep an index it cannot write would be worse than silence.

A `write` additionally requires an owning agent session, because it must be logged where it happened. `read` and `list` log nothing and do not require one; they read the process directory's notes when no session names a workspace.

### Both mounts ship disabled

The base bundles and the standard preset carry the rows `disabled: true`. Memory changes what a LATER session's model sees, and nothing in this change loads the index into a request — the prompt asks the model to maintain an index no Consumer reads automatically. Shipping the rows enabled would mean the model pays to write notes it can only get back by asking for them by name. The injection Consumer is what makes enabling them a decision worth making, and it is the next change; the snapshot example composes them enabled so the assembled transcript is pinned today.

## Alternatives considered

**Extend `dsh-attachment` with a per-workspace text namespace.** Rejected: attachment identity is the content digest, so rewriting a note would produce a different object and lose the name the model addresses it by — exactly the property memory must not have. Its admission path also decodes rasters, which text does not need.

**Write notes into the working tree (`.dsh/memory/`).** Rejected: they would land in commits or force a `.gitignore` edit in every repository, be wiped by a clean checkout, and put model-written state into a human-reviewed tree. Storing outside the tree is what makes memory the agent's own.

**One package for all three roles.** Rejected: a synced or remote note store is the anticipated second provider — a deployment whose sessions run on more than one machine needs one — and it must not take the filesystem backend's dependencies. Splitting the tool out separately follows the same rule the rest of the repository does for a model-facing Consumer.

**`list(): Promise<string[]>`, with the tool reading each note to size it.** Rejected: a listing would cost the full byte length of every stored note and would race a concurrent write. `MemoryEntry` carries the size the store already has from its own directory read.

**Return the byte count and digest from `write`.** Rejected: the store persists the caller's text verbatim, so the tool already knows both from the text it sent, and a returned count would be a second source that can disagree with the first. `write` stays `Promise<void>`.

**An `append` command.** Rejected for now: appending is a read-modify-write across a call boundary, so it needs either a store-side operation or the tool holding a lock across two calls. Full replacement is correct and costs the model the whole note in call tokens, which the README records as a limitation rather than hiding.

**A `delete` command.** Rejected: deletion is the one memory operation whose mistake is unrecoverable, and the model can already empty a note by writing over it. A store with no delete also needs no reasoning about what a concurrent reader of a removed name observes.

**Lowercase every name, or reject uppercase outright.** Rejected: `MEMORY.md` is the index name and is uppercase by convention that predates this seam, and silently folding a name means the listing shows the model something other than what it wrote. Refusing only the aliasing write keeps both hosts agreeing about what is stored.

**Truncate the workspace digest to 12 or 16 hex characters**, as `dsh-spill-local` does for a session id. Rejected: a spill directory's collision is scoped to one session's temporary output, while a memory collision silently merges two projects' durable notes. The full digest costs nothing a directory name cares about.

**An open `MemoryErrorCode` union.** Rejected: the five codes name storage-substrate-neutral conditions, so a remote provider fails for the same reasons, and an open union would deny every consumer an exhaustive switch forever.

## Consequences

An agent can now record what it learns about a workspace and read it back in a later session, and the identity, naming, and durability rules are settled before more Consumers depend on them. A remote provider is a drop-in.

The cost is a capability that is only half-reachable: nothing loads `MEMORY.md` into a request, so the model sees a note only when it asks for one, and the prompt section asks it to maintain an index no Consumer reads automatically. That is why both mounts ship disabled. Nothing garbage-collects, so a workspace directory outlives the checkout it was keyed to — deliberate, because a checkout can be removed and restored while its memory stays valid, but it means an unreachable directory is never reclaimed. Concurrent writers of one note are ordered, not merged, so the later body wins whole. A crash immediately after a write can lose the newest content while leaving the previous note intact, because the atomic rename does not fsync. And a killed writer leaves `<name>.lock` behind, which a contender refuses to delete because file age cannot prove its owner is gone; clearing it is an operator action.

`LogIntent` — the `session.append()` parameter that carries `ignorable` — is what `memory/written` needs to mark itself skippable, because the envelope offered no non-surface option. Its hunk is a byte-identical copy of the one the safety-floor workstream introduces, carried here so this branch builds standalone rather than invented by it. The [session subsystem page](../../../../docs/subsystems/session.md) documents the parameter and counts `memory/written` third among the producers declared across the in-flight workstreams, after `approval/auto-review` and `artifact/saved`. That count assumes the safety-floor and artifacts branches merge before this one; a different merge order renumbers that sentence and nothing else.
