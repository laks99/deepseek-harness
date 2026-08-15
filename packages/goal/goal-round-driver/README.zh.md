# @deepseek-ai/dsh-goal-round-driver

[English](README.md) | 中文

[`ctx.goals`](../goal/README.md) 的同会话续行驱动器。它通过公开 `Agent` 与会话服务，把 phase 为 active 且已启用续行的目标转换为连续的 [Goal Round](../../../docs/glossary.md#goal-round)；[同会话驱动器 Agent Note](../../../.agents/notes/implemented/feature/2026-07-19-same-session-goal-round-driver.md) 记载竞态与生命周期方面的设计理由。

## 组合

```yaml
- id: goal
  name: '@deepseek-ai/dsh-goal'

- id: tool-goal
  name: '@deepseek-ai/dsh-tool-goal'

- id: goal-round-driver
  name: '@deepseek-ai/dsh-goal-round-driver'
  config:
    allowAutoResume: true
```

`allowAutoResume` 是[会话恢复后自动续行](#auto-resume)的部署总开关；设为 `false` 会恢复始终停用续行的姿态。`maxGoalRounds` 属于目标定义，面向模型的阻塞阈值则属于 [`dsh-tool-goal`](../tool-goal/README.md)；在驱动器中重复任一数值都可能产生分歧策略。

## Round 约定

当对应的活跃 agent（智能体）实例处于 idle 状态，且目标 phase 为 active、已启用续行并有剩余容量时，驱动器先为待处理 goal 变更创建检查点，再预留 `roundsStarted + 1`，对应当前 `{ goalId, revision }`。它会排入一条 `<goal_round>` 提示词，并携带 `GoalMessageSource`。`agent/pre-step` 监听器会在下游监听器前后验证完整的已领取记录与当前 goal；只有进入步骤的 `user/message` 才会增加 `roundsStarted`。因陈旧而被拒绝的预留不会消耗 Round 编号。

`MessageId` 通过持久 inbox 插入和领取来标识预留消息；它不标识轮次结果。人类消息不消耗 goal 上限。如果人类工作在预留前进入 inbox，或加入预留的待处理批次，自动工作会让行，直到 agent 进入 idle；混合批次中的待处理自动提示词会被拒绝，只有在该检查点之后才重新预留。

保留的提示词会点明经过 JSON 引用的目标与 `round/maxGoalRounds`，将当前工作区、工具结果和持久会话状态视为权威信息，要求在完成前提供证据，并要求在工作仍未完成时保持目标 active。引用可将多行或形似标签的目标文本保留为数据。goal 生命周期变更仍必须通过 `dsh-tool-goal` 的独立权限检查。

## Idle 检查点

整个 agent 进入 idle 时，持久 goal phase 和 revision 具有权威性。phase 为 active、已启用续行且仍有容量的 goal 会预留下一 Round；完成、暂停、阻塞和编辑都会阻止续行。驱动器不会通过关联 goal 消息与 `turn/end` 来对前一段活动分类，因此提供方错误和 token 上限不属于提示词级 goal 结果。

## 生命周期与持久性

`goal/changed` 会产生持久性义务。排队工作前，驱动器会等待 `ctx.sessions.flush()`，并在等待后重新检查 goal revision 与竞争输入。通过 `agent/error` 到达的 flush 失败会停用续行，避免另一 Round 启动。

此插件加载到现有 agent 上时绝不会继承续行启用状态。`GoalService.disarm()` 会移除进程本地权限，而不改变持久 phase、revision 或历史；之后由用户明确授权的 resume 会记录重新启用续行。会话 resume 和 fork 后，goal 领域通过 `agent/session-start` 处理应用相同规则。

<a id="auto-resume"></a>

## 会话恢复后自动续行

被人类标记 `autoResume` 的目标带有在进程重启后继续工作的长期授权。source 为 `resume` 且 intent 为 `interactive` 的 `agent/session-start` 恰好开启一次重新启用机会，并在下一次 idle 驱动轮次中兑现，使包括 goal 领域自身停用续行在内的所有 session-start 监听器都已完成。只有当 `allowAutoResume` 打开、持久目标 phase 为 active 且设置了 `autoResume` 并仍有剩余容量、会话头部不含 `parentSession` 时，驱动器才会重新启用续行。重新启用会提交一次普通的 `resume` 变更，因此这次重新激活可以像人类 resume 一样从日志重建，Round 上限也从持久的 `roundsStarted` 继续计数，而不是重新开始。

正因为该变更在形式上与人类操作无法区分，每次成功重新启用还会追加一条仅记录日志的 `goal/auto-resumed` 审计事件，写明目标、自动 `resume` 写入的 revision、它授权的 Round，以及上限内剩余的 Round 数。该事件为 `ignorable`，因此不认识该类型的构建仍能读取会话。人类 resume、maintenance resume、fork 出的谱系，以及任何被拒绝或失败的重新启用都不会追加，因此该事件的存在正是读者判断“无人请求此次续行”的依据。

`intent` 区分“人类打算在此会话中工作”与“调用方只是需要一个活跃 agent”。宿主重命名会话、读取模型目录、切换模型或更换 agent preset 时，以 `maintenance` 恢复会话；用这种方式触碰已归档会话不得开始消耗模型 Round。有意的 resume 路径保持默认的 `interactive`：旧版 `/api` 提示词路径的 `ensureSession`、普通的 Remote 会话查找，以及由 `resumeSessionId` 重新挂载的已配置 agent。该 intent 是进程本地的，绝不写入日志：排入的 Round 本身就是持久事件，因此不记录恢复原因也能保持回放一致。

这一种情形之外的一切都保持停用续行，需要人类介入。phase 为 paused、blocked 或 complete 的目标绝不会重新启用续行，因为它们的持久 phase 已经记录了人类尚未复审的决定。即使设置了该标志，fork 出的谱系也绝不重新启用续行：fork 会继承目标及其已准入 Round，因此两条谱系在同一 Round 预算下继续同一目标会重复工作。source 为 `startup` 的 session-start 同样不开启机会；`clear` 与 `compact` 是 `SessionStartSource` 中今天没有任何生产方发出的成员，即使将来出现也不会开启机会。驱动器绝不自行设置 `autoResume`；只有经由 [`dsh-tool-goal`](../tool-goal/README.md) 或 `/goal` 的人类背书 create 或 edit 才能设置。

取消会移除 inbox 中待处理的工作，或留下 agent 范围的 aborted 状态。在下一次 idle 检查点，驱动器会暂停存在已预留或已准入尝试的 goal，避免取消后自动重启；与 goal 尝试无关的取消只会撤销进程本地续行权限。如果 pause 变更失败，驱动器会回退到停用续行。插件 teardown 会关闭准入，停用所有活跃 goal 的续行，以 `parent` cause 取消正在进行的工作，并在事件防护仍生效的情况下等待驱动器和 agent 完全停稳。

## 模型体验

### Goal Round 提示词

#### 模型看到的内容

每个已准入 Round 都是一段保留的用户角色 `<goal_round>` 块，其中点明完整目标与正数 Round 编号。更早的用户消息、goal 状态快照、assistant 输出与工具记录仍保留在同一会话历史中。

#### Token 影响

每个已准入 Round 会增加一个固定指令块和目标。后续请求会重新发送保留的 Round，直到压缩（compaction）将其遮蔽；不会创建新 agent，也不会复制对话前缀。

#### KV Cache 影响

在一个 epoch 内仅追加：每个已准入 Round 都会在可复用前缀后扩展现有对话。压缩可能替换派生历史后缀，并移动可复用边界。

## 已知限制与暂缓事项

- **没有独立评估器**：面向模型的 goal 策略会判断证据是否足以完成，以及 blocker 在语义上是否未变；评估器支持的认证仍保持暂缓。
- **只在同一会话执行**：此包有意不 spawn 新 agent、不 fork 会话前缀，也不实现 Ralph 风格的独立尝试；该工作流属于单独的插件层。
- **已接受队列的卸载竞态**：Cordis 插件卸载是异步的。已经被 agent inbox 接受的 goal 提示词可以在卸载开始前启动并消耗其 Round；teardown 随后会取消请求、停用 goal 的续行并等待完全停稳。不会再启动后续 Round。
- **只有 Round 上限，不是资源预算**：token、货币、时间与提供方配额策略保持独立。对应的会话事件不会归属于 goal 消息，也不会映射为 goal 阻塞代码。
- **异常情况不自动重试**：暂时性的提供方与持久化失败需要之后由用户授权 resume，而不会采用隐式重试策略。
- **自动续行只覆盖 interactive resume**：`clear` 与 `compact` 是今天没有生产方的 session-start source，因此无人触发；如果压缩边界将来会重新发布会话，它是否应保留自动续行是一个待解问题，归属于 compaction seam。
- **恢复的目标没有跨进程锁**：两个进程恢复同一份持久会话时都会重新启用续行并各自排入 Round，在同一 Round 预算下重复工作。fork 规则已按谱系拒绝这一类风险，而 resume 路径没有等价栅栏，因为 harness 中尚无组件拥有跨进程会话归属权。
- **headless 流不展示自动续行运行的任一 goal 变更**：自动重新启用发生在流订阅之前，终局的上限阻塞发生在最后一条结果之后，因此由 goal 驱动的 headless 运行不会为二者发出任何 `goal/change` 帧。会话日志同时记录了两者，持久层面没有丢失；扩宽流的窗口以覆盖它们已记录为后续工作。
- **无人值守 Round 遇到需审批的工具会 fail closed，且仍消耗该 Round**：现场没有人回答升级请求，因此该调用被拒绝，Round 依然被消耗。`maxGoalRounds` 是这项开销的唯一边界。[`dsh-approval-auto`](../../interaction/approval-auto/README.md) 中的自动裁决器可以代为回答，且默认关闭。
