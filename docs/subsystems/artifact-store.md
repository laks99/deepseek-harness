# Artifact Store

English | [中文](artifact-store.zh.md)

The artifact storage seam — a [capability seam](../glossary.md#capability-seam) that keeps a named, versioned text deliverable under a stable identity so a viewer can address it later. Three roles ship today: the Service Definition ([dsh-artifact](../../packages/artifact/artifact), `ctx.artifactStore`), one Service Provider ([dsh-artifact-local](../../packages/artifact/artifact-local), owner-private versioned files below `DSH_HOME`), and two Consumers — the model-facing `artifact` tool and the route that serves one to a viewer (§ Consumers). The Service Definition and provider are separate packages because a remote object store is the anticipated second provider.

An artifact is not an [attachment](attachment.md) and not a [spill](spill.md). An attachment is immutable binary the model consumes; a spill is oversized tool output the model retrieves by locator. An artifact is a deliverable the model *produces* for a person: text with a name, a media type, and a version chain that survives being rewritten.

Source: [`packages/artifact/artifact/src/types.ts`](../../packages/artifact/artifact/src/types.ts)

## Identity and versions

`ArtifactId` is a [branded](core.md#branded-ids) opaque string naming one artifact's whole version chain, not one version of it. `save` mints an identifier when the caller supplies none; passing an identifier back publishes the NEXT version of that artifact, and `read` is latest-wins. Passing an identifier that names no stored artifact is refused rather than treated as a creation, so a typo cannot silently start a second deliverable.

The local provider's identifiers are 25 lower-case base36 characters over 128 random bits, but consumers must neither assume that spelling nor derive a storage path from it.

`ARTIFACT_MEDIA_TYPES` is the vocabulary — `text/html`, `text/markdown`, `text/plain`, in the order a chooser presents them. Every member is UTF-8 text a viewer can render without decoding a container format; binary media needs its own lifecycle and is out of scope.

```ts type-equiv
/** One member of the artifact text-media vocabulary. */
type ArtifactMediaType = typeof ARTIFACT_MEDIA_TYPES[number]
```

```ts type-equiv
/** Published metadata for one artifact's latest version. */
interface ArtifactRecord {
  /** Opaque identifier of the whole version chain; never a filesystem path or bearer URL. */
  artifactId: ArtifactId
  /** Display name stripped of local path information; never interpreted as a path. */
  name: string
  /** Media type of this version's text. */
  mediaType: ArtifactMediaType
  /** Exact UTF-8 byte length of this version's text. */
  bytes: number
  /** Unix milliseconds at which this version was published. */
  updatedAt: number
  /** One-based version counter; the first save of an identifier is `1`. */
  version: number
}
```

## Saving and reading

```ts type-equiv
/** Request to publish one artifact version. */
interface SaveArtifact {
  /** Display name for the version; implementations strip path information from it. */
  name: string
  /** Media type of `text`. */
  mediaType: ArtifactMediaType
  /** The complete artifact body as UTF-8 text. */
  text: string
  /** Existing identifier to publish a new version of; omitted mints a new artifact. */
  artifactId?: ArtifactId
}
```

```ts type-equiv
/** One artifact's latest version, metadata and body together. */
interface StoredArtifact extends ArtifactRecord {
  /** The version's complete body, verified against {@link ArtifactRecord.bytes}. */
  text: string
}
```

`save` persists the full text verbatim and publishes it atomically: a failed save leaves the previously published version readable and adds no partially visible one. `read` refuses an identifier the implementation could not have minted rather than resolving it against storage, and verifies the stored body against its published record before returning it. `list` returns one record per artifact — its latest version — most recently updated first.

## The log record

```ts type-equiv
/** One published artifact version, as recorded in the session log. */
interface ArtifactSavedEventData {
  /** Identifier of the version chain the save published into. */
  readonly artifactId: ArtifactId
  /** Display name carried by the published version. */
  readonly name: string
  /** Media type of the published version's text. */
  readonly mediaType: ArtifactMediaType
  /** Exact UTF-8 byte length of the published version's text. */
  readonly bytes: number
  /** One-based version counter the save published. */
  readonly version: number
}
```

`artifact/saved` is a log-only, non-surface event marked `ignorable` in the envelope: losing it cannot change how the rest of the log reconstructs. Each record names the version that was published, not the artifact's current state, so a reader folds the highest `version` per `artifactId` to learn what a viewer would show. The body itself stays in the store, so replaying the log never re-admits artifact bytes into the model transcript. The seam declares the event; [dsh-tool-artifact](../../packages/artifact/tool-artifact) is its only producer, appending one record per successful save.

## Failures

```ts type-equiv
/**
 * Every reason an artifact operation fails.
 *
 * Closed on purpose. These name storage-substrate-neutral conditions — a
 * remote object store refuses a malformed identifier, an over-cap body, and a
 * missing or corrupt object for the same reasons a filesystem does — so an
 * eighth member is the seam's decision, not a provider's. Consumers switch on
 * the code and end in `assertNever`, which an open union would make impossible.
 */
type ArtifactErrorCode =
  /** The identifier is not one the implementation could have minted. */
  | 'INVALID_ARTIFACT_ID'
  /** Nothing usable remains of the display name once path and control characters are removed. */
  | 'INVALID_ARTIFACT_NAME'
  /** The body exceeds the implementation's configured size cap. */
  | 'ARTIFACT_TOO_LARGE'
  /** The identifier is well formed but names no stored artifact. */
  | 'ARTIFACT_NOT_FOUND'
  /** Stored data contradicts its published record, or cannot be interpreted at all. */
  | 'ARTIFACT_CORRUPT'
  /** The backend could not be read, for a reason other than absence. */
  | 'ARTIFACT_READ_FAILED'
  /** The backend refused or failed the write; no new version became visible. */
  | 'ARTIFACT_WRITE_FAILED'
```

## Consumers

[dsh-tool-artifact](../../packages/artifact/tool-artifact) is the publishing Consumer: the model-facing `artifact` tool with `create` and `update` commands, registered only while a store is mounted. One call saves one version, appends the `artifact/saved` record, and answers the model with a single line — `Artifact <name> v<version>: <url>` where the composition serves artifacts over HTTP, and `Artifact <name> v<version> saved (id <artifactId>)` where it does not. The document itself never returns to the model, so publishing a large deliverable costs the request that carried it and nothing after.

The API gateway ([dsh-host-apiproxy](../../packages/host/apiproxy)) is the serving Consumer: `GET /api/artifact/<id>` answers the latest version's exact stored bytes under the record's media type, `X-Content-Type-Options: nosniff`, and a fixed `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'unsafe-inline'`. Model-authored markup is served from the harness origin, so the sandbox directive drops the page into an opaque origin — no same-origin storage, cookies, or gateway calls — while the rest keeps a self-contained page working and reaching no network target. An optional `?version=<n>` states the version the caller expects; since reads are latest-wins, a pin naming any other version answers 404 rather than different bytes. The route sits behind the shared `/api` browser-trust fence and is deliberately not loopback-privileged: an artifact is meant to be opened.

The two roles stay apart because they answer different questions. The tool decides what a model may publish and what it learns back; the route decides what a browser may execute. A store that never serves (the headless composition mounts the tool without a server) and a viewer that never publishes are both complete compositions.

## The local provider

[dsh-artifact-local](../../packages/artifact/artifact-local) roots its store at `<DSH_HOME>/artifacts/v1` and gives each artifact one 0700 directory holding one 0600 file per version (`<version>.html`, `.md`, or `.txt`) plus `meta.json`, the published record. The identifier is the directory name and is never stored inside the record, so the two cannot disagree.

Choosing the next version is a read-modify-write, so the cycle runs under `withFileLock` on that artifact's `meta.json`: `DSH_HOME` is machine-shared and one chain is reachable from every session, so unsynchronized saves would both publish the same version and lose a body.

Every write is staged under a private `.staging` directory and moved into place, so a reader observes either the previous entry or the complete new one. The version body lands first and the record lands second, which makes the record's rename the single point at which a new version becomes visible. The artifact directory is fsynced after the body's rename — the last step that can fail a save — so a surviving record always names a surviving body; nothing runs after the commit, so no later failure can report an already-visible save as failed. A failure before the commit leaves an unreferenced body file, never a record naming a body that is not there. `maxArtifactBytes` (default 4 MiB) caps one version's UTF-8 byte length and is a validated config field, so a deployment changes it from `cordis.yml`.

```ts type-equiv
/** Local artifact backend configuration. */
interface Config {
  /** Explicit harness home; omitted follows `DSH_HOME`, then `~/.dsh`. */
  dshHome?: string
  /** Maximum UTF-8 bytes accepted for one artifact version's text. */
  maxArtifactBytes?: number
}
```

Reads validate the stored record field by field, because `meta.json` is a durable file a user or another build can write: a malformed record fails as `ARTIFACT_CORRUPT`, never as a TypeError raised while interpreting it. An unreadable record fails the whole listing rather than disappearing from it — a silently short list would read as deleted work.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxartifactstore--artifactstore-abstract-seam"></a>

### `ctx.artifactStore` — `ArtifactStore` (abstract seam)

Abstract artifact storage service. Subclass, implement save, read, and list, then load the subclass as a plugin — it registers as `ctx.artifactStore` (one implementation per context; loading a second throws, cordis' standard duplicate-service behavior).

Semantics every implementation must honor:

- save persists the FULL `text` verbatim and publishes it atomically: a failed save leaves the previously published version readable and adds no partially visible one.
- An identifier is minted by save; reusing one publishes the NEXT version of that artifact, and read is latest-wins. Reusing an identifier that names no stored artifact is refused, never treated as a creation.
- read refuses an identifier that the implementation did not mint, rather than resolving it against storage.
- list returns one record per artifact — its latest version — most recently updated first.

```ts cordis-catalog
/**
 * Publish one artifact version and return its record.
 * @param input - display name, media type, complete text, and an existing identifier when versioning.
 * @returns the published record; rejects on a refused request or a storage failure.
 */
abstract save(input: SaveArtifact): Promise<ArtifactRecord>

/**
 * Read one artifact's latest version, verified against its published record.
 * @param artifactId - identifier returned by a previous {@link save}.
 * @returns the latest record and its complete text; rejects when the identifier is
 *   malformed, names no stored artifact, or the stored version fails verification.
 */
abstract read(artifactId: ArtifactId): Promise<StoredArtifact>

/**
 * List every stored artifact's latest version.
 * @returns the records, most recently updated first; empty when nothing is stored.
 */
abstract list(): Promise<ArtifactRecord[]>
```

Source: [`packages/artifact/artifact/src/index.ts:87`](../../packages/artifact/artifact/src/index.ts)
<!-- END GENERATED cordis-surface -->
