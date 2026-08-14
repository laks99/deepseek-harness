# memory/ - 持久化 agent 记忆能力族

[English](README.md) | 中文

按工作区划分的记忆接缝、它的本地文件系统实现、通过它读写的面向模型工具，以及把索引放进模型请求的加载器。四者都是产品包。

| 包 | 角色 | ctx key |
|---|---|---|
| `memory/` | 记忆文件命名规则、始终加载的索引文件名、`memory/written` 日志事件，以及存储服务 | `ctx.memoryStore` |
| `memory-local/` | `DSH_HOME` 之下按工作区划分、仅属主可读的存储 | （注册到 `ctx.memoryStore`） |
| `tool-memory/` | 面向模型的 `memory` 工具：读取、整体替换、列出笔记，并追加 `memory/written` | （注册到 `ctx.tools`） |
| `memory-context/` | 把 `MEMORY.md` 作为一条持久 system-reminder 消息加载进每个会话的首次请求 | （监听 `agent/pre-step`） |

Service Definition 与 Service Provider 分成两个包，是因为预期的第二个 Provider 是同步式或远程的笔记存储：会话跨多台机器运行的部署需要它，同时不必引入文件系统后端的依赖。

两个 Consumer 分开也出于同样的理由：部署方可以让 agent 记笔记而不把它们放进每次请求，也可以加载一份由其他途径维护的索引。只挂载 `tool-memory` 时，笔记只能由模型按名读回；只挂载 `memory-context` 时，加载的是已经存在的内容。
