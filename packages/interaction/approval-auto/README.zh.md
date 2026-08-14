# @deepseek-ai/dsh-approval-auto

[English](README.md) | 中文

Auto 模式：对权限升级（escalation）进行可选启用的 LLM 复核。本插件加入 `tools/pre-execute` waterfall（瀑布式事件），先通过 `next()` 委派下去，仅当其下游的流水线判定为 `ask`——也就是本会打断人类的那一刻——才动作。随后由一次辅助模型调用作出决定：`allow` 放行该调用，`deny` 以复核者自己的那句话拒绝它，其余一切都原样返回最初的 `ask`。复核者只解决流水线已经提出的升级；它绝不会创造流水线本来就无意授予的权限。决策记录：[auto 模式审批复核者 Agent Note](../../../.agents/notes/proposed/feature/2026-08-14-auto-mode-approval-judge.md)。

在 `dsh-base` 中以 `enabled: false` 交付。禁用时 `apply` 根本不注册任何监听器，因此携带该行的组合不付出任何代价。

## 配置

```yaml
- id: approval-auto
  name: '@deepseek-ai/dsh-approval-auto'
  config:
    enabled: true          # default false; auto mode is opt-in
    provider: deepseek     # optional review route; must be paired with `model`
    model: deepseek-chat   # default: the session's own last-logged route
    maxOutputTokens: 512   # default; caps one review reply
    timeoutMs: 20000       # default; end-to-end deadline for one review
```

即使处于禁用状态，配置也会在加载时被校验，因此只给出一半的路由或超出范围的上限会立即失败，而不是等到有人首次翻转 `enabled` 时才暴露。本包不提供 settings 分节：auto 模式是在 `cordis.yml` 中作出的部署决策，而不是按用户切换的开关。

## 组合顺序

`tools/pre-execute` 监听器按注册顺序运行，而本插件复核的正是它自己的 `next()` 返回的结果。因此它必须注册在任何"其 `ask` 应被复核"的插件之前——`dsh-base` 补丁正是为此把它的行直接放在 `permission-rules` 上方。若注册在其后，它的 `next()` 只能触及注册表默认的 `allow`，而每一次规则升级都会未经复核直接交给人类。

该顺序同样决定了下游的行为：规则的 `ask` 会让 waterfall 短路，因此该次调用会跳过其后的任何 `tools/pre-execute` 关卡；只要本复核者或人类放行，调用仍会执行。必须判定每一次调用的关卡，应注册在 `permission-rules` 之前。

## 失效即安全（fail-safe）规则

复核者只会收紧或保持待定判定。以下每一种情况都原样返回调用方最初的 `ask`，不作改写也不作标注，从而让已组合的审批 seam 作出与没有本插件时完全相同的决定：`defer` 裁决；回复不是恰好一个 JSON 对象、或未命名已知裁决与非空 reason；复核超时或被取消；回复被截断或以非 `stop` 结束；调用没有可供审计的 agent（智能体）；组合中没有 LLM 服务；会话没有可派发的路由。

## 审计

复核者真正执行过的每一次复核都会追加一条 `approval/auto-review` 事件，携带工具名、裁决、理由以及所用路由。失败、被取消或无法解析的复核记为 `defer`，并把原因写入 `reason`，因此日志能区分"复核者选择上交人类"与"复核者无法决定"，尽管两者行为完全一致。该事件仅记录于日志且为 `ignorable`（可忽略），并且它就是全部持久痕迹：复核者不注入任何提示词文本，也不注入自己的任何消息。

## 模型体验

### 被复核的升级结果

#### 模型看到的内容

不新增工具、不新增 schema、也不新增提示词文本——复核是一次模型完全不参与的后台调用。改变的是被升级调用的结果：被放行的调用返回其平常的工具结果，被拒绝的调用则经由注册表既有的拒绝路径返回 `Error: <复核者的理由>`，取代人类拒绝时本会携带的升级理由。只有 `tools/pre-execute` 升级会改变：bash 与 fs 重试协议产生的沙箱升级审批直接走 `ctx.approval`，从不被复核，仍会与此前完全一样到达人类。

#### Token 影响

每次被复核的调用产生一次辅助请求，受 `maxOutputTokens` 限制；其提示词携带工具名、升级理由、工作目录、沙箱模式，以及上限为 4096 字节并带显式省略标记的调用参数。这些内容都不进入对话，因此除拒绝本身已经产生的那句拒绝语之外，模型自身的历史不会增长。

#### KV Cache 影响

无。复核是一次独立请求，拥有自己的系统提示词与单条消息；它既不读取也不延长对话的前缀，因此不会使任何现有 KV Cache 条目失效。

## 已知限制与暂缓事项

- **仅限 pre-execute 升级**：bash 与 fs 重试协议产生的沙箱升级审批直接走 `ctx.approval`，从不进入本 waterfall，因此它们仍会到达人类。复核它们需要本插件并不具备的 seam。
- **没有 settings 分节，也没有 UI 开关**：v1 的 auto 模式仅存在于 `cordis.yml`；用户无法在运行中的客户端里开启或关闭它。
- **复核者默认共用会话路由**：未配置 `provider`／`model` 时，复核运行在与对话相同的模型上，而该模型通常比一次复核所需的更大也更贵。
- **参数不作脱敏**：复核提示词逐字引用调用参数，因此工具调用中的密钥会原封不动地到达复核路由，正如它会到达对话路由一样。
- **没有按工具的策略**：每一次升级都由同一份指令复核；部署方无法豁免某个工具，也无法为另一个工具设定更严格的评判标准。
- **裁决不缓存**：同一个调用两次升级就会被复核两次；能够存续的授权属于 `permission-rules`，不属于本包。
