# @deepseek-ai/dsh-memory-local

English | [中文](README.zh.md)

The **local-filesystem** implementation of the [`@deepseek-ai/dsh-memory`](../memory) seam. Registers as `ctx.memoryStore` and keeps each workspace's notes in an owner-private directory below `DSH_HOME`.

## Storage layout

```
<DSH_HOME>/memory/                     0700
  <sha256(canonical workspace path)>/  0700
    MEMORY.md                          0600   the always-loaded index
    deploy.md  api_v2.md               0600   one file per topic note
```

- **The workspace directory** is the full SHA-256 hex of the canonical workspace path. The path itself is not the directory name: it can exceed a filesystem's name length, carries separators, and would reveal what a user is working on to anyone who can list the memory root. The digest is not truncated, because a collision would silently merge two workspaces' memory and a 64-character name costs nothing.
- **The canonical path** is `fs.realpathSync.native` of the workspace, so a session started through a symlinked checkout reaches the same memory as one started through its target, and a case-insensitive filesystem reports one on-disk casing for both. The native implementation is used rather than Node's JavaScript `realpath`, which lexically collapses `..` before resolving a preceding symlink on some platforms (the reason [`@deepseek-ai/dsh-sandbox`](../../sandbox/sandbox)'s root derivation uses it too). A directory that does not exist cannot be canonicalized, so its lexically resolved spelling is used instead: the memory is reachable again the moment the directory appears under the same spelling, and distinct spellings still produce distinct keys, so no fallback can merge two workspaces.
- **Note files** are the seam's accepted names verbatim. Any other entry in the directory — including the writer lock's own `<name>.lock` siblings — is not this store's file and never appears in a listing.

To find one workspace's directory by hand, digest the canonical path's exact bytes: `printf '%s' "$(realpath <workspace>)" | shasum -a 256`. `echo` appends a newline and names a directory this store never writes.

## Writing one note

The whole cycle — case-collision check, then publish — runs under the cross-process writer lock (`withFileLock` from [`@deepseek-ai/dsh-atomic-write`](../../util/atomic-write)) for the target file, and the content is published with that package's `writeFileAtomic` (a random-suffix sibling created with exclusive create at 0600, renamed over the target). `DSH_HOME` is shared by every session and process on the machine and one workspace's memory is reachable from all of them, so two unsynchronized writers would each publish a complete body over the other's with no defined order; the lock makes the last writer's content the stored content rather than leaving which one wins to rename timing. A reader stays lock-free, because the rename commit is atomic.

The lock also closes the case-collision race on the platform where it matters: a case-insensitive filesystem resolves `Deploy.md.lock` and `deploy.md.lock` to one file, so two writers serialize and the second sees the first's entry. On a case-sensitive filesystem the two are genuinely separate files that cannot overwrite each other, so the check there only keeps the store readable on both kinds of host.

`mkdir`'s mode is masked by the process umask and an existing directory keeps whatever mode it had, so the memory root and each workspace directory are explicitly `chmod`ed to 0700 — that is what makes owner-private the store's actual state rather than its request. A predictable world-readable location would let other local users read what an agent recorded about a project, or plant a file the next session would load as its own memory.

Names are validated before any path is built, so a refused name creates no directory and leaves no residue. `list` orders ascending by UTF-16 code unit rather than a collator, so the listing a model reads does not change with the host's locale, and sizes are read per entry, so the listing describes what is stored now.

## Config

| Key | Default | Meaning |
|---|---|---|
| `dshHome` | `DSH_HOME`, then `~/.dsh` | Explicit harness home to root the store under. |
| `maxMemoryFileBytes` | `65536` (64 KiB) | Maximum UTF-8 bytes accepted for one note's content. |

A write above the cap is refused with `MEMORY_TOO_LARGE` naming `maxMemoryFileBytes` and the two byte counts, so the model learns the limit from the refusal, and the previous content stays readable. A non-positive or fractional cap is refused when the plugin loads, not at the first write.

## Model Experience

None, as this backend registers no prompt, tool schema, or result; the model-facing memory tool is a separate Consumer.

#### KV Cache effect

No direct invalidation; a Consumer that puts memory content into a request owns any prefix change.

## Known Limitations and Deferred Work

- **Notes persist until external cleanup** — nothing prunes a workspace directory, not even when the workspace itself is deleted, because a checkout can be removed and restored while its memory stays valid. A directory keyed to a path nothing recreates is unreachable but not reclaimed.
- **A read is case-insensitive wherever the host filesystem is** — `read('deploy.md')` returns `Deploy.md`'s content on macOS or Windows and reports nothing stored on Linux, because only writes consult the collision check. The write side therefore behaves the same on every host while the read side does not; a model that respells a name it already wrote gets a hit on one host and a miss on another.
- **Cross-process writes are last-write-wins per file** — the lock orders concurrent writers of one note; it does not merge them, so a note two sessions edit at once keeps only the later body.
- **No crash durability** — `writeFileAtomic` documents fsync as out of scope, so a crash immediately after a write can lose the newest content while leaving the previous note intact. Nothing here reads memory back for verification, so the loss surfaces as a stale note rather than a failure.
- **A crashed writer's lock file stalls later writes of that note** — `<name>.lock` is removed on both outcomes, but a killed process leaves it behind, and a contender refuses after its timeout rather than deleting a lock whose owner it cannot prove is gone. Removing a stale lock is an operator action.
- **Requires a co-located filesystem consumer** — a remote or multi-machine deployment needs another `MemoryStore` whose storage is reachable from wherever the session runs.
