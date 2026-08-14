# artifact/：持久产物能力族

[English](README.md) | 中文

具名产物存储 seam 及其本地文件系统实现。两者均为产品包。

| 包 | 角色 | ctx 键 |
|---|---|---|
| `artifact/` | 产物标识、文本媒体类型词汇、`artifact/saved` 日志事件与存储服务 | `ctx.artifactStore` |
| `artifact-local/` | `DSH_HOME` 下仅所有者可访问的带版本存储 | （注册至 `ctx.artifactStore`） |

这些角色拆分到两个包，是因为预计第二个 Service Provider 是远程对象存储。面向模型的工具，以及把已存产物提供给查看方的路由，都是各自独立的 Consumer，不在此处。
