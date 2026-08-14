# Agent Note: Artifact store seam and local provider

Status: implemented

English | [中文](2026-08-14-artifact-store.zh.md)

## Problem

The harness had no way for a model to produce a rendered deliverable with a stable identity. Everything it can write today is either a file in the workspace, which has no identity beyond its path and no version chain, or a session-log artifact the model cannot hand to a person. The two adjacent storage seams solve different problems: [`dsh-attachment`](../../../../packages/attachment/attachment) owns immutable binary the model *consumes* and is content-addressed, so rewriting an image is a different object; [`dsh-spill`](../../../../packages/spill/spill) owns oversized tool output the model *retrieves*, with a locator and no name, media type, or versioning.

A deliverable is a third thing: named text with a media type that a person opens, that the model can rewrite in place without the reader losing the old copy or needing a new link. Nothing in the harness expressed that.

## Decision

Ship the storage half of the capability as a two-package seam.

`@deepseek-ai/dsh-artifact` is the Service Definition on `ctx.artifactStore`, with three operations: `save` publishes one version, `read` returns the latest version verified against its record, and `list` returns every artifact's latest version, most recently updated first. It owns the branded `ArtifactId`, the `ARTIFACT_MEDIA_TYPES` text vocabulary, `ArtifactError` with its stable `code`, and the `artifact/saved` log event.

`@deepseek-ai/dsh-artifact-local` is the first Service Provider: one owner-private 0700 directory per artifact below `<DSH_HOME>/artifacts/v1`, one 0600 file per version, and `meta.json` as the published record.

### Identity names a chain, not a version

`ArtifactId` names an artifact's whole version chain. `save` mints one when the caller supplies none; passing one back publishes the next version and `read` is latest-wins. Passing an identifier that names no stored artifact is refused rather than treated as a creation, so a typo cannot silently start a second deliverable. This is the one decision that distinguishes the seam from attachment storage: an artifact keeps its identity across rewrites, which is what makes a link to it worth handing to a person.

The identifier is generated (25 lower-case base36 characters over 128 random bits) but is still validated on every entry, because it re-enters the process from a session log, a tool call, and later a URL. The accepted spelling has no separator, dot, or NUL, so a value that passes can never traverse out of the root or name the store's own `.staging` entry; `read` and `save` refuse everything else with `INVALID_ARTIFACT_ID` instead of resolving it against storage.

### Choosing a version is locked; the record's rename is the publish point

Choosing the next version is a read-modify-write, so the cycle runs under `withFileLock` from `dsh-atomic-write`, keyed on the artifact's own `meta.json`. `DSH_HOME` is shared by every session and process on the machine, and this design deliberately makes one chain reachable from all of them, so "one process owns the store" is not available as an argument: two unsynchronized saves would both read version N, both publish N+1, silently lose a body, and — if their two record renames landed opposite to their two body renames — leave a record whose `bytes` describes the other save's text, failing every subsequent read as `ARTIFACT_CORRUPT` until a later save repaired it.

Every write is staged under a private `.staging` directory and renamed into place. Within one save the version body lands first and the record lands second, so the record's rename is the single point at which a new version becomes visible. Both files are fsynced before their rename, and the artifact directory is fsynced after the body's rename — the last step that may fail a save, and what guarantees a surviving record names a surviving body. **Nothing runs after the commit**, so no later failure can report an already-visible save as failed; the record's own directory entry is persisted by the OS or by the next save's sync, and a crash in that window loses the save while leaving the store exactly as it was. A failure before the commit leaves an unreferenced body file, never a record naming a body that is not there; a failed publish also removes its staged bytes, and a leaked staging name is never reused, so it would accumulate for the life of the store.

Durability is proved from the store root down; unlike `dsh-attachment-local`, this store does not re-prove the harness home's own directory entry per process, because its records are returned to a caller rather than published into a session event by the store itself.

Reads validate `meta.json` field by field. It is a durable file a user or another build can write, so a malformed record fails as `ARTIFACT_CORRUPT`, never as a TypeError raised while interpreting it. An unreadable record fails the whole listing rather than disappearing from it: a silently short list would read as deleted work.

### The event ships ahead of its producer

`artifact/saved` is declared here, log-only, non-surface, and `ignorable`. The seam owns the event because it owns the vocabulary a reader must interpret; the Consumer that appends it — a model-facing tool with a serving route — is a separate change.

The seam's invariant companion asserts the relationship the seam owns: within one session's log, successive records for one identifier report increasing versions. A repeat or a decrease is exactly the signature of two saves resolving the same next version, so the invariant and the writer lock guard the same property from both ends. Comparison is per session because two sessions may legitimately reference one chain and no order holds between their logs. Field checks stop at what a reader needs to fold at all, and the media type is required to be a non-empty string but is deliberately **not** checked against this build's vocabulary: the event is `ignorable` precisely so a log another build wrote can carry a type this one cannot render, and reporting that as this package's broken invariant would turn forward compatibility into a crash.

## Alternatives considered

**Extend `dsh-attachment` with text media.** Rejected: attachment identity is the content digest, so a rewritten artifact would be a different object with a different link — exactly the property an artifact must not have. Attachment's admission path also decodes rasters, which text does not need.

**Extend `dsh-spill`.** Rejected: a spill has a locator and no name, media type, or version, and its Consumer is the model retrieving its own output. Adding a name and a version chain would have made one seam answer to two unrelated consumers, against the [Service Definition rule](../../../../packages/AGENTS.md).

**One package for both roles.** Rejected. The seam and its backend evolve independently here in a way `dsh-plan-mode` and similar single-package plugins do not: a remote object store is the anticipated second provider, and a deployment whose viewer runs elsewhere needs it without taking the filesystem backend's dependencies.

**Content-addressed storage with an explicit version pointer.** Rejected as premature: it would deduplicate unchanged versions and complicate every read with an indirection, for a workload where a version is a few kilobytes of text saved a handful of times.

**Store `artifactId` inside `meta.json`.** Rejected: the directory name already carries it, and a second copy can disagree with the first. The parser re-attaches the identifier from the path.

**Skip the version file and overwrite one body per artifact.** Rejected: a rewrite would destroy the previous version with no atomic point at which the reader sees one or the other, and history a person may still be reading would vanish.

**Let `list()` skip an artifact whose record is unreadable.** Rejected: a listing that silently shrinks reads as deleted work, which is worse than a loud failure naming the corruption.

**Publish through `writeFileAtomic` instead of a hand-rolled staged write.** Rejected for the bodies and the record, while its sibling `withFileLock` is used as-is. `writeFileAtomic` documents crash durability as out of scope and carries `TODO(settings-atomic-durability)` for exactly that: it fsyncs neither the file nor the parent directory. This store's whole correctness argument is an fsync ordering — body durable, *then* record committed — so adopting it would have silently dropped the guarantee the layout exists to provide. It also writes its temp file as a sibling of the target, which would put partial files inside the artifact directory that `list` and `read` scan, rather than in a separate staging directory. Extending it to fsync was rejected as out of scope here: it is shared with the settings and credentials writers, whose durability posture is their own decision to make.

**An open `ArtifactErrorCode` union (`| (string & {})`).** Rejected: the seven codes name storage-substrate-neutral conditions, so a remote provider fails for the same reasons, and an open union would deny every consumer an exhaustive switch forever. Adding an eighth is the seam's decision.

## Consequences

The model can now be given a deliverable primitive without the tool layer inventing storage, and the identity and durability rules are settled in one place before three Consumers depend on them. A remote provider is a drop-in.

The cost is a capability that is not yet reachable: no tool registers, no route serves, and `artifact/saved` has no producer, so the seam ships as declared vocabulary plus one backend. Nothing garbage-collects, so every version of every artifact persists until external cleanup — deliberate, because resumed and forked sessions may reference a chain the producing session no longer owns. A save whose body lands but whose record does not leaves an orphaned body file, overwritten only by a later save that reaches the same version *and* carries the same media type, since the extension is part of the name; a retry at another media type leaves the orphan beside its replacement. The writer lock adds its own operational edge: a killed process leaves `meta.json.lock` behind, and a contender refuses after its timeout rather than deleting a lock whose owner it cannot prove is gone. Binary media stays out of scope; it needs a container-aware lifecycle this seam does not define.

Two small helpers — the display-name sanitizer and the directory fsync — are near-copies of `dsh-attachment-local`'s. Sharing them would make one storage capability depend on the other, so each copy names the peer it mirrors instead. If a third store needs them, they belong in a utility package.
