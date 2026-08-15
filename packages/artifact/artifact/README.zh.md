# @deepseek-ai/dsh-artifact

[English](README.md) | 中文

持久产物 seam。`ctx.artifactStore` 以稳定标识保存有名称、带版本的文本交付物：`save` 发布一个版本并返回 `ArtifactRecord`，`read` 返回按该记录校验过的最新版本，`list` 返回每个产物的最新版本，按最近更新在前排序。

`ArtifactId` 命名的是整条版本链，而不是其中某一个版本。调用方不提供标识时，`save` 会新铸一个；把标识传回去则发布该产物的**下一个**版本；传入未对应任何已存产物的标识会被拒绝，而不是当作新建。所有实现都原子地发布：保存失败后，之前发布的版本仍可读取，也不会出现只发布了一部分的版本。`read` 会拒绝实现方不可能铸出的标识，而不是拿它去存储中解析。

seam 拥有标识、`ARTIFACT_MEDIA_TYPES` 词汇与 `artifact/saved` 日志事件。它不拥有保留策略、渲染，也不拥有对外提供服务的路由：字节存放在哪里由 Service Provider 决定，查看方如何取到则由 Consumer 决定。这也是 Service Definition 单独成包的原因——[`@deepseek-ai/dsh-artifact-local`](../artifact-local) 是第一个 provider，预计第二个是远程对象存储。

## 日志事件

`artifact/saved`（`ArtifactSavedEventData`）是仅存在于日志、非 surface 的 `SessionEventMap` 成员，并在信封中标记为 `ignorable`：丢失它不会改变日志其余部分的重建结果。每条记录命名的是被发布的那个版本，因此读取方需要按 `artifactId` 折叠出最大的 `version`，才能知道查看方会看到什么。正文留在存储中，所以重放绝不会把产物字节重新引入模型 transcript。本包声明该事件；追加它的 Consumer 另行发布。

## 失败

`ArtifactError.code` 的类型是 `ArtifactErrorCode`——由 seam 拥有的**封闭**联合类型，而不是自由字符串，因此消费方的 switch 可以以 `assertNever` 收尾。这七个成员命名的都是与存储介质无关的条件：远程对象存储拒绝格式错误的标识、超限的正文，以及缺失或损坏的对象，理由与文件系统完全相同——因此新增第八个是 seam 的决定，而不是某个 provider 的。消费方按 `code` 路由，绝不依赖原型链，因此远程实现可以抛出结构上等同的自有错误。

## 模型体验

无，因为该 seam 不注册任何提示词、工具 schema 或结果；面向模型的产物工具是另一个 Consumer。

#### KV Cache 影响

不会直接导致 KV Cache 失效；把产物引用放入请求的 Consumer 负责其中的前缀变更。

## 已知限制与暂缓事项

- **没有垃圾回收或保留策略**：不存在让已存产物过期的机制，因为已恢复和 fork 后的会话可能引用生产会话已不再拥有的版本链。
- **仅支持文本媒体**：`ARTIFACT_MEDIA_TYPES` 只接受查看方可直接渲染的 UTF-8 文本；图片、PDF 和归档文件需要能识别容器格式的生命周期，本 seam 未作定义。
- **没有远程 provider**：唯一的实现存储在宿主文件系统上，因此查看方运行在别处的部署需要先有第二个 `ArtifactStore`，产物才可达。
- **尚无对外提供服务的接口**：seam 返回的是记录和文本，绝不是 URL；把它提供给浏览器由 apiproxy/carrier Consumer 拥有（见[产物存储 Consumers 一节](../../../docs/subsystems/artifact-store.md#consumers)）。
