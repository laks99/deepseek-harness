# @deepseek-ai/dsh-tool-github

[English](README.md) | 中文

面向模型的 GitHub pull request 工具——`gh_pr_view`、`gh_pr_diff`、`gh_pr_create` 和 `gh_pr_comment`——由用户自己的 [`gh` CLI](https://cli.github.com) 支撑。该包只负责面向模型的事项：工具名、JSON schema、把参数转成 `gh` 参数向量的显式 `resolve(request): Spec` 步骤、在进程边界校验 `gh` 输出、提示词指引、结果格式化，以及两个对外发布工具上的审批门禁。进程执行属于 [`ctx.subprocess`](../../subprocess/subprocess/README.md)；本包从不直接 spawn。

harness 不持有任何 GitHub 凭据。`gh` 读取 `gh auth login` 为它保存的凭据，而子进程接缝的清洗会把 harness 自己的密钥挡在子进程之外。

## 工具

| 工具 | 参数 | 行为 |
|---|---|---|
| `gh_pr_view` | `pr?`（数字或字符串）、`repo?` | 以 `gh pr view --json number,title,state,url,author,baseRefName,headRefName,body` 读取一个 pull request。省略 `pr` 时读取当前分支的 pull request。正文按固定的 8192 字节截断。 |
| `gh_pr_diff` | `pr?`、`repo?` | 读取统一 diff（`gh pr diff --color never`）。保留至多 `maxDiffBytes` 的**开头**，被截断时追加一条指明该上限的提示。 |
| `gh_pr_create` | `title`、`body`、`base?`、`draft?` | 从当前分支创建 pull request。**会发布到 GitHub。** 不会从分支自动填充任何内容：`title` 与 `body` 由模型自己撰写。 |
| `gh_pr_comment` | `pr`、`body` | 在 pull request 上发表评论。**会发布到 GitHub。** |

`gh_pr_view` 与 `gh_pr_diff` 选择加入并发调度，因为它们只读。对外的一对保持互斥。

只有读取类工具接受 `repo`。对外的一对作用于会话正在工作的仓库，因此目标写错也不会波及无关仓库；需要跨仓库发布的部署应显式添加，而不是从读取参数继承而来。

`repo` 需要配合 `pr`：在会话未工作的仓库中，`gh` 没有"当前分支"可以回退，因此设置了 `repo` 但未提供 `pr` 目标的调用会在到达 `gh` 之前被拒绝（对相同组合，真实的 `gh` 会以退出码 1 报错 "argument required when using the --repo flag"）。

## 执行约定

每次调用恰好运行一个 `gh` 进程：

- **每次调用都在 PATH 上解析 `gh`**，通过 `ctx.subprocess.resolveExecutable('gh')`——从不在加载时探测、也从不缓存，因此在没有 `gh` 的主机上组合仍可启动，两次调用之间的 PATH 变化也会被感知。查找失败会变成 `GH_NOT_INSTALLED`，并指出 `brew install gh` 与 <https://cli.github.com>。
- **认证状态从命令自身已经返回的退出码读取。** `gh help exit-codes` 记载 0 成功、1 失败、2 取消、4 需要认证，因此退出码 4 变成 `GH_NOT_AUTHENTICATED` 并指出 `gh auth login`。任何调用都不会额外跑一次 `gh auth status` 预检：那会让每次工具调用的进程数翻倍，而且分类将依赖 `gh` 可以随时改写的散文而非其记载的退出码。
- **工作目录是调用方 agent 的会话 cwd**（调用没有 agent 时为 `process.cwd()`），因此 `gh` 解析到 agent 正在工作的仓库。
- **stdout 采用管道并按开头设界**，而不是收集。子进程接缝的有界收集保留流的*尾部*，而被截断的 diff 或 JSON 文档只有开头才有用；[`TextRetainer`](../../util/output-retention/README.md) 在 UTF-8 边界上保留开头并报告精确的省略字节数。
- **转发 `exec.signal`**，因此协作式工具调用预算（`timeoutMs`，由 [`dsh-tool-call-timeout-policy`](../../guard/timeout-policy/README.md) 执行）与调用方取消都会终止进程树。
- **模型参数不可能变成 `gh` 选项。** pull request 目标发射在 `--` 选项终止符之后，因此即便它形如标志，`gh` 也会当作位置参数读取；同时任何到达命令行的值只要以 `-` 开头就会被拒绝。若缺少这两者，只读工具上的 `--web` 会打开浏览器，而 `gh_pr_comment` 上的 `--edit-last` 会改写用户此前的评论。`gh pr create` 完全不发射位置参数，因此终止符在那里保护不了任何东西，它仅依赖该校验。正文完全不接触命令行：它经 `--body-file -` 从 stdin 送入 `gh`。
- **子进程环境让 `gh` 退出交互模式**：`NO_COLOR`、`CLICOLOR=0`、`PAGER`/`GH_PAGER=cat`、`GH_PROMPT_DISABLED` 与 `GH_NO_UPDATE_NOTIFIER` 叠加在接缝已清洗的父环境之上，因此分页器不会挂起调用，ANSI 转义也不会污染被解析的 diff。

`gh` 的输出按不可信的传输数据对待。未知 JSON 字段被容忍（`gh` 会跨版本新增字段）；缺失或类型不符的必需字段会以 `GH_UNEXPECTED_OUTPUT` 失败并指明具体字段，包括 `author.login`。

### 错误码

| 错误码 | 含义 |
|---|---|
| `GH_NOT_INSTALLED` | PATH 上没有 `gh`。 |
| `GH_NOT_AUTHENTICATED` | `gh` 以其记载的认证退出码 4 退出。 |
| `GH_FAILED` | `gh` 无法启动、被信号杀死，或以非零码退出；消息引用 stderr 的第一行。 |
| `GH_UNEXPECTED_OUTPUT` | `gh` 成功了，但 stdout 不是记载的 JSON 或 URL。 |
| `GH_ABORTED` | 工具调用超时或调用方取消中断了本次调用。 |

`GH_FAILED` 消息会引用 `gh` stderr 的第一行。当保留的尾部已丢失开头时，摘录可能从句子中间开始，因此会加上 `stderr tail:` 前缀，而不是当作 `gh` 消息的开头呈现。

每个错误码都由 `GithubError`（`HarnessError` 的子类）携带，因此注册表会在 `isError` 结果上公开 `{ name, code }`，权限、重试与 UI 层无需解析消息即可分支。

## 对外动作纪律

`gh_pr_create` 与 `gh_pr_comment` 会发布内容。三重机制让它们保持审慎：

1. 它们的**描述**声明会发布到 GitHub，且只有用户在本次对话中提出要求时才调用。
2. 本包注册一个 **`tools/pre-execute` 监听器**。每次调用都先通过 `next()` 委派；随后监听器仅对这两个名字把下游的 `allow` 转成 `{ kind: 'ask' }`，其他决定与其他工具一概不动。门禁与工具同处一包，因此任何组合都无法只挂载工具而绕过它。
3. **基础 bundle 中整行以 `disabled: true` 发布**，因此该面是按部署选择加入的。

门禁在抛出询问前会先通过 `next()` 委派，因此兄弟策略的拒绝得以保留：询问只会叠加在原本将要放行的决定之上。

**无人能回答的询问就是拒绝，而具体消息会指明请求究竟走到了哪一步。** 真实部署中会出现三种情形：

- **完全没有挂载 `ApprovalService`**——`ctx.tools` 会以监听器自己的询问理由作为拒绝消息：`Error: gh_pr_create publishes a new pull request to GitHub; it runs only with explicit user approval.`（`gh_pr_comment` 以同样方式拒绝，理由是它自己的措辞。）无密钥快照固定的正是这份对话记录；其示例组合完全没有挂载审批插件。
- **已挂载 `ApprovalService` 但未接入应答方——即已发布的 `base` + `headless` 组合。** 此时适用该服务自身的失败关闭默认值：`Error: tool "gh_pr_create" requires approval, but no approval channel is available`。
- **会话审批策略为 `never`（`danger-full-access` 预设）**——服务会在询问任何应答方之前就直接拒绝：`Error: the user rejected tool "gh_pr_create"`。

以上每种情形都是刻意为之的失败关闭；只有挂载了应答方且确实作答的审批通道的产品——例如桌面与 Web 界面——才能完成这些调用。

不存在关闭该门禁的配置。需要发布的非交互式组合应自行组合一个 `ApprovalService` 应答方——本包的审批测试展示了它的形态——因为目前没有任何随包发布的应答方服务于 headless CLI 组合。不想编写应答方的部署就不挂载这些工具。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `maxDiffBytes` | `262144` | 单次 `gh_pr_diff` 结果的上限。保留开头；被截断时追加一条指明该字段的提示。 |
| `timeoutMs` | `60000` | 四个工具上的协作式工具调用超时预算（毫秒）。 |
| `graceMs` | `3000` | 交给子进程接缝的终止升级宽限期；上限为 `MAX_TIMER_DELAY_MS`。 |
| `stderrMaxBytes` | `65536` | `GH_FAILED` 消息中引用的 stderr 尾部保留上限。 |
| `maxBodyBytes` | `65536` | 模型撰写的 pull request 或评论正文的上限。正文经 stdin 到达 `gh`，因此它约束的是一次调用发布的内容，而不是参数向量。 |

工具*读回*正文时的 8192 字节上限、发出标题的 1 KiB 上限，以及元数据响应的 1 MiB 上限都是固定的而非可配置。前两者约束的是 GitHub 自身已有上限的字段（标题还额外约束参数向量）；超出最后一项则意味着 `gh` 返回了工具根本无法读取的内容。

```yaml
- id: tool-github
  name: '@deepseek-ai/dsh-tool-github'
  disabled: false
```

基础 bundle 以 `disabled: true` 携带该行；部署在自己的补丁层中启用它。主机上必须已安装并认证 `gh`——这些工具不会代为安装或认证。

## 模型体验

### 系统提示词

#### 模型看到的内容

插件贡献一个段落，排在核心文件、shell 与委托工具段落之后。作用域工具限制不会移除它。

##### GitHub 工具指引

```markdown
Use the gh_pr_* tools for pull-request work — viewing, diffing, opening, and commenting — and bash git for everything local, such as branches, commits, and the diff of uncommitted work. When you write a pull-request body, read the branch's commits and diff first and summarize them yourself, and follow the repository's pull-request template or Test Plan conventions when it has them. Never open a pull request or post a comment unless the user asked for it in this conversation.
```

#### Token 影响

插件加载期间每次请求一段固定指引，即使作用域限制隐藏了 schema 也仍然存在。

#### KV 缓存影响

只要段落文本与插件生命周期不变即前缀稳定；挂载或卸载插件会从该段落起使复用失效。

### 工具 schema

#### 模型看到的内容

模型看到生成的 [`gh_pr_view`、`gh_pr_diff`、`gh_pr_create` 与 `gh_pr_comment` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-github)。上限、预算与审批门禁是部署设置，而非模型参数。

#### Token 影响

四个工具每次请求固定的 schema 开销；本包将它们一并注册，因此没有逐工具启用可权衡。

#### KV 缓存影响

只要定义与可见性不变即前缀稳定。插件生命周期或作用域限制可能从第一个变化的 schema token 起使复用失效。

### Pull request 结果

#### 模型看到的内容

成功的 `gh_pr_view` 恰好是下面的形态。空正文渲染为 `(No description.)`；超过 8192 字节的正文会被截断并附加 `(Body truncated at 8192 bytes; open the pull-request URL for the rest.)`。

##### Pull request 渲染

```markdown
#<number> <title> [<state>]
<url>
author: <login>
<headRefName> -> <baseRefName>

<body>
```

#### Token 影响

随数据变化并受固定正文上限约束；结果在压缩前会被反复发送。

#### KV 缓存影响

仅追加；新出现的内容位于可复用的请求前缀之后，不会使已有条目失效。

### Diff 结果

#### 模型看到的内容

原始统一 diff；为空时是 `(The pull request has no changes.)`。被截断的 diff 以空行和 `(Diff truncated at the maxDiffBytes cap of <n> bytes; <m> bytes omitted. Read the changed files directly, or raise the maxDiffBytes config to see the rest.)` 结尾。

#### Token 影响

本包的主要开销，受 `maxDiffBytes` 约束；保留的 diff 在压缩前会被反复发送，因此较大的上限是每次请求的成本而非一次性成本。

#### KV 缓存影响

仅追加；新出现的内容位于可复用的请求前缀之后，不会使已有条目失效。

### 发布结果

#### 模型看到的内容

调用获批时，模型看到 `Opened pull request <url>` 或 `Posted comment <url>`；否则会看到三种拒绝消息之一，取决于请求在失败关闭前走到了哪一步：完全没有组合 `ApprovalService` 时是监听器自己的询问理由（例如 `Error: gh_pr_create publishes a new pull request to GitHub; it runs only with explicit user approval.`），组合了 `ApprovalService` 但未接入应答方——即已发布的 `base` + `headless` 组合——时是 `Error: tool "gh_pr_create" requires approval, but no approval channel is available`，会话审批策略为 `never` 时则是 `Error: the user rejected tool "gh_pr_create"`。

#### Token 影响

每次调用一行短文本；拒绝与成功长度相当。

#### KV 缓存影响

仅追加；新出现的内容位于可复用的请求前缀之后，不会使已有条目失效。

### 失败结果

#### 模型看到的内容

`Error:` 后接 `GH_*` 消息——例如 `the gh CLI is not installed or not on PATH. Install it with "brew install gh" or from https://cli.github.com, then run "gh auth login".`。每条都指明补救方式，因此模型会报告可修复的主机问题而不是重试。

#### Token 影响

只有失败的那次调用增加这些保留 token；引用的 stderr 摘录为一行。

#### KV 缓存影响

仅追加；新出现的内容位于可复用的请求前缀之后，不会使已有条目失效。

## 已知限制与暂缓事项

- **仅限 pull request**——没有 issue 工具，没有 review 线程或 review 评论工具，没有合并、关闭或打标签操作，也没有 checks/status 读取。`gh` 覆盖了全部这些；每一项都是带有自身审批问题的独立面向模型的面，因此按真实需求证据添加，而不是因为 CLI 暴露了它们就添加。
- **没有 webhook、GitHub App 或 Action 打包**——本包是 CLI 的消费方。把 harness *作为* GitHub Action 运行需要 stream-json 自动化面，响应 webhook 需要服务端事件入口；两者都不在这里。
- **令牌环境变量不会到达 `gh`**——子进程接缝会从每个子进程中清洗凭据形状的名字（`*TOKEN*`、`*KEY*`、`*SECRET*`、`*PASSWORD*`），因此为 harness 设置的 `GH_TOKEN`/`GITHUB_TOKEN` 在子进程中不存在。`gh` 必须通过 `gh auth login`（钥匙串或它自己的配置）完成认证。必须转发令牌的部署应通过 [`ctx.credentials`](../../credentials/credentials/README.md) 显式进行；本包不新增任何凭据面。
- **`gh` 必须在 PATH 上**——对于 PATH 之外的安装没有 `ghCommand` 覆盖项。接缝的查找是唯一的解析路径，而没有消费方的配置项属于臆测。
- **正文是设上限而非分块**——`maxBodyBytes` 会拒绝超长的 pull request 或评论正文，而不是拆分或截断它，因为悄悄变短的已发布正文比一次模型可以据此行动的拒绝更糟。
- **`pr` 参数由 `gh` 解析，而非由工具解析**——在通过校验并置于选项终止符之后，数字、URL 或分支名按 `gh` 自己的规则匹配，因此有歧义或形如前缀的分支会按 `gh` 的方式解析。工具不添加自己的匹配，也不做消歧。工具保证的是：该值一定被当作目标读取，绝不会被当作选项。
- **被截断的 diff 无法从结果中恢复**——被省略的字节是丢弃而非落盘，因此被截断的 diff 需要通过读取变更文件来跟进。像搜索工具那样把完整 diff 经 `ctx.spillStore` 落盘的做法，推迟到有消费方需要时再做。
- **Pull request 内容是攻击者可控的文本，且没有低权限标注。** 任何人都能创建 pull request 并撰写其标题、正文或 diff，而 `gh_pr_view`/`gh_pr_diff` 会把这些文本原样送入模型上下文，标注等级与对话其余部分相同。这两个读取工具本身不带任何提示注入防御；本包实际发布的缓解手段是结构性的——`gh_pr_create` 与 `gh_pr_comment` 上无条件的询问，切断了被注入指令需要独立完成的"先读取、后发布"闭环。面向不可信外部文本的通用内容标注是一项全仓库范围的决策，而非单个包的决策，已记录为未来工作。
- **审批门禁只绑定这四个工具名。** 同时挂载了 `bash` 的组合可以直接通过 shell 调用运行 `gh` CLI，完全不经过询问——沙箱约束的是 shell 命令对文件系统的影响，而不是哪些命令需要审批。想让门禁成为真正强制边界的部署，也必须通过自己的 pre-execute 策略给 shell 访问设门禁；本包自身的 `tools/pre-execute` 监听器就是可参照的写法。
- **没有任何随包发布的应答方服务于 headless CLI 组合；ACP 自动化界面会把审批转发给其客户端。** 在已发布的 `base` + `headless` bundle 中，对外工具始终拒绝，且那里不存在绕过开关。需要在 headless CLI 组合中使用它们的部署应自行组合 `ApprovalService` 应答方（本包的审批测试展示了它的形态），或者干脆不挂载它们；审批接缝没有可回退的自动批准策略，而 `never` 是拒绝而非放行。
