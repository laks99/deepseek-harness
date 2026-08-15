# @deepseek-ai/dsh-tool-artifact

[English](README.md) | 中文

面向模型的 **`artifact` 工具**：[`@deepseek-ai/dsh-artifact`](../artifact) 存储 seam 的发布方 Consumer。一次调用会把一份有名称、带版本的文本交付物写入 `ctx.artifactStore`，追加 seam 的 `artifact/saved` 记录，并只用一行回复模型，指明所发布的版本。

该工具既不拥有存储，也不拥有路由。字节存放在哪里由 Service Provider 决定（[`@deepseek-ai/dsh-artifact-local`](../artifact-local) 是第一个），而 API 网关的 `GET /api/artifact/<id>`（[`@deepseek-ai/dsh-host-apiproxy`](../../host/apiproxy)）负责把它们提供给查看方。

## 命令

| `command` | 必填 | 可选 | 效果 |
|---|---|---|---|
| `create` | `name`、`text` | `media_type`（默认 `text/html`） | 铸造一个新产物并发布第 1 版。`artifact_id` 会被拒绝：既指定已有产物又要求创建是自相矛盾，而不是更新。 |
| `update` | `artifact_id`、`text` | `name`、`media_type` | 发布该产物的下一个版本。省略 `name` 或 `media_type` 时，从被替换的那一版沿用。 |

`text` 始终是**完整**文档：不存在局部编辑，新发布的版本会整体替换上一版。媒体类型词汇来自 seam（`text/html`、`text/markdown`、`text/plain`）。

同时提供 `name` 与 `media_type` 的 `update` 无需读取上一版即可发布；只要有一项需要沿用，就要付出一次完整读取的代价，因为该 seam 没有只读取元数据的操作。

## 注册

工具在 `ctx.inject(['artifactStore'], …)` 下注册，因此只在挂载了后端时存在，后端消失时随之撤销。这是有意为之，而非直接报错失败：存储正是这项能力得以存在的前提，而一个永远只会拒绝的工具，会在每次请求上白白花费目录（catalog）token。执行还要求存在归属的 agent 会话，因为每个发布出去的版本都必须记录在它发生的地方。

## 模型把用户引向何处

只有当组合通过 HTTP 对外提供产物时，结果行才带 URL。工具在**调用时**读取可选的 `webServer` 服务，而不是在注册时读取：端口要等服务器绑定后才知道，而同一个工具在无服务器的 headless 组合中也必须原样工作。URL 就是 Web 界面打印的回环地址（`http://127.0.0.1:<port>/api/artifact/<id>`），且始终解析到该产物的最新版本。

在那里打开的内容是沙箱化的，而且对其中一种媒体类型来说，根本不是一个页面。该路由 `Content-Security-Policy` 的 `sandbox` 指令里只列出了 `allow-scripts`（完整策略见 [apiproxy README](../../host/apiproxy)），因此文档试图触发的链接、表单或下载都不会起作用——没有 `allow-forms`、`allow-popups`、`allow-top-navigation`，也没有 `allow-downloads`。`text/markdown` 以自己的内容类型提供，并带有 `X-Content-Type-Options: nosniff`，而浏览器没有该类型的渲染器，因此 markdown 产物会下载而不是打开；需要让用户直接在浏览器里阅读文档时，请选择 `text/html`。

## 会话记录

每次保存成功都会在提交点追加一条带 `ignorable: true` 的 `artifact/saved` 事件（[由 seam 声明](../artifact/README.md)）：当记录声称版本已发布时，该版本已经持久化。被拒绝的保存不追加任何记录。产物正文本身留在存储中，因此回放绝不会把它的字节重新引入模型的对话记录。

## 渲染

`presentCall` 返回 `kind: 'edit'` 的通用卡片——发布产物是一次改动——并且**不带** `locations`：字节存放在一个不透明标识符之下，而不是 UI 能打开的文件系统路径。

## 导出形态

函数/命名空间插件：导出 `name` / `inject` / `apply`，**没有** default。多余的 `export default` 会让 Loader 的 `unwrapExports` 折叠该模块并丢掉 `inject`（参见 [docs/postmortem/0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md)）。

## Model Experience

### 工具 schema

#### 模型看到什么

模型看到生成的 [`artifact` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-artifact)。

#### Token 影响

在该工具可见的每次请求上，都会产生固定的 schema 开销。

#### KV Cache 影响

只要定义与可见性不变，前缀保持稳定。插件生命周期变化，或产物存储被卸载，都可能使基于该 schema 的复用失效。

### 工具调用历史与结果

#### 模型看到什么

每次 assistant 工具调用都会把整份文档保留在它的 `text` 参数里。成功时只返回一行：挂载了 web 服务器时是 `Artifact <name> v<version>: <url>`，没有挂载时是 `Artifact <name> v<version> saved (id <artifactId>)`。稳定的失败信息包括 ``Error: artifact create requires `name`: give the document a display name.``、``Error: artifact create mints a new artifact and takes no `artifact_id`: use command "update" to publish a new version of an existing one.``、``Error: artifact update requires `artifact_id`: pass the identifier a previous create returned, or use command "create".``、`Error: artifact requires an owning agent session`，以及每种存储拒绝各自的一句话——标识符格式错误、名称不可用、正文超过上限、产物不存在、已存副本损坏、读取失败、写入失败，每一种都会说明下一步该怎么做。已发布的文档**不会**回显给模型：`artifact/saved` 会话事件是持久审计与 UI 状态，而不是第二条模型消息。

#### Token 影响

Token 增长与模型发布的每份文档成正比，且这些调用参数会一直保留到压缩为止。结果本身只有短短一行，长度不随文档变化。

#### KV Cache 影响

仅追加；新出现的内容跟在可复用的请求前缀之后，不会使已有的 KV Cache 条目失效。

## Known Limitations and Deferred Work

- **没有回读或列表工具** —— 模型一旦丢失 `artifact_id`，就无法再从存储中找回；标识符只存在于会话日志和它自己的结果行中，因此被压缩掉的调用无法恢复。
- **两个并发更新可能沿用过时的元数据** —— 后端的写入锁串行化的是版本分配，而不是本工具的“先读后写”这一对操作；因此，若一次重命名恰好落在另一次调用的沿用读取与其保存之间，它会被较旧的名称或媒体类型覆盖。正文与版本链仍然正确。要关闭这个窗口，需要 seam 提供只读取元数据的操作，已作为未来工作记入 [Agent Note](../../../.agents/notes/implemented/feature/2026-08-14-artifact-tool-and-serving.md)。
- **更新时沿用元数据的代价是一次完整读取** —— 省略 `name` 或 `media_type` 会完整读取被替换的那一版，因为该 seam 没有只读取元数据的操作。
- **没有产出文件行** —— [`ui-deliverables`](../../client/ui-deliverables) 依据改动的 `locations` 路径来收集产出，而产物没有路径，因此已发布的产物永远不会出现在某一轮的产出文件列表里。要展示它，需要一个按标识符寻址产物的 UI。
- **URL 只有回环地址** —— 通过反向代理或局域网地址访问的部署，拿到的仍是指向 `127.0.0.1` 的结果行；对外源地址选项要等到出现这类部署时再做。
- **仅支持文本媒体** —— seam 的词汇是 `text/html`、`text/markdown` 与 `text/plain`；二进制交付物需要自己的生命周期。
