# Agent Note: Loading MEMORY.md into the request

Status: implemented

English | [中文](2026-08-14-memory-context-injection.zh.md)

## Problem

The [memory capability](2026-08-14-memory-capability.md) shipped storage and a tool, and left the loop open: nothing put a stored note into a request, so a later session saw one only if its model thought to call `memory read`. A model that does not know a workspace has memory does not ask for it, so the prompt section was asking for an index nothing read. Both mounts shipped disabled for exactly that reason.

## Decision

`@deepseek-ai/dsh-memory-context` is the loading Consumer: the first entering `agent/pre-step` batch of a session carries `MEMORY.md` as ONE durable user-role message inside a plugin-owned `<system-reminder>` frame, folded in right after the claimed prompt. After that, a message enters only when the stored content differs from what the session can still see.

The sibling [`dsh-agent-instructions`](../../../../packages/context/agent-instructions) had already solved every hard problem here for a harder case (a discovered chain of files, refreshed by filesystem touches), so this package copies its mechanics at one-file scale and diverges only where the smaller problem makes a different answer correct.

### Copied from the sibling

**Claim-and-fold at the pre-step.** The listener runs after `next()`, and splices its message in after the last claimed message, so the direct prompt precedes it and driver-appended runtime context follows it. A rejected decision and an empty first-step batch inject nothing, because an empty first entry owns a no-step turn and memory must not become a standalone request.

**State in a typed message source, not in the text.** Each message carries a `memory-context` source with the digest of the COMPLETE stored content, the bytes carried, and `baseline: true` on the first. Model-visible text has no hidden marker, and a resumed process recovers everything from its own durable log.

**Comparison against the VISIBLE surface.** The digest is compared with the latest memory message still on `session.surface`, which is what makes compaction re-arm fall out for free: once compaction shadows the message, its content is no longer context the model reads, so the next entering step composes it again.

**Escaping the plugin-owned frame.** A literal `</system-reminder>` in stored content is rewritten. Memory is text the MODEL wrote, so this matters more here than for checked-in instruction files: without it, a note could close the frame and speak outside it.

**Silent inertness without the provider.** The listener registers under `ctx.inject(['memoryStore'], …)`, the same stance the sibling takes on `ctx.fs`. Misconfiguration-fails-loud does not apply to an optional capability: a tree that never opted into memory has no index to load, and failing its load would deny it a composition it deliberately chose.

### Diverged from the sibling

**The update trigger is `memory/written`, not `tools/result`.** The seam's own record is the commit point — it exists only after a write succeeded, and it is appended to the log of the session that made it, so a matching name is already the right workspace, with no arguments to parse and no cwd to re-derive. A Code Mode sub-dispatch produces the same record, so that path needs no separate handling. The sibling watches tool results because a filesystem touch has no commit-point event of its own; memory does.

**No inbox projection.** The sibling queues into `agent.inbox.nextStep` because its refresh is asynchronous and happens outside the pre-step. Here the composition is one store read inside the listener, so a message that cannot enter this step is simply recomposed at the next one, and there is no pending copy to reconcile.

**A digest pair keeps the store out of the hot path.** In memory, a session holds only the digest it last entered and whether a write has happened since. While the visible message accounts for the last read, an entering step performs NO I/O — which is the difference between a local file and a network round-trip per step for the anticipated remote provider.

**No baseline identity.** The sibling re-composes when discovery, precedence, or budget configuration changes, because those change which files a baseline means. Here the only inputs are the workspace and the budget: a message already in history keeps the truncation it was built with, and the next content change carries the new budget. The README records that.

**One hash, the seam's.** The sibling identifies instruction files by SHA-1. This package uses SHA-256 instead, because the seam already defines `memory/written` over SHA-256 of the same UTF-8 bytes: one hash across the capability makes a message and the write that stored its content joinable, which is what the invariant companion below checks. A second hash function would have made that check impossible to write and its documented guarantee false.

**A budget floor.** `maxBytes` is refused at load below the smallest message the renderer can emit — the frame around the longest intro with an empty fence. Above the floor an inert budget is content-dependent and correct; below it, no content could ever be injected, which is a misconfiguration.

**Truncation is per line.** The sibling drops whole broader files before truncating the most specific one at a byte boundary. There is one file here, so the only choice left is where to cut it, and a cut inside a line hands the model half a sentence to read as a whole fact. A budget too small for the first line therefore injects nothing at all.

### The message is the stored bytes, framed

The frame states that memory is guidance, not instructions, and that it never overrides system, developer, or direct user instructions — the same authority ordering the sibling states, because both carry text no human reviewed at request time. The content is fenced with a fence one backtick longer than the longest run inside it, so a note containing its own code blocks cannot break out.

A write in-session re-enters the whole index rather than nothing, so the transcript matches what the store holds and what the next session will load. The cost is real (a model that rewrites the index three times pays for it three times) and is recorded as a limitation rather than hidden.

## Alternatives considered

**Read the store at every pre-step.** Rejected: correct but pays I/O per step forever, including for the common workspace that has no memory at all. The digest pair plus the write signal gives the same answer with no steady-state reads.

**A file watcher, so another session's write appears live.** Rejected: it would make one session's context depend on another session's timing mid-turn, and the seam's storage location is machine-shared. A write from elsewhere lands at this session's next read, which is normally its next start — the same touch-driven rule the sibling documents.

**Put the index in the system prompt instead of a user message.** Rejected: the system prompt is assembled per request from static sections, so a mid-session change would rewrite the prefix and invalidate every cached token behind it. A durable user message is append-only and survives as history.

**Suppress the re-injection after the model's own write.** Rejected: it saves tokens by making the transcript disagree with the store, and the write may come from a subagent or a Code Mode program whose text this model never saw.

**Inject topic files the model is likely to need.** Deferred: choosing which one is relevant is a retrieval problem, and the index exists so the model can choose by name.

**Fail loud without `ctx.memoryStore`.** Rejected: see above — the capability is optional, and the sibling's stance on a missing `ctx.fs` is the precedent.

## Consequences

The memory loop closes: a note one session writes is what the next session starts with, proven by the `memory-context` headless snapshot, where a fresh session inherits an earlier note and the write it makes supersedes it in the same transcript.

All three rows stay `disabled: true` in the shipped bundles and the CLI preset. Enabling them changes what a LATER session's model reads, which is a deployment's decision to make rather than a default to inherit; the snapshot example composes them enabled so the assembled transcript is pinned today.

The package's invariant companion asserts what it owns: within one session's log, two consecutive memory messages carrying one digest while the earlier is still on the surface means the session paid for the same bytes twice, and a message may carry at most the bytes the `memory/written` record under its digest stored.

The remaining gaps are recorded in the package README: only the index is loaded, a single over-budget line yields no injection, a budget change alone does not recompose a visible message, and two sessions open on one workspace do not see each other's notes as they land.
