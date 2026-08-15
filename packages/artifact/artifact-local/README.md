# @deepseek-ai/dsh-artifact-local

English | [中文](README.zh.md)

The **local-filesystem** implementation of the [`@deepseek-ai/dsh-artifact`](../artifact) storage seam. Registers as `ctx.artifactStore` and keeps each artifact's versions in an owner-private directory below `DSH_HOME`.

## Storage layout

```
<DSH_HOME>/artifacts/v1/          0700
  .staging/                       0700   staged writes that have not been published
  <artifactId>/                   0700
    meta.json                     0600   the published record
    1.html  2.md  3.txt           0600   one file per version
```

- **`<artifactId>`** — 25 lower-case base36 characters over 128 random bits. The spelling has no separator, dot, or NUL, so a value that passes validation can never traverse out of the root or name the `.staging` entry. `read` and `save` reject every other spelling with `INVALID_ARTIFACT_ID` instead of resolving it against storage.
- **`meta.json`** — the `ArtifactRecord` for the latest version, without its identifier: the directory name is the identifier's one home, so the two cannot disagree. A version's extension follows its own media type, so a chain may mix `.html`, `.md`, and `.txt`.
- **`.staging`** — every write lands here first and is moved into place, so a reader observes either the previous entry or the complete new one.

## Publishing one version

Choosing the next version is a read-modify-write, so the whole cycle runs under the cross-process writer lock (`withFileLock` from [`@deepseek-ai/dsh-atomic-write`](../../util/atomic-write)) for that artifact's `meta.json`. `DSH_HOME` is shared by every session and process on the machine and one chain is reachable from all of them, so unsynchronized saves would both read version N, both publish N+1, lose a body, and could leave a record describing the other save's bytes.

Inside the lock the version body lands first and the record lands second, which makes the record's rename the single point at which a new version becomes visible. Both files are fsynced before their rename, and the artifact directory is fsynced after the body's rename — so a surviving record always names a surviving body, and that sync is the **last step that can fail a save**. Nothing runs after the record's rename, so no later failure can report an already-visible save as failed. A crash or failure before the commit leaves an unreferenced body file, never a record naming a body that is not there; a failed publish also removes its staged bytes, so a refused save leaves no residue for the next one to trip over.

The record's own directory entry is persisted by the operating system or by the next save's sync of the same directory. A crash in that window loses the save and leaves the store exactly as it was — never inconsistent. Durability is proved from the store root down; the harness home's own directory entry is left to whichever writer created it.

The display name is reduced to one leaf — path information and control characters removed — and bounded to 255 UTF-16 units taken as whole grapheme clusters, so a cut never leaves half a surrogate pair or a naked combining mark. A name with nothing usable left is refused with `INVALID_ARTIFACT_NAME`.

Reads validate `meta.json` field by field, because it is a durable file a user or another build can write: a malformed record fails as `ARTIFACT_CORRUPT`, never as a TypeError raised while interpreting it. `read` also checks the stored body's UTF-8 length against the record. `list` orders by `updatedAt` descending with ties broken by ascending identifier, so two artifacts published in the same millisecond still list in a fixed order; an unreadable record fails the whole listing rather than disappearing from it, because a silently short list would read as deleted work.

## Config

| Key | Default | Meaning |
|---|---|---|
| `dshHome` | `DSH_HOME`, then `~/.dsh` | Explicit harness home to root the store under. |
| `maxArtifactBytes` | `4194304` (4 MiB) | Maximum UTF-8 bytes accepted for one artifact version's text. |

A save above the cap is refused with `ARTIFACT_TOO_LARGE` naming `maxArtifactBytes` and the two byte counts, so the model learns the limit from the refusal. A non-positive or fractional cap is refused when the plugin loads, not at the first save.

## Model Experience

None, as this backend registers no prompt, tool schema, or result; the model-facing artifact tool is a separate Consumer.

#### KV Cache effect

No direct invalidation; a Consumer that puts an artifact reference into a request owns any prefix change.

## Known Limitations and Deferred Work

- **Stored artifacts persist until external cleanup** — there is no session-lifecycle deletion, age-based retention, or version pruning, because persisted, resumed, and forked sessions may still reference a chain.
- **Superseded version bodies are never removed** — every version stays on disk so history remains readable, and a long-edited artifact grows without bound.
- **An orphaned body survives a failed publish** — a save whose body lands but whose record does not leaves an unreferenced `<version>.<ext>`. A later save of the same artifact overwrites it only when it reaches the same version *and* carries the same media type, since the extension is part of the name; a retry at another media type leaves the orphan beside its replacement. Nothing sweeps it.
- **A crashed writer's lock file stalls later saves of that artifact** — `<artifactId>/meta.json.lock` is removed on both outcomes, but a killed process leaves it behind, and a contender refuses after its timeout rather than deleting a lock whose owner it cannot prove is gone. Removing a stale lock is an operator action.
- **Records require a co-located filesystem consumer** — a remote or virtual deployment needs another `ArtifactStore` whose storage is reachable from wherever the viewer runs.
