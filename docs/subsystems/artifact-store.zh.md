# 产物存储

[English](artifact-store.md) | 中文

产物存储 seam 是一个[能力 seam](../glossary.md#capability-seam)：它以稳定标识保存有名称、带版本的文本交付物，供查看方之后定位。当前有三种角色：Service Definition（[dsh-artifact](../../packages/artifact/artifact)，`ctx.artifactStore`）、一个 Service Provider（[dsh-artifact-local](../../packages/artifact/artifact-local)，位于 `DSH_HOME` 之下、仅所有者可访问的带版本文件），以及两个 Consumer——面向模型的 `artifact` 工具，和把产物提供给查看方的路由（§ Consumers）。Service Definition 与 provider 分成两个包，是因为预计第二个 provider 是远程对象存储。

产物既不是[附件](attachment.md)，也不是 [spill](spill.md)。附件是模型消费的不可变二进制数据；spill 是模型按定位信息取回的过大工具输出。产物是模型**产出**给人看的交付物：带名称、媒体类型，以及一条能在被改写后继续保留的版本链的文本。

来源：[`packages/artifact/artifact/src/types.ts`](../../packages/artifact/artifact/src/types.ts)

## 标识与版本

`ArtifactId` 是[品牌化](core.md#branded-ids)的不透明字符串，命名的是一个产物的整条版本链，而不是其中某一个版本。调用方不提供标识时，`save` 会新铸一个；把标识传回去则发布该产物的**下一个**版本，`read` 采用最新版本优先。传入一个未对应任何已存产物的标识会被拒绝，而不是当作新建，这样打错标识不会悄悄开出第二份交付物。

本地 provider 的标识是由 128 个随机位得到的 25 位小写 base36 字符，但消费方既不能假定这种写法，也不能据此推导存储路径。

`ARTIFACT_MEDIA_TYPES` 就是这套词汇——`text/html`、`text/markdown`、`text/plain`，顺序即选择器呈现的顺序。每个成员都是查看方无需解码容器格式即可渲染的 UTF-8 文本；二进制媒体需要自己的生命周期，不在范围内。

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

## 保存与读取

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

`save` 逐字持久化完整文本并原子地发布：保存失败后，之前发布的版本仍可读取，也不会出现只发布了一部分的版本。`read` 会拒绝实现方不可能铸出的标识，而不是拿它去存储中解析；返回前还会用已发布记录校验存储的正文。`list` 为每个产物返回一条记录——它的最新版本——按最近更新在前排序。

## 日志记录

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

`artifact/saved` 是仅存在于日志、非 surface 的事件，并在信封中标记为 `ignorable`：丢失它不会改变日志其余部分的重建结果。每条记录命名的是被发布的那个版本，而不是产物的当前状态，因此读取方需要按 `artifactId` 折叠出最大的 `version`，才能知道查看方会看到什么。正文本身留在存储中，所以重放日志绝不会把产物字节重新引入模型 transcript。事件由 seam 声明；[dsh-tool-artifact](../../packages/artifact/tool-artifact) 是它唯一的生产者，每次保存成功追加一条记录。

## 失败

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

[dsh-tool-artifact](../../packages/artifact/tool-artifact) 是发布方 Consumer：面向模型的 `artifact` 工具，带 `create` 与 `update` 两个命令，仅在挂载了存储时注册。一次调用保存一个版本、追加 `artifact/saved` 记录，并只用一行回复模型——组合通过 HTTP 提供产物时是 `Artifact <name> v<version>: <url>`，否则是 `Artifact <name> v<version> saved (id <artifactId>)`。文档本身绝不回到模型那里，因此发布一份大交付物只在承载它的那次请求上产生开销，之后不再产生。

API 网关（[dsh-host-apiproxy](../../packages/host/apiproxy)）是服务方 Consumer：`GET /api/artifact/<id>` 以记录自身的媒体类型、`X-Content-Type-Options: nosniff` 以及固定的 `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'unsafe-inline'` 返回最新版本的确切存储字节。由模型撰写的标记是从 harness 源提供的，因此 sandbox 指令会把页面放进不透明源——没有同源存储、cookie，也无法调用网关——其余指令则让自包含页面照常工作，并且完全无法访问任何网络目标。可选的 `?version=<n>` 声明调用方期望的版本；由于读取采用最新版优先，指定其他版本会返回 404，而不是返回另一批字节。该路由位于共享的 `/api` 浏览器信任栅栏之后，并且刻意不属于仅回环的特权集合：产物本就是供人打开的。

这两个角色保持分离，因为它们回答的是不同的问题。工具决定模型可以发布什么、又能得知什么；路由决定浏览器可以执行什么。只存不发（headless 组合挂载工具但不带服务器）与只看不发，都是完整的组合。

## 本地 provider

[dsh-artifact-local](../../packages/artifact/artifact-local) 把存储根设在 `<DSH_HOME>/artifacts/v1`，为每个产物分配一个 0700 目录，其中每个版本一个 0600 文件（`<version>.html`、`.md` 或 `.txt`），外加已发布记录 `meta.json`。标识就是目录名，绝不写进记录内部，因此两者不可能互相矛盾。

选定下一个版本号是一次「读—改—写」，因此该过程在该产物 `meta.json` 上的 `withFileLock` 保护下进行：`DSH_HOME` 由本机共享，同一条链可从每个会话访问，因此不加同步的保存会发布相同的版本号并丢掉一份正文。

每次写入都先暂存在私有的 `.staging` 目录再移动到位，因此读取方看到的要么是之前的条目，要么是完整的新条目。版本正文先落盘、记录后落盘，这使记录的重命名成为新版本变得可见的唯一时点。产物目录会在正文重命名之后 fsync——这是最后一个可能让保存失败的步骤——因此存活的记录一定指向存活的正文；提交之后不再有任何步骤，因此不存在任何后续失败会把已经可见的保存报告为失败。提交前失败只会留下一个无人引用的正文文件，绝不会出现记录指向并不存在的正文。`maxArtifactBytes`（默认 4 MiB）限制单个版本文本的 UTF-8 字节长度，它是经过校验的配置字段，部署方可从 `cordis.yml` 修改。

```ts type-equiv
/** Local artifact backend configuration. */
interface Config {
  /** Explicit harness home; omitted follows `DSH_HOME`, then `~/.dsh`. */
  dshHome?: string
  /** Maximum UTF-8 bytes accepted for one artifact version's text. */
  maxArtifactBytes?: number
}
```

读取会逐字段校验存储记录，因为 `meta.json` 是用户或另一个构建都能写入的持久化文件：格式错误的记录以 `ARTIFACT_CORRUPT` 失败，而不是在解释过程中抛出 TypeError。记录不可读时会让整个列举失败，而不是让它从列表中消失——悄悄变短的列表会被读成工作被删除了。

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
