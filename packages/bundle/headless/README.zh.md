# `@deepseek-ai/dsh-headless`

[English](README.md) | 中文

dsh 一次性任务组合包。[`cordis.patch.yml`](cordis.patch.yml) 直接叠加在 [`dsh-base`](../base/README.md) 之上：提供编码 persona 和工具模式、禁用 HMR（热模块替换）、将 Code Mode 的 worker 作为核心执行能力挂载，并插入本包的 `headless-runner` 插件（配置为 `{task, outputFormat}`，从注入的 `headlessStartup` 提供方解析）。它不挂载任何 Host、HTTP server、Web runtime 或浏览器插件。

Loader 结算后，runner 读取共享的 [`ctx.agentDefaultModel`](../../core/agent-default-model/README.md)，通过 `ctx.agents` 创建一个全新的持久化 Agent（智能体），将任务作为普通用户消息提交，并等待完全停稳。它对 Session 执行 flush 后再汇总自身持有的持久化事件区间，按 `outputFormat` 选定的形式写入 stdout，再经启动器提供的 `ctx.appExit` 宿主钩子（[`dsh-cmdline`](../../boot/cmdline/README.md)）请求退出（最终 `turn/end` 完成 → 0，否则为 1）。最终结束原因为 `error` 时，还会将 code 与 message 写入 stderr；成功运行时 stderr 保持为空。进程不会打开监听端口。这次调用就是这个应用的命令行：普通 `headless-startup` 提供方（[`src/startup.ts`](src/startup.ts)）注入 `ctx.cmdlineArgs`（[`dsh-cmdline`](../../boot/cmdline/README.md)），读取 `dsh --profile headless "task"` 的位置参数与 `--output-format`、打印应用自己的 `--help`，并提供 `headlessStartup`；runner 注入该服务，再从惰性配置中读取两者。缺失或只有空白的任务，以及不属于下述两个取值的 `--output-format`，都会在 runner 激活前被拒绝。

## 输出格式

`--output-format text`（默认）打印本次运行最后一条非空 assistant 文本并换行，除此之外不写任何内容。

`--output-format stream-json` 每行写一个 JSON 对象，且不写其他任何字节：没有横幅，也没有末尾的文本行。本次运行自身 session 提交的每个事件——从 Agent 尚未创建时的第一个事件起，按 `seq` 顺序——在提交时即刻输出，运行的终止帧永远是最后一行。树中其他 session（包括委派子智能体的 session）的事件不会进入该流。

```jsonl
{"type":"event","event":{"type":"turn/start","seq":4,"time":1755100000000,"data":{"turn":1}}}
{"type":"result","finalResponse":"the tests pass","turnEnd":"completed"}
```

`event` 帧原样承载 session 日志信封（[`dsh-session`](../../core/session/README.md)），因此读取方对该流和对持久化日志使用同一套解析。`finalResponse` 就是 `text` 模式会打印的文本，`turnEnd` 是最终 `turn/end` 的 reason kind——区间内没有结束任何 turn 时为 `null`。两种格式的退出码与 stderr 完全一致，下文的帧写入失败除外——那种情况只有 `stream-json` 才会出现。

运行在产出结果之前失败时，该流依然会被终止：写出 `{"type":"result","finalResponse":"","turnEnd":null}`，把原因报到 stderr，并以 1 退出。因此，阻塞等待 result 帧的消费方在任何路径上都会解除阻塞。`turnEnd: null` 因此有两种成因——区间内没有结束任何 turn 的正常完成，以及这条失败路径——二者都以 1 退出；区分它们的是 stderr：前者为空，后者是失败信息。

某一帧无法序列化或无法写出是唯一的例外，而且它属于硬失败而非缺口：runner 将其报到 stderr、以 1 退出，并不再写出任何帧（也包括 result 帧），因此读取方不会看到 `seq` 出现空洞，也不会看到比丢失事件“活得更久”的 result 帧。

## 模型体验

无影响，因为 runner 把任务作为普通用户消息提交；提示词与工具由 base 和 headless 组合包中的相应条目提供。

#### KV Cache 影响

无；runner 不向请求前缀添加任何内容。

## 已知限制与暂缓事项

- **只提交一个任务**：runner 没有用于交互式后续输入的 surface；它会等待 Agent 在返回 idle 前完成的所有工作，并打印该区间内最后一条非空 assistant 消息。
- **`ctx.appExit` 由启动器持有**：在 `dsh` 启动器之外启动 headless profile 会在激活时明确报错，直到宿主提供该退出请求。
- **`stream-json` 帧的稳定性等同于 session 日志**：`event` 帧就是一条 session 日志信封，因此该格式跟随 `SESSION_FORMAT_VERSION`，而后者在正式发布前不提供兼容性承诺。需要扛住日志格式变更的读取方应基于 `type` 分派并忽略未知成员。
- **拆除阶段的事件不进入流**：观察器在 flush 屏障处即被释放，以保证没有任何内容能排在 result 帧之后。插件在树销毁期间追加的事件会进入持久化日志，但不会进入该流。
- **强制退出可能截断该流**：关停期间的 `SIGINT`，或销毁超出启动器五秒宽限的情况，都会调用 `process.exit`，从而丢弃 stdout 中尚未写完的缓冲内容。整个 session 的帧远多于末尾一行文本的字节量，因此消费缓慢或被暂停的读取方是暴露面。`SIGINT` 也是流式运行唯一的停止手段——一旦开始就没有其他方式能中断它——因此这是结束一次长时间运行的正常方式，而不只是罕见的竞态，也是唯一可能在没有 result 帧的情况下终止该流的路径。有界的排空逻辑应属于启动器共享的关停控制器（每个 surface 都在用），而不属于本组合包。
