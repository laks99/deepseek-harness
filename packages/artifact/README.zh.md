# artifact/：持久产物能力族

[English](README.md) | 中文

具名产物存储 seam、它的本地文件系统实现，以及通过它发布产物的面向模型工具。三者均为产品包。

| 包 | 角色 | ctx 键 |
|---|---|---|
| `artifact/` | 产物标识、文本媒体类型词汇、`artifact/saved` 日志事件与存储服务 | `ctx.artifactStore` |
| `artifact-local/` | `DSH_HOME` 下仅所有者可访问的带版本存储 | （注册至 `ctx.artifactStore`） |
| `tool-artifact/` | 面向模型的 `artifact` 工具：发布一个版本并追加 `artifact/saved` | （注册至 `ctx.tools`） |

Service Definition 与 Service Provider 拆分到两个包，是因为预计第二个 provider 是远程对象存储。把已存产物提供给查看方的路由是另一个 Consumer，它与 API 网关放在一起（[`host/apiproxy`](../host/apiproxy)），因为对外提供服务属于传输层关注点，而非产物本身的关注点。
