# @deepseek-ai/dsh-artifact

English | [中文](README.zh.md)

The durable artifact seam. `ctx.artifactStore` keeps a named, versioned text deliverable under a stable identity: `save` publishes one version and returns an `ArtifactRecord`, `read` returns the latest version verified against that record, and `list` returns every artifact's latest version, most recently updated first.

An `ArtifactId` names a whole version chain, not one version. `save` mints one when the caller supplies none; passing an identifier back publishes the NEXT version of that artifact, and passing one that names no stored artifact is refused rather than treated as a creation. Every implementation publishes atomically: a failed save leaves the previously published version readable and adds no partially visible one. `read` refuses an identifier the implementation could not have minted rather than resolving it against storage.

The seam owns identity, the `ARTIFACT_MEDIA_TYPES` vocabulary, and the `artifact/saved` log event. It owns no retention policy, no rendering, and no serving route: a Service Provider decides where bytes live, and a Consumer decides how a viewer reaches them. This is why the Service Definition ships as its own package — [`@deepseek-ai/dsh-artifact-local`](../artifact-local) is the first provider, and a remote object store is the anticipated second.

## The log event

`artifact/saved` (`ArtifactSavedEventData`) is a log-only, non-surface `SessionEventMap` member marked `ignorable` in the envelope: losing it cannot change how the rest of the log reconstructs. Each record names the version that was published, so a reader folds the highest `version` per `artifactId` to learn what a viewer would show. The body stays in the store, so replay never re-admits artifact bytes into the model transcript. This package declares the event; the Consumer that appends it ships separately.

## Failures

`ArtifactError.code` is typed `ArtifactErrorCode`, a **closed** union the seam owns rather than free-form strings, so a consumer's switch can end in `assertNever`. The seven members name storage-substrate-neutral conditions — a remote object store refuses a malformed identifier, an over-cap body, and a missing or corrupt object for the same reasons a filesystem does — so adding an eighth is the seam's decision, not a provider's. Consumers route on `code`, never on the prototype chain, so a remote implementation may raise a structurally identical error of its own.

## Model Experience

None, as this seam registers no prompt, tool schema, or result; the model-facing artifact tool is a separate Consumer.

#### KV Cache effect

No direct invalidation; a Consumer that puts an artifact reference into a request owns any prefix change.

## Known Limitations and Deferred Work

- **No garbage collection or retention** — nothing expires a stored artifact, because resumed and forked sessions may reference a version chain the producing session no longer owns.
- **Text media only** — `ARTIFACT_MEDIA_TYPES` admits UTF-8 text a viewer renders directly; images, PDFs, and archives need a container-aware lifecycle this seam does not define.
- **No remote provider** — the only implementation stores on the host filesystem, so a deployment whose viewer runs elsewhere needs a second `ArtifactStore` before an artifact is reachable.
- **No serving surface** — the seam returns records and text, never a URL; serving one to a browser is owned by the apiproxy/carrier Consumers (see the [artifact-store Consumers section](../../../docs/subsystems/artifact-store.md#consumers)).
