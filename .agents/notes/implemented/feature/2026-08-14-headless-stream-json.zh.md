# Agent Note: headless 组合包上受支持的 stream-json 输出格式

Status: implemented

[English](2026-08-14-headless-stream-json.md) | 中文

## Problem

`dsh --profile headless "task"` 只打印一行：最后一条非空 assistant 文本。调用方若想知道这次运行做了什么——调用了哪些工具、turn 因何结束、花了多少 token——只能等进程退出，再从 `.dsh/sessions` 读取持久化的 session 日志；这要求在同一台机器上、持久化条目已挂载，并且知道日志落在哪里。运行期间没有任何内容流出，因此自动化无法展示进度；而一次始终没有到达 `turn/end` 的运行，留给调用方的只是一行空文本。

能回答上述全部问题的事件流其实早已存在，也早已为快照序列化过：`examples/headless-agent/tests/fixtures/headless-driver.ts` 为每个提交的 session 事件写出一个 JSON 对象，而每个 headless 快照的期望文件都由它录制。那个 emitter 被明确标注为仅供测试——产品无法请求它。

## Decision

`--output-format <text|stream-json>`：由应用自己的命令行 surface（`headless-startup`，与任务位置参数并列）解析，并作为普通配置提供给 runner 条目，默认值为 `text`。

`text` 与此前行为逐字节一致：最终 assistant 文本加一个换行。

`stream-json` 每行写一个 JSON 对象，stdout 上不写其他任何内容。帧的形式：

- `{"type":"event","event":<session 日志信封>}`——本次运行自身 session 每提交一个事件即写出一帧，因此 `seq` 顺序就是日志记录的顺序。
- `{"type":"result","finalResponse":<string>,"turnEnd":<kind|null>}`——永远是最后一行。`finalResponse` 就是 `text` 模式会打印的文本；`turnEnd` 是最终 `turn/end` 的 reason kind，区间内没有结束任何 turn 时为 `null`（这种情况本来就以 1 退出并打印空文本行）。

两种格式的 stderr 与退出码完全相同：终止原因为 `error` 时仍写出 `dsh: <code>: <message>`，最终 turn 为 `completed` 时仍以 0 退出，否则以 1 退出。

**流在 Agent 存在之前就已开始。** runner 先生成 `SessionId`，安装按该 id 过滤的 `session/event` 监听器，然后才调用 `agents.create`；于是 session 的起始事件（权限预设、沙箱模式、任务的收件箱回执）成为帧，而不是调用方需要另行重建的历史。监听器在 flush 屏障处、即 `whenIdle()` 与 `sessions.flush()` 之后被释放，这正是 result 帧可证明为最后一帧的原因：销毁期间追加的事件已无处可去。按 session id 过滤同时把委派子智能体的子 session 挡在父流之外。

**每条路径都会终止该流。** writer 在插件挂载处创建，而不是在运行内部创建，因此驱动自身的失败处理仍持有它：运行抛错时（例如 `agents.create` 被拒绝）会先写出 `{"type":"result","finalResponse":"","turnEnd":null}`，再把错误报到 stderr 并以 1 退出。无论发生什么，阻塞等待 result 帧的消费方都会解除阻塞，而原因仍留在 stderr——两种格式本就把它放在那里。

**无法序列化或无法写出的帧属于硬失败**，绝不静默丢行：writer 将其报到 stderr、请求以 1 退出并关闭该流，因此读取方不会看到 `seq` 缺口，也不会看到比丢失事件“活得更久”的 result 帧。`Session.append` 已经证明每个事件的 data 可 JSON 序列化，所以这条路径守护的是流本身（管道断开、stdout 已关闭），而不是日志。

**格式只有一个归属。** `packages/bundle/headless/src/stream-json.ts` 持有帧类型、`--output-format` 接受的取值集合以及 writer。快照 fixture driver 改为导入该 writer，而不再自行拼装记录；于是那十个通过 `runFixtureTurn` 驱动任意组合的场景钉住的就是产品的线上格式，而随附的这个 flag 由它自己的场景端到端证明（在真实 profile 上执行 `dsh --profile headless --output-format stream-json`，其期望流就是持久化 session 日志中同序的事件）。

## Alternatives considered

**用裁剪后的事件 schema 取代原样信封。** 把每个事件投影为稳定的产品化记录（`{kind: "tool_call", name, args}`）可以让读取方与 `SESSION_FORMAT_VERSION` 解耦，并隐藏内部事件类型。否决：这等于再设计、再撰写文档、再版本化一套面向模型可见的词汇，并且要对一个可合并扩展的事件映射保持穷尽——每个新增事件的插件都必须补一个投影，否则就悄无声息地不可见。信封本来就是持久化日志、replay fixture 与快照归一化器共同使用的格式，能解析其一就能解析其二；而代价落在本仓库已经接受的位置：正式发布前，该格式跟随 session 日志，不提供兼容性承诺（已写入包 README 的已知限制）。

**只输出本次运行的 turn 区间，与 `text` 模式的折叠一致。** 这与 `finalResponse` 对称，并会跳过 turn 之前的初始化事件。否决：那些事件（权限预设、沙箱模式、运行时上下文消息）恰恰是自动化审计“这次运行被允许做什么”所需的内容；而“这个 session 记录的全部内容”是一条没有边界可争的规则。

**把 emitter 留在 fixture 里，另在产品中再写一个。** 改动最小——已录制的期望流一行都不用动。直接否决：一种线上格式有两个归属，正是二者产生漂移的方式；而且 fixture 的记录（`session_event`、每行一个 `sessionId`、result 中的聚合 `usage`）从来不是按产品契约设计的。移植的代价是机械重写九个期望文件与兄弟套件中的五处 result 断言；聚合 `usage` 并未丢失，因为被它求和的那些逐步 usage 事件本身就是帧。

**单独的 `--stream-json` 布尔 flag。** 否决：格式是一个选择，因此应是一个取值集合封闭的选项；成对布尔量会引入“两者同时置位”的非法状态，也没有容纳第三种格式的位置。

## Consequences

自动化现在无需触碰文件系统即可消费一次实时的 headless 运行，并且无需仅凭退出码推断，就能区分被中止的 turn 与已完成的 turn。只读一行的消费者加一次 `type` 判断即可继续工作。

该格式与 `SESSION_FORMAT_VERSION` 耦合：session 日志的变更就是流的变更，且正式发布前两者都不提供兼容性承诺。文档要求读取方基于 `type` 分派并忽略未知成员。

快照 fixture driver 不再独立于随附的包——`examples/` 现在声明 `@deepseek-ai/dsh-headless`，对 writer 的改动会牵动每一条已录制的 headless 流。这种耦合正是目的所在：这些已录制的流现在是关于产品的证据，而不是关于测试辅助代码的证据。

流中只有两种帧，因此读取方无法把“被抑制的横幅”与“没有产生输出的运行”区分开；该格式没有容纳带外诊断的位置。runner 需要在帧之外表达的内容仍走 stderr，这也是 stderr 保持不变、而未被折进某个帧的原因。

有两个截断窗口仍然存在，二者都已记入包 README。在 flush 屏障处释放观察器正是 result 帧成为最后一帧的原因，同时也意味着插件在树拆除期间追加的事件只会进入持久化日志，而不会进入该流。此外，强制退出——关停期间的 `SIGINT`，或销毁超出启动器五秒宽限——会调用 `process.exit` 并丢弃 stdout 的缓冲内容；整个 session 的帧远多于一行文本的字节量，因此消费缓慢的读取方在这里是暴露面，而 `text` 模式实际上并不暴露。能够关闭该窗口的有界排空逻辑属于启动器共享的关停控制器（服务于每个 surface），所以本组合包选择记录这一窗口，而不是伸手改动它。
