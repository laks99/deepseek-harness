# `@deepseek-ai/dsh-goal-session-seed`

[English](README.md) | 中文

写出 auto-resume（自动恢复）场景启动时所依赖的持久起点。`seedAutoResumeGoalSession(cwd, autoResume)` 在 `<cwd>/.sessions` 下持久化一个会话：其 goal（目标）处于 `active`，已用掉 2 轮中的第 1 轮，并携带给定的 `autoResume` 选择项——因此被恢复的进程恰好还剩一轮额度可自行消耗。

```ts
import { GOAL_AUTO_RESUME_SESSION, seedAutoResumeGoalSession } from '@deepseek-ai/dsh-goal-session-seed'

declare const cwd: string

await seedAutoResumeGoalSession(cwd, true)
// Boot an app whose cordis.yml resumes GOAL_AUTO_RESUME_SESSION.
void GOAL_AUTO_RESUME_SESSION
```

两个场景共享它：headless 快照通道，以及 `dsh-goal-round-driver` 的无密钥 e2e。之所以做成包而非放在其中一侧的 fixture 旁，是因为包不得导入示例模块，而第二份种子副本会让两个场景悄然分叉。

第 1 轮提示词由 `dsh-goal-round-driver` 的 `renderGoalRoundPrompt` 渲染，因此无论该包安装在何处，种子日志都满足其续轮提示词不变量；`goal/change` 载荷携带 goal 领域当前的 `GOAL_CHANGE_VERSION`。两者都是关键：手写提示词或过期版本会让每个消费场景在重放时失败，而不是在种子处失败。

## 模型体验

间接影响：通过 [`dsh-goal-round-driver`](../../goal/goal-round-driver/README.md) 的 `renderGoalRoundPrompt`，其保留的 `<goal_round>` 消息是种子写入的唯一模型可见内容。

#### KV Cache 影响

种子的这一轮就是被恢复会话的可复用前缀；该包既不组装也不发送提供方请求。

## 已知限制与暂缓事项

- **driver 方向的依赖边必须留在 `tests/` 内**：该包从 `dsh-goal-round-driver` 导入 `renderGoalRoundPrompt`，而后者又反向 devDepend 该包。只有当 driver 的使用点留在其 tests 内时，这个 dev/peer 环对 tsconfig 项目引用才不可见；若从 driver 的 `src/` 导入该 seed，环就会成真并迫使重构。
- **只有一种场景形态**：种子硬编码了两轮上限、一轮已用和 `active` 阶段，因为两个消费方都恰好针对该状态断言。任何其他持久起点应归属它自己的 seeder，而不是在此处加选项。
