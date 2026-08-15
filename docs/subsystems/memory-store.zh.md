# Memory Store

[English](memory-store.md) | 中文

持久化记忆 seam —— 一个[能力接缝](../glossary.md#capability-seam)，用于保存某个工作区的笔记，使后续会话一开始就知道先前会话学到了什么。当前发布四个包，分属该接缝的三种角色：Service Definition（[dsh-memory](../../packages/memory/memory)，`ctx.memoryStore`）、一个 Service Provider（[dsh-memory-local](../../packages/memory/memory-local)，`DSH_HOME` 之下按工作区划分、仅属主可访问的文件），以及两个 Consumer —— 负责存下笔记的、面向模型的 `memory` 工具（见 § Consumers），和把 `MEMORY.md` 载入请求的 [dsh-memory-context](../../packages/memory/memory-context)（见 § Loading the index）。Service Definition 与 Provider 是两个独立的包，因为预期的第二个 Provider 是同步式或远程的笔记存储。

记忆不是 [agent instructions](../../packages/context/agent-instructions)，也不是 [spill](spill.md)。agent instructions 是人写下并提交进仓库的文件，harness 只读不写；spill 是模型按 locator 取回的超大工具输出，没有名称，生命周期也不超出其会话。记忆是第三种东西：由**模型**为它自己的后续实例写下、并由它自己命名的笔记，存放在工作树之外，因此能在一次干净检出后依然存在，也绝不会进入提交。

Source: [`packages/memory/memory/src/types.ts`](../../packages/memory/memory/src/types.ts)

## Root 与名称

`root(cwd)` 是全函数且不做任何持久化写入：指向一个从未存过笔记的工作区时，得到的 root 其 `list` 为空、`read` 返回 `undefined`。不存在是首次会话的常态而非失败，这也是接缝没有 not-found 错误码的原因。指向同一目录的两次调用——无论用哪种能解析到该目录的写法——得到覆盖同一批笔记的 root；指向不同目录的两次调用则绝不会。

`MEMORY_NAME_PATTERN`（`^[A-Za-z0-9_-]+\.md$`）是任何实现唯一接受的写法，而 `ensureMemoryName` 是每个实现在**构造路径之前**必须调用的检查，因此被拒绝的名称到不了存储层。被接受的名称是单个路径分量：ASCII 字母、数字、`_`、`-`，以 `.md` 结尾；其中不可能出现分隔符、点号段、盘符、NUL、空白或非 ASCII 字符，因此它既无法穿出 root，也无法命名以点开头的控制条目，更不会在 Unicode 规范化下把一条笔记拼成两种写法。

`MEMORY_INDEX_NAME` 是 `MEMORY.md`，即部署方在每次请求时都会加载的那一条笔记。接缝只固定名称；内容属于模型自己。

名称在逻辑上区分大小写——`Deploy.md` 与 `deploy.md` 是两条笔记——但在物理上不得冲突。`caseCollision(name, stored)` 报告新名称会与哪条已存条目产生别名，而会造成别名的写入将被拒绝：在大小写不敏感的文件系统上，第二次写入会静默覆盖第一次；而同一份存储在大小写敏感的主机上读取时，又会呈现出写入方以为只有一条的地方实际上有两条。

```ts type-equiv
/** One stored memory file, as a listing reports it. */
interface MemoryEntry {
  /** The file's name, matching the seam's accepted spelling. */
  name: string
  /** Exact UTF-8 byte length of the file's current content. */
  bytes: number
}
```

## 读取与写入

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

`write` **整体**替换一条笔记，并以原子方式发布：失败的写入让先前内容仍可读取，并发的读取方观察到的要么是旧内容、要么是新内容，绝不会是残缺内容。没有追加、也没有局部编辑，因此想补一条事实的调用方要发送整条笔记。

`indexPath` 无需 I/O 即可获得，因此调用方可以在决定是否读取之前，先说出它将要加载或提供给用户的文件路径。

## 日志记录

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

`memory/written` 是仅记录日志、非 surface 的事件，并在信封上标记 `ignorable`：丢失它不会改变日志其余部分的重建方式。内容本身留在存储中，因此重放日志绝不会把记忆字节重新带入模型 transcript；而摘要正是让读取方判断后续会话读回的内容是否仍是本次写入所存内容的依据。接缝声明该事件；[dsh-tool-memory](../../packages/memory/tool-memory) 是它唯一的生产方，每次成功写入追加一条记录。

接缝的 invariant 伴生插件断言接缝自身拥有的关系：在同一个会话的日志中，携带同一摘要的两条记录报告同一字节长度，因为摘要正是对该长度所度量的那批字节定义的。二者不一致意味着有一条记录并未描述实际存储的内容，而比对文件摘要与日志的读取方会把某条记录的错误归咎于存储。

## 失败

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

单条笔记的字节上限刻意不归接缝所有：由实现配置。因此接缝无法说出该限制，转而要求每个实现在 `MEMORY_TOO_LARGE` 的 message 中点名被拒的文件、尝试写入的字节数与该上限，并把主机路径排除在外。正是这条约定让工具可以把该 message 直接透传，使模型仅凭拒绝信息即可知悉该部署的限制。

## Consumers

共有两个 Consumer，部署方可独立挂载：agent 可以只记笔记而不把它们放进每次请求，也可以加载一份由其他途径维护的索引。

[dsh-tool-memory](../../packages/memory/tool-memory) 是写入侧 Consumer：面向模型的 `memory` 工具，具有 `read`、`write`、`list` 三个命令。工具及其 `tool:memory` 提示词分节都在 `ctx.inject(['memoryStore'], …)` 之下注册，因此没有后端的组合两者都不会得到——一个永远拒绝的工具会在每次请求中花费目录 token 只为说明这一点，而让模型去维护一份它写不了的索引，比沉默更糟。

工具从 `agent.session.header.cwd` 解析工作区，未指定时回退到进程目录。`write` 要求存在归属的 agent 会话，因为它必须被记录在事情发生之处；`read` 与 `list` 不写日志，因此不作此要求。

## 加载索引

[dsh-memory-context](../../packages/memory/memory-context) 是加载侧 Consumer，正是它让笔记无需模型主动索取即可到达后续会话。会话第一个进入的 `agent/pre-step` 批次把 `MEMORY.md` 作为一条持久的 user 角色消息携带进来，置于插件自有的 `<system-reminder>` 框架内，并折叠在被认领的提示词之后。它注册在同一个可选注入之下，因此没有后端时是惰性的。

在这第一条消息之后，只有当已存内容与该会话仍能看到的内容不同时，才会再进入一条。比较发生在可见消息所携带的 `memory-context` source 中的 SHA-256 摘要——接缝对同一段 UTF-8 字节所取、并由 `memory/written` 记录的同一哈希——与存储所返回内容的摘要之间，因此模型可见文本不需要任何隐藏标记，恢复的会话也仅凭自身日志即可重建状态。三种情况会产生后续消息：本会话中的一次写入、压缩遮蔽了该消息，以及恢复的会话发现内容在其关闭期间被编辑过。

更新触发器是接缝自身的 `memory/written` 记录而非工具结果：该记录只在写入成功后存在，并被追加到做出该写入的那个会话的日志中——因此名称匹配即已意味着工作区正确——而 Code Mode 子派发同样会产生它。这里没有监视器，因此同一工作区中另一个会话的写入，要到本会话的下一次读取才可见，通常即下一次启动。

`maxBytes`（默认 16 KiB）约束**完整**消息，框架与提示行都计入；低于渲染器能发出的最小消息时会在加载期被拒绝，因为任何内容都放不下的预算是永久惰性的部署。超出部分在行边界截断，并由消息本身说明涉及的字节数；source 中的摘要仍标识完整内容，因此后续会话把同一文件读回时，不会被告知那段截断前缀是新东西。由于记忆是由模型写下、再由 harness 加框的文本，内容中字面的 `</system-reminder>` 会被转义，代码围栏也比其中最长的反引号串再长一个反引号。

该包的 invariant 伴生插件断言这个 Consumer 所拥有的关系：在同一会话日志中，两条相邻的记忆消息携带同一摘要且较早那条仍在 surface 上，意味着该会话为同样的字节付了两次费；且一条消息所携带的字节数，至多等于其摘要对应的 `memory/written` 记录所存储的字节数。

## 本地 Provider

[dsh-memory-local](../../packages/memory/memory-local) 把存储根置于 `<DSH_HOME>/memory`，为每个工作区提供一个 0700 目录，其中每条笔记一个 0600 文件。目录名是规范化工作区路径的完整 SHA-256 十六进制值：路径本身可能超出文件系统的名称长度限制、含有分隔符，并且会向任何能列出记忆根目录的人暴露用户在做什么。摘要不做截断，因为一次碰撞会静默合并两个工作区的记忆。

规范化路径取自工作区的 `fs.realpathSync.native`，因此通过软链接检出目录启动的会话与通过其目标启动的会话到达同一份记忆。这里使用原生实现而非 Node 的 JavaScript `realpath`，后者在部分平台上会先按词法折叠 `..`、再解析其前面的软链接——[sandbox](sandbox.md) 的 root 推导使用它也是同样的理由。不存在的目录无法规范化，此时改用按词法解析后的写法；不同写法仍产生不同的键，因此这条回退路径不可能合并两个工作区。

每次写入都在目标文件的 `withFileLock` 之下执行其大小写别名检查与发布，并通过 `writeFileAtomic` 发布（以独占创建方式按 0600 建立同级文件，再重命名覆盖目标）。`DSH_HOME` 由整机共享，且一个工作区的记忆对每个会话都可达，因此未同步的写入方会各自把完整正文覆盖到对方之上且顺序不定；读取方无需加锁，因为重命名提交是原子的。锁同时在真正要紧之处消除了大小写别名竞态：大小写不敏感的文件系统把 `Deploy.md.lock` 与 `deploy.md.lock` 解析为同一个文件，于是两个写入方被串行化。

`maxMemoryFileBytes`（默认 64 KiB）限制单条笔记的 UTF-8 字节长度，且是经过校验的 config 字段，因此部署方可从 `cordis.yml` 修改它，而非正数或带小数的取值在插件加载时即告失败。

```ts type-equiv
/** Local memory backend configuration. */
interface Config {
  /** Explicit harness home; omitted follows `DSH_HOME`, then `~/.dsh`. */
  dshHome?: string
  /** Maximum UTF-8 bytes accepted for one memory file's content. */
  maxMemoryFileBytes?: number
}
```

`list` 按 UTF-16 码元升序而非按 collator 排序，因此模型读到的列表不随主机 locale 变化。任何不符合被接受名称模式的条目——包括写入锁自身的 `<name>.lock` 同级文件——都不属于本存储，也绝不会出现。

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
