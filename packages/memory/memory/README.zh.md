# @deepseek-ai/dsh-memory

[English](README.md) | 中文

持久化记忆接缝。`ctx.memoryStore.root(cwd)` 返回某个工作区的 `MemoryRoot`：`read` 返回一条笔记的完整内容或 `undefined`，`write` 整体替换一条笔记，`list` 列出每条已存笔记及其字节长度，`indexPath` 在不接触文件系统的前提下给出始终加载的索引路径。

记忆按工作区划分，永不跨越工作区。指向同一目录的两次调用——无论用哪种能解析到该目录的写法——共享同一个 root；指向不同目录的两次调用则绝不共享。`root` 不做任何持久化写入，因此指向一个从未存过笔记的工作区时，得到的 root 其 `list` 为空、`read` 返回 `undefined`。不存在是首次会话的常态，而非失败。

## 名称

`MEMORY_NAME_PATTERN`（`^[A-Za-z0-9_-]+\.md$`）是任何实现唯一接受的写法，而 `ensureMemoryName` 是每个实现在**构造路径之前**必须调用的检查——因此被拒绝的名称根本到不了存储层。被接受的名称是单个路径分量：ASCII 字母、数字、`_`、`-`，以 `.md` 结尾；其中不可能出现分隔符、点号段、盘符、NUL、空白或非 ASCII 字符，因此它既无法穿出 root，也无法命名以点开头的控制条目，更不会在 Unicode 规范化下把一条笔记拼成两种写法。

`MEMORY_INDEX_NAME` 是 `MEMORY.md`，即部署方在每次请求时都会加载的那一条笔记。接缝只固定名称；内容属于模型自己。

名称在逻辑上区分大小写——`Deploy.md` 与 `deploy.md` 是两条笔记——但在物理上不得冲突。`caseCollision` 报告新名称会与哪条已存条目产生别名，而会造成别名的写入将被拒绝：在大小写不敏感的文件系统上，第二次写入会静默覆盖第一次；而同一份存储在大小写敏感的主机上读取时，又会呈现出写入方以为只有一条的地方实际上有两条。

## 日志事件

`memory/written`（`MemoryWrittenEventData`）是仅记录日志、非 surface 的 `SessionEventMap` 成员，并在信封上标记 `ignorable`：丢失它不会改变日志其余部分的重建方式。内容本身留在存储中，因此重放绝不会把记忆字节重新带入模型 transcript；而摘要（digest）正是让读取方判断后续会话读回的内容是否仍是本次写入所存内容的依据。本包声明该事件；追加它的 Consumer 单独发布。

## 失败

`MemoryError.code` 的类型是 `MemoryErrorCode`——由接缝拥有的**封闭**联合类型，而非自由字符串，因此 Consumer 的 switch 可以以 `assertNever` 收尾。五个成员命名的都是与存储介质无关的情形——远程笔记存储拒绝格式错误的名称、产生别名的名称与超限的正文，其理由与文件系统相同——所以要不要加第六个是接缝的决定，而非 Provider 的。Consumer 依据 `code` 路由，绝不依据原型链，因此远程实现可以抛出结构等价的自有错误。不存在被刻意排除在错误码之外：`read` 返回 `undefined`。

单条笔记的字节上限**不属于**接缝：由实现配置。正因如此接缝无法说出该限制，于是它要求每个实现在 `MEMORY_TOO_LARGE` 的 message 中点名尝试写入的字节数与该上限，并把主机路径排除在外——这正是 Consumer 可以把该 message 原样交给模型的前提。

## Model Experience

None, as this seam registers no prompt, tool schema, or result; the model-facing memory tool is a separate Consumer.

#### KV Cache effect

不直接导致失效；把记忆内容放进请求的 Consumer 自行承担由此引起的前缀变化。

## Known Limitations and Deferred Work

- **没有注入** —— 接缝负责存储笔记并给出索引文件名，但这里没有任何东西把该索引载入模型请求。在某个 Consumer 承担之前，记忆只在模型主动调用时被写入和读取。
- **没有跨工作区记忆** —— 在一个检出目录里学到的事实，在另一个目录中不可达，因为 root 的作用域是单个目录。共享需要本接缝未定义的第二套寻址方式。
- **没有自动抽取** —— 没有任何东西把会话总结进记忆；每条笔记都来自一次显式调用。
- **没有垃圾回收或保留策略** —— 没有任何东西让已存笔记过期，因为有资格判定它过时的会话，通常并不是写下它的那个。
- **仅支持 Markdown 笔记** —— 被接受的名称以 `.md` 结尾，因此结构化记录（向量、表格）需要它们自己的词汇表。
