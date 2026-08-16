# Agent Note: 可选启用的自动续行目标

Status: implemented

[English](2026-08-15-goal-auto-resume.md) | 中文

## 问题

目标能以持久状态跨越重启，却无法以工作跨越重启。[goal 领域](2026-07-19-persisted-same-session-goal-domain.md)在每次 `agent/session-start` 时都会停用进程本地续行，因此长周期目标会在进程结束的瞬间停止，并一直停止到人类输入 resume 为止。这条规则的存在是为了避免有人只是打开会话就让系统悄悄消耗资源，它作为默认值是正确的。它同样也是目标无法熬过一次通宵重启、一次崩溃或一次计划内重新部署的原因——而这些恰恰是目标要覆盖的时间跨度。

缺口在授权，而不在机制：驱动器已经能正确地继续一个已启用续行的目标。问题是没有任何持久记录表明人类希望续行本身跨越重启，于是恢复会话时无从区分“人类要求了一项长期作业”和“人类打开了一个旧会话”。反过来，直接持久化续行启用状态又会在另一个方向抹掉这一区分，因为重启将重新获得人类从未再次授予的权限。

## 决策

`GoalSnapshot` 新增必填的持久字段 `autoResume: boolean`，`dsh-goal-round-driver` 新增部署开关 `allowAutoResume`。该标志记录人类的长期授权；驱动器在每个 resume 边界判断一次该授权是否适用。

### 持久标志

`autoResume` 属于每一份 `goal/change` 快照，因此它像目标文本和 Round 上限一样参与回放、fork 与投影。`CreateGoalRequest.autoResume` 与 `EditGoalRequest.autoResume` 是可选输入；`create()` 在解析 `maxGoalRounds` 的同一个显式步骤中把省略值解析为 `false`。只有 `edit` 允许替换它——`requireSameDefinition` 会在 pause、resume、complete 与 block 中固定该字段，因此任何 phase 转换都无法悄悄授予或撤销长期授权。面向模型与面向人类的变更路径本来就要求运行时根轮次中的 `{kind:'user'}` 宿主背书，因此该选择直接继承既有授权规则，而不引入新的规则。

wire 是另一条边界，因此使用另一套类型。`RemoteCreateGoalRequest` 与 `RemoteEditGoalRequest` 是 Remote face 的负载类型，不含 `autoResume`，`remoteExportCreate` / `remoteExportEdit` 委托给全类型的内部方法——正是 `remoteExportCreate` 已经确立的模式。在生成的编解码器上排除该字段就是执行手段：RPC 调用方没有可用于授予长期授权的宿主背书人类轮次，而无法表达该字段的编解码器也无法被某个忘记检查的后续动词绕过。进程内调用方在 TypeScript 下仍使用完整请求类型。

新增必填字段改变了载荷格式，因此 `GOAL_CHANGE_VERSION` 提升到 `2`，回放以具名错误拒绝版本 `1`，而不是折叠一份不完整的快照。`goal` 投影的 `stateVersion` 提升到 `5`，以丢弃按旧值构建的持久缓存。

`GoalService` 自身绝不读取该标志。它只负责保存与保护，并且仍然在每次 session-start 时停用续行；授权问题属于愿意消耗 Round 的一方。

### 驱动器决策

source 为 resume 且 intent 为 `interactive` 的 `agent/session-start` 会设置一次待兑现的 `autoResumePending` 位，并请求一次驱动轮次。判断放在该轮次而不是监听器中，因为 goal 领域在同一边界停用续行，而两个独立加载的插件之间的监听器顺序不值得当作约定依赖；在 idle 时所有 session-start 监听器都已完成。该位会在第一次静止轮次中无论看到什么都被兑现，因此 resume 边界无法重新启用某个之后由人类操作创建的目标。

`intent` 是 `ResumeAgentOptions` 与 `agent/session-start` 负载上的新字段，因为“会话被恢复了”原来并不等于“人类打算在这里工作”。宿主共享的 `agentFor` 会为 `session.rename`、`session.models`、`session.selectModel` 与 agent preset 切换执行冷恢复；没有 intent 时，重命名一个已归档会话会悄然开始消耗模型 Round——正是停用续行规则所要防范的风险。这四个调用点传入 `maintenance`；其他所有调用方都保留 `interactive` 默认值，包括旧版 `/api` 提示词路径的 `ensureSession`、普通的 Remote 会话查找，以及由 `resumeSessionId` 重新挂载的已配置 agent。它有意保持进程本地且不携带会话事件：它所授权的 Round 本身就是持久的，因此回放能重建发生了什么，而无需同时记录进程为何启动。并发调用方会加入进行中的恢复而不是发起第二次，因此 maintenance 调用方只能收窄生命周期策略的行为，绝不会放宽。

重新启用续行需要同时满足：`allowAutoResume` 打开、持久 phase 为 `active`、`autoResume` 已设置、仍有剩余 Round 容量、会话头部不含 `parentSession`。随后驱动器调用 `ctx.goals.resume()`——与人类 resume 相同的动词——因此这次重新激活是一次普通的持久变更，日志能准确显示自动续行何时恢复。Round 计数不需要特例：`roundsStarted` 本就从已准入的 goal 来源 `user/message` 事件折叠而来，因此恢复后的生命周期继续朝同一上限计数。由于该变更在形式上与人类操作完全相同，驱动器还会追加一条仅记录日志的 `goal/auto-resumed` 审计事件——`{ goalId, revision, round, roundsRemaining }`，标记为 `ignorable`——每次成功重新启用恰好一条，而在人类 resume、maintenance resume、fork 谱系，以及任何被拒绝或失败的重新启用上一条也不写。该事件是日志中唯一说明“无人请求”的记录。

被排除的情形排除的是授权，而不是能力。`paused`、`blocked` 与 `complete` 记录了人类尚未复审的决定。fork 会继承目标及其已准入 Round，因此两条谱系在同一 Round 预算下继续会重复工作——头部检查同时覆盖刚 fork 出的会话和之后对 fork 会话的任何一次恢复。source 为 `startup` 的边界不开启机会；`clear` 与 `compact` 是 `SessionStartSource` 中今天在整个代码树里都没有生产方的成员，因此同样不开启。

### 模型与人类接口

`create_goal` 新增布尔参数 `auto_resume`；`update_goal` 新增枚举 `'' | 'on' | 'off'` 形式的 `auto_resume`，且只在 `edit` 时有效。两种写法的差异是有意的。`create_goal` 没有“保持不变”状态，因此布尔值读起来自然，其严格 schema 的 `false` 填充值恰好表示“关闭”。`update_goal edit` 属于部分替换，其中 `false` 填充值与有意撤销无法区分，会悄然丢弃人类的长期授权——这与现有参数把 `''` 和 `0` 视为省略是同一个原因。`get_goal` 会报告 `autoResume`，共享策略段落说明只有用户直接请求才能设置它，且 fork 出的会话绝不自动继续。

`/goal auto-resume on|off` 是人类路径，每次渲染的状态都会带一行 `Auto-resume:`。任何以 `auto-resume` 开头的输入都是设置，因此写错的设置会报错，而不会变成新目标。

## 测试

goal 领域固定了默认值解析、经由 create 与 edit 的往返、跨所有 phase 转换的保留、由回放强制的“仅 edit 可替换”、解码器对缺失或非布尔值的拒绝，以及对版本 `1` 的拒绝。驱动器的测试矩阵通过基于 `dsh-session-persistence-jsonl` 的真实双生命周期序列运行：一个上下文创建并驱动目标、持久化后销毁；一个全新上下文恢复该会话，并且必须在设置标志时重新启用续行、未设置时保持停用、在 fork 谱系上保持停用、在 `allowAutoResume: false` 下保持停用、消耗剩余上限而不是重置上限，并且绝不从 `paused`、`blocked` 或 `complete` 重新启用。工具测试固定了往返、填充值语义、`edit` 之外的拒绝，以及在缺少人类背书时对创建选择和 `edit` 选择的拒绝。两条 wire 都针对该字段做了固定：构建产物的 Remote 链路通过真实 HTTP 在 `goals/create` 与 `goals/edit` 上夹带 `autoResume: true`，并断言持久目标仍为 `false`；旧版 `/api` schema 测试断言解析后的负载不含该属性。apiproxy 冷恢复测试断言 `sessions.rename` 以 `maintenance` 恢复、而普通 Remote 查找以 `interactive` 恢复，驱动器在 maintenance 恢复时保持停用续行。审计事件从两侧固定：自动重新启用后恰好一条 `goal/auto-resumed`，而同一日志中在先的人类 `resume` 之后一条也没有；未设置标志、fork、maintenance、总开关、变更失败以及 paused/blocked/complete 各行则完全没有。

组装证据是 `packages/goal/goal-round-driver/tests/goal-auto-resume.e2e.ts` 中三个无密钥场景，每个都在由 `@deepseek-ai/dsh-goal-session-seed` 播种的持久会话上启动真实应用 bin 与 Loader（该 seeder 与 headless 快照通道共用一个家，因为包不得导入示例模块）：设置了标志的目标在没有人类 resume 的情况下继续并耗尽上限且恰好写出一条审计事件、未设置标志的目标保持停用且没有审计事件、部署总开关强制停用。ACP goal 快照与所有固定的工具 schema 期望值都已按新载荷字段与工具参数刷新。

## 备选方案

- **直接持久化续行启用状态**：因原领域拒绝它的同一理由而拒绝——续行启用状态回答的是“此进程现在能否继续”，重启不得悄悄重新获得它。`autoResume` 回答的是另一个问题：人类是否预先授权再次询问；驱动器仍必须显式授予续行启用状态。
- **让驱动器在恢复时自行启用任何 active 目标**：拒绝，因为这会把人类彻底移出决策，并让每一次重开会话都变成一次资源承诺。
- **fork 谱系也重新启用续行**：拒绝，因为 fork 与父会话共享目标、revision 与 Round 预算；两条谱系继续同一目标会重复工作，并在无人负责的情况下重复消耗同一份上限。
- **在 `compact` 与 `clear` 边界也重新启用续行**：暂缓，而非拒绝。这两个 source 今天都没有生产方，因此如果将来出现一个，它是否应当保留自动续行是 compaction seam 的问题，有其自身的失效模式；在此扩大触发条件等于对一个尚无人提出的问题未经测试就给出答案。
- **`update_goal` 使用布尔 `auto_resume`**：拒绝，因为严格 schema 的填充值使 `false` 不可读，编辑目标文本的模型会悄然撤销长期授权。
- **Remote face 复用 `CreateGoalRequest`，在动词内部检查背书**：拒绝，因为该检查会落在后续动词可能忘记的位置，而无法表达该字段的 Remote face 类型让编解码器本身成为栅栏。
- **把 resume intent 记录为会话事件**：拒绝；审计应落在决策上，而不是输入上。intent 是进程本地输入，本身不授权任何内容，并由读到它的驱动器消费掉；而它产生的重新启用会写出一次 `resume` 变更，人类同样可能写出——因此由后者携带 `goal/auto-resumed`。这正是 `dsh-approval-auto` 的划分方式：记录裁决结果，而不是产生它的提示词。两侧成立的理由是同一个：回放需要的是改变了会话的结果，而不是进程为何启动。
- **保持 `GOAL_CHANGE_VERSION` 为 `1`，把缺失的字段读作 `false`**：拒绝，因为在回放边界上静默取默认值会掩盖被截断或来源不明的记录，而预发布姿态倾向于拒绝旧的磁盘格式，而不是保留兼容路径。

## 结果

- 人类可以一次性承诺一个长周期目标，目标本身跨越重启而无需每次重新授权。
- 授权链路在日志中保持清晰：一次自动续行就是一次 `resume` 变更，形态与人类操作完全相同，并可按位置归因到产生它的 session-start 边界。
- 绝不允许无人值守继续的部署设置 `allowAutoResume: false`，行为与今天完全一致。
- 本次改动之前写入的会话不再可回放；预发布姿态接受这一点，且失败表现为具名的版本错误，而不是部分解码的目标。
- fork 按设计保持惰性，因此拆分一个自动续行目标是一次代价可见的有意行为：fork 需要人类 resume。

## 已知限制与暂缓事项

- 任何 wire 都无法设置 `autoResume`——生成的 Typert 编解码器与旧版 `/api` schema 都不携带该字段，因此 Web 客户端无法授予长期授权。投影携带它供展示，goal 组件未改动。新增远程路径需要一套目前并不存在的 wire 级人类背书方案。
- 两个进程恢复同一份持久会话时都会重新启用续行并各自排入 Round，在同一 Round 预算下重复工作。这与 fork 规则按谱系拒绝的是同一类风险；resume 路径没有等价栅栏，因为目前没有组件拥有跨进程会话归属权。
- `clear` 与 `compact` session-start source 今天没有生产方，因此无人触发它们。如果压缩边界将来会重新发布会话，它是否应保留自动续行属于 compaction seam 的问题。
- 除 `maxGoalRounds` 外没有其他机制约束自动续行；token、货币与挂钟时间预算仍是各自独立的问题。
