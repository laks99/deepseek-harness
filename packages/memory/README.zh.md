# memory/ - 持久化 agent 记忆能力族

[English](README.md) | 中文

按工作区划分的记忆接缝、它的本地文件系统实现，以及通过它读写的面向模型工具。三者都是产品包。

| 包 | 角色 | ctx key |
|---|---|---|
| `memory/` | 记忆文件命名规则、始终加载的索引文件名、`memory/written` 日志事件，以及存储服务 | `ctx.memoryStore` |
| `memory-local/` | `DSH_HOME` 之下按工作区划分、仅属主可读的存储 | （注册到 `ctx.memoryStore`） |
| `tool-memory/` | 面向模型的 `memory` 工具：读取、整体替换、列出笔记，并追加 `memory/written` | （注册到 `ctx.tools`） |

Service Definition 与 Service Provider 分成两个包，是因为预期的第二个 Provider 是同步式或远程的笔记存储：会话跨多台机器运行的部署需要它，同时不必引入文件系统后端的依赖。

这里没有任何东西决定模型在会话开始时读到什么。接缝负责存储笔记并给出索引文件名；把该索引放进请求是另一个 Consumer 的职责。
