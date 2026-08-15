# Agent Note：SDK 运行时协议上的 `session/cancel`

Status: implemented

[English](2026-08-14-sdk-session-cancel.md) | 中文

## 问题

SDK 运行时协议只有三个方法——`initialize`、`session/prompt`、`shutdown`——并且没有任何停止工作的手段。调用方若在轮次进行到一半时判断 agent（智能体）走错了方向，或者自己触达了截止时间，就只剩一个杠杆：关闭运行时。`HarnessClient.close()` 会请求 `shutdown`，然后走 stdin-EOF → SIGTERM → SIGKILL 阶梯，因此放弃一轮的代价是整个进程——该运行时中的其他所有会话、这些会话所拥有的持久 shell 状态，以及下一次任务的子进程启动开销。两个 SDK 的 README 都在"已知限制"中如实写明了这一点，而 `dsh-sdk-subagent` 后端的 `dispose()` 之所以在本地把结果确定为 `aborted`，正是因为它没有可用的协议杠杆。

这项能力在下一层早已存在，并且已被另外两个前端使用，而它们在一个选项上并不一致。`Agent.cancel(cause, options)` 会中止当前轮次；ACP 桥接自己的 `session/cancel` 调用 `agent.cancel({ kind: 'user' })`，不带任何选项，因此它也会**丢弃** inbox，而宿主 API proxy 的 `sessions.cancel` 调用 `agent.cancel({ kind: 'user' }, { keepInbox: true })`，会保留 inbox。完全没有取消能力的只有 JSON-RPC 协议这一层。

## 决策

`session/cancel { sessionId }` → `{ status: 'cancelled' | 'idle' | 'unknown-session' }`，在 `HarnessSdkRequestMap` 中与 `session/prompt` 并列。

服务器把它映射为对该会话 agent 调用 `Agent.cancel({ kind: 'user' }, { keepInbox: true })`，且**从不创建 agent**——取消不是会话构造器。

**状态描述运行时看到了什么，而非它达成了什么。** 服务器在下达前的同一同步步骤中立即读取 `Agent.status`，为 `running` 则报告 `cancelled`，否则报告 `idle`。它总是会下达，因为对静止 agent 取消是被文档化的空操作，其返回值因此无法区分这两种情形；先读取才使答案具有信息量，而在同一步骤中读取才使它免于竞态。`idle` 意味着"服务器动作时没有任何活动在执行"——它既不保证从未排过队，也不保证接下来不会运行，因为 `keepInbox` 有意保留了尚未开始的工作。

**应答不等待收敛。** `Agent.cancel` 在中止信号发出后即返回；轮次随后通过自身机制回退，记录携带 `{ kind: 'aborted', reason: { kind: 'user' } }` 的 `turn/end`，而 agent 抵达静止会作为 `session.status` 的 `idle` 通知发布。该通知正是每个客户端已经用来关闭运行区间的既有结算信号，因此取消不需要第二个。约定仅仅是处理器不等待：实践中应答帧会先于 idle 通知写出，因为回退是异步的而应答不是，但该顺序是本实现 I/O 的结果，而不是对帧交错顺序的承诺，任何客户端都不应依赖它。

**`keepInbox: true` follow 的是宿主 API proxy，而不是 ACP 桥接。** `packages/host/apiproxy` 中的 `sessions.cancel` 本就下达完全相同的 `agent.cancel({ kind: 'user' }, { keepInbox: true })`；ACP 桥接的同名方法省略了选项，因而会丢弃排队工作。SDK 协议是 API proxy 的同类——排了若干提示词、只想停下当前这条的程序化调用方，并没有要求把其余的丢掉——因此它对齐该先例，与 ACP 的分歧是有意为之，而非疏漏。

**`unknown-session` 也覆盖脱离注册表的 agent。** 服务器在投递提示词前本就会用存活注册表校验每个 `SessionRecord`，因为仅重载 agent-loop 会留下指向"会静默接受调用"的 agent 的记录。现在两个方法共用该 `liveAgentOf` 校验；`prompt` 仍然抛错（它有一条无法投递的消息），而 `cancel` 把该情形折叠进 `unknown-session`——它的联合类型本就有"此处没有存活 agent"这个值，因此不需要异常。

**TypeScript 客户端，两层都覆盖。** `HarnessClient.cancel(sessionId)` 返回解包后的状态，并对封闭联合类型进行校验（无法识别的值是 `SdkProtocolError`，与 `prompt` 处理缺失 `messageId` 完全一致）。`RunOptions.signal` 把 `AbortSignal` 接入 `HarnessSession.run`：监听器在提示词入队**之后**挂接，这样取消指向的是运行时确实持有的会话；进入时信号已处于 abort 状态的，会在提示词被接受后立即触发。被中止的运行会 **resolve** 而非 reject——关闭区间的是被取消 agent 抵达 idle 的收敛，而在此之前收集到的事件正是调用方想要的。运行时拒绝的取消会被吞掉：它无法通过一次挂起中的运行来报告，而真正的传输丢失本就会拒绝该运行所等待的订阅。

**Python 客户端：只提供底层方法。** `HarnessClient.cancel(session_id)` 返回相同状态，类型为 `CancelStatus`，由 pydantic 的 `Literal` 模型校验，因此联合类型之外的状态会像该客户端中每个格式错误的响应一样抛出 `ValueError`。没有异步变体，因为不存在异步客户端——Python SDK 全程基于线程，被文档化的模式是在 `Session.run()` 阻塞期间从另一个线程调用 `cancel`（客户端本就会序列化自己的写入）。`JsonRpcError` 加入该包的公开导出，因为 `cancel` 在文档中声明会抛出它。

## 备选方案

**对未知会话返回 JSON-RPC 错误。** 这是显而易见的映射——类似 `-32602` 的"没有该会话"——也是严格解读"配置错误要大声失败"所暗示的做法。已否决：取消在设计上是幂等的，而幂等意味着第二次调用必须成功。一个先取消、看到会话结束、又在重试路径上再次取消的客户端并没有做错什么；取消运行时已释放的会话同样如此。把它变成异常，就迫使每个调用方去捕获并忽略某个特定错误码，才能表达"无论你处于什么状态都停下来"——而这正是该请求的全部意图。结果联合类型表达了同样的含义，却不必让调用方去区分协议失败与预期结果——而且它让错误通道继续表示"你的请求格式错误，或运行时出了故障"，这正是 `initialize` 的非法 `maxTokens` 与 `prompt` 的脱离 agent 仍在使用的含义。

**在收敛之后应答（`await agent.whenIdle()`）。** 等待起来更令人安心：应答将证明 agent 已停止。已否决：`whenIdle()` 会跟随在被观察的驱动器退役之前启动的替代工作，因此在繁忙会话上，它可能比取消晚出无界的时长——对最需要快速答复的调用方而言，这是一个永不超时的请求。更糟的是，它会把应答变成一次结算，却仍不是**有关联的**结算：协议没有逐提示词结果，因此"agent 现在空闲了"依然说不出是哪一轮结束了。下达才是诚实的约定，而 `session.status` 本就为需要的人承载着收敛信息。

**通过跳过调用来报告 `idle`。** 如果 agent 是空闲的，`cancel` 就是空操作——何必调用？已否决：这会把状态从观察变成决策。读取与动作之间的任何间隙都是唤醒输入可以到达的窗口，而跳过调用会把这个窗口扩大成一项策略。始终下达可让两种状态走完全相同的代码路径，于是状态唯一影响的就是告诉客户端什么。

**`keepInbox: false`。** 这会让取消意味着"停止并遗忘"，把排队工作与当前轮次一并丢弃——按字面理解，这或许是更直觉的读法。已否决：它会静默销毁调用方提交并已拿到回执的持久输入，还会为用户从未看到运行的消息记录一次已取消的 inbox splice。`keepInbox: true` 把操作范围限定在活动上，而活动正是调用方要求停止的东西；想要清空队列的客户端可以停止发送提示词，想要全部消失的客户端仍然有 `close()`。ACP 桥接为交互式前端选择了相反的做法——在场的人类可以直接重新输入被丢弃的内容——而程序化的 SDK 调用方没有这样的退路。

**用 `DeepSeekHarness.cancel(sessionId)` 取代 `run` 的信号。** 机制更少，也是任务简报允许的退路。之所以否决，是因为接入 `run` 既有的等待逻辑最终只需六行：`AbortSignal` 是 TypeScript 调用方在截止时间与用户主动停止场景中本就使用的词汇，它能免费与 `AbortSignal.timeout()` 和 `AbortSignal.any()` 组合，而单独的方法会让每个调用方都写同样的"留住 session id，再拿它与运行竞速"的样板代码。底层 `HarnessClient.cancel` 仍然保留给自行管理区间的调用方。

## 影响

**取消对每个请求至多下达一次，且仅代表下达。** 一次 `session/cancel` 产生一次 `Agent.cancel` 调用；没有重试，不会为尚不存在的会话排队取消，也没有任何应答承诺 agent 已经停止。需要证据的客户端等待 `session.status` 的 `idle`；需要知道**什么**停止了的客户端读取 `turn/end` 事件的 `aborted` 原因。取消首个提示词尚未被应答的会话会得到 `unknown-session`——此时客户端还拿不到那条提示词的回执，因此从客户端自身的视角看，它也还不算一个会话。

**尚未开始的工作能在取消中幸存。** 这是 `keepInbox: true` 可见的边缘：在驱动器认领之前被取消的提示词会留在 inbox 中，并在下一次唤醒时运行。因此客户端观察到的轮次区间可能并不是该会话上的最后一次活动，而放弃一次运行后又复用同一 session id 的调用方，可能会在后续区间中看到那条被放弃提示词的答复。

**协议仍然没有版本协商，因此这个新方法是第一个可能缺席的东西。** 依据本协议构建的客户端在面对较旧运行时时，会得到该运行时分发器的错误——`-32603`，消息为 `unknown DeepSeek Harness SDK runtime method: session/cancel`，而不是传输层的 `-32601`（后者仅在完全没有安装请求处理器时才触发）。两个 SDK 都原样呈现为各自的类型化协议错误，两份 README 也都写出具体错误码而非泛泛描述，因为想做能力探测的客户端没有别的可匹配之物。`run` 的信号路径有意吞掉它：较旧的运行时无法履行中止，但该次运行仍在收集真实事件，也仍应把它们返回。

**中止路径由一个手写的 snapshot 场景固定，而不仅仅是单元测试。** `llm-replay` 的 `hang` 条目会在其前缀 chunk 抵达循环之后、等待取消之前写出一个就绪标记文件，因此 `examples/jsonrpc-agent/tests/snapshots/cancel/` 能通过真实客户端驱动组装后的运行时：该场景轮询该标记、发出 abort，并固定通知流、持久日志中 `aborted` 的 `turn/end`，以及 `finalResponse` 为空的 `RunResult`。最后这个字段正是流式进行中中止的诚实结果——被流式发出的文本只以 `assistant/chunk` 事件存在，因为从未提交过任何 assistant 消息。该场景不需要 API key，也从不重新录制；它还要求为 SDK snapshot 测试框架加入 `replay.override.json` sidecar 的注入能力，此前它没有任何途径传递该文件。

**两份 README 去掉了各自最显眼的限制，另一份则得到了更精确的限制。** 协议包与客户端包不再声称"放弃轮次意味着关闭运行时"；剩下的表述更窄，而且现在可被测试——取消作用于整个会话而非单条提示词，并且它不指名任何一轮。`dsh-sdk-subagent` 后端的 `dispose()` 曾被记录为"因为协议层面没有提示词取消"才在本地结算；该理由现已失真，因此那里的说明记录了真正的理由：dispose 回收的是整个子运行时，严格多于某个会话的一轮，因此协议方法对它毫无收益。
