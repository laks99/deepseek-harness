# @deepseek-ai/dsh-permission-rules

[English](README.md) | 中文

通过 `ctx.permissionRules`（[`PermissionRuleService`](src/index.ts)）提供覆盖工具调用的常驻权限策略。部署方在 `cordis.yml` 中声明 allow／deny／ask 规则；用户通过 `/allow` 记录持久授权。每次调用都在 `tools/pre-execute` waterfall（瀑布式事件）上被判定，而[预设](../permission-presets/README.md)层的沙箱模式与审批策略也正是在这里与调用相遇——本包补上那两个调节项无法表达的按调用规则表。

在未配置任何规则且未存储任何授权时，此插件不注册提示词分节、不产生任何判定，也不改变任何工具调用的结果。它唯一可见的痕迹是命令列表中的 `/allow`；在该状态下它记录的授权始终无效，而命令本身会明说这一点。这就是 [`dsh-base`](../../bundle/base/cordis.patch.yml) 中已交付的默认状态。

## 规则

`Config.rules` 是一张有序表。每一行精确命名一个工具，并可进一步收窄：

```yaml
- id: permission-rules
  name: '@deepseek-ai/dsh-permission-rules'
  config:
    rules:
      - tool: bash
        commandPrefix: rm -rf
        action: deny
        reason: destructive recursive deletes are refused in this deployment
      - tool: bash
        commandPrefix: git push
        action: ask
      - tool: write
        pathGlob: '**/*.env'
        action: deny
```

`commandPrefix` 是调用的 `command` 参数的字面前缀，比较前会在两侧去除首尾空白并将连续空白折叠为单个空格，因此 `git push` 会选中 `git   push --force`。`pathGlob` 与调用的 `path` 参数匹配，只有当调用完全不带 `path` key 时才改用 `file_path`：`*` 跨越一个路径段，`**` 跨越任意数量的路径段，globstar 段也匹配零个路径段，其余字符均为字面量，且模式在两端锚定。选择匹配主体的是 key 是否存在，而不是取值类型，因此存在但非字符串的 `path` 只会匹配失败，不会回退到 `file_path`。若某一行命名的参数在该调用中并非字符串，则该行不匹配。未命名工具的行会导致加载失败。

## 优先级

每一条选中该调用的行都会参与判定；最严格者胜出——`deny` 胜过 `ask`，`ask` 胜过 `allow`。声明顺序只在同一 action 内部决定平局，因此它选择用户和模型看到的是哪一条 reason，而绝不决定生效的是哪个 action。`deny` 产生 `{kind: 'deny', reason}`；`ask` 产生 `{kind: 'ask', reason}`，工具注册表会将其路由给 `ctx.approval`，未获批准即拒绝。`allow` 与未匹配都会调用 `next()`，因此这些规则放行的一切仍可被后续的 `tools/pre-execute` 监听器或 `ToolGuard` 拒绝。而 `deny` 与 `ask` 则会短路整条 waterfall——[`dsh-hooks-claude-code`](../../hooks/hooks-claude-code/README.md) 的做法与此相同——后续监听器根本看不到该次调用。对 `deny` 而言，调用无论如何都会被拒绝；对 `ask` 而言则有影响，因为审批 seam 可能放行一次后续监听器本会拒绝的调用。必须判定每次调用的监听器，请注册在本插件之前。

## 授权

`/allow <tool> [command-prefix]` 记录一条持久授权：第一个词是工具名，行内其余部分是字面命令前缀。未知工具名与空行都以错误结果被拒绝，且该命令所做的一切都不会进入模型 transcript（对话记录）。

授权只携带匹配字段——它永远无法表达 `deny` 或 `ask`，因此存储授权不可能收紧策略——并且只在唯一一处被查阅：把此插件自身的 `ask` 放宽为 `allow`。已配置的 `deny` 对授权而言不可达，授权也绝不影响其他监听器的判定。由此可知：除非某条已配置规则以 `action: ask` 命名同一个工具，否则授权毫无作用；`/allow` 会检查该条件，并在不成立时明说。

授权存放在 `permission-rules` [settings](../../settings/settings/README.md) namespace 的 `grants` key 下，因此它们能在重启后存续，可在用户的 settings 文档中阅读和手工编辑，并由该文档服务的每个会话共享。没有任何字段声明为 `role('secret')`，因为授权不携带凭据。若未组合 settings 提供方，服务不持有任何授权，且 `addGrant` 会抛出异常，而不是把仅存活于进程生命周期的授权伪装成持久授权。

## 模型体验

### 条件工具结果

#### 模型看到的内容

此插件不注册提示词分节，也不注册工具 schema。`deny` 判定会把调用结果替换为 `Error: <reason>`，其中 `<reason>` 是匹配规则自身的 `reason`；若该规则未声明 reason，则为 `tool "<name>" is denied by the deployment permission rules`。被用户拒绝的 `ask` 会变成工具注册表自身的 `Error: the user rejected tool "<name>"`。其余调用不受影响。模型从这些拒绝中发现部署方的策略，正如它发现沙箱策略的方式一样——请求前缀中没有任何策略声明。

#### Token 影响

每次被放行的调用都不增加 token。一次拒绝会增加一条会被保留的简短错误结果。

#### KV Cache 影响

仅追加；拒绝结果位于可复用请求前缀之后，不会使任何现有 KV Cache 条目失效。更改规则或授权也绝不会重写该前缀，因为本包不向前缀贡献任何内容。

## 已知限制与暂缓事项

- **不解析 shell 语法**：`commandPrefix` 是覆盖整个 `command` 字符串的字面前缀。`sh -c 'rm -rf /'`、`cd x && rm -rf /` 以及被拒绝命令的别名或引号写法都不会被识别，因此规则表是防意外的护栏，而不是对抗性命令行的管控手段。
- **`commandPrefix` 不按词元切分**：折叠空白之后是逐字符比较，因此 `git` 也会选中 `gitleaks detect`。若某条规则指的是该命令本身而非所有以这些字母开头的命令，请把结尾空格一并写上（`git `）。
- **空的 `commandPrefix` 会选中每一条字符串命令**：`''` 是任意字符串的前缀，因此这样一行等价于只命名工具，区别仅在于它仍要求调用携带字符串型 `command` 参数。
- **`pathGlob` 的分隔符就是字面的 `/`**：报告 `C:\repo\.env` 的 Windows 工具不会匹配 `**/*.env`；比较之前没有任何分隔符归一化。
- **超过 4096 个字符的路径永远不会匹配 `pathGlob`**：模式根本不会运行。`**` 会编译为 `.*`，其匹配开销随路径长度超线性增长，而路径来自模型选择的参数，因此该上界可防止一个恶意参数拖慢每一次工具调用。它略高于 POSIX `PATH_MAX`，因此文件系统工具真正能操作的路径都不会触及；若某一行必须拒绝这类调用，就只命名工具、不写 `pathGlob`。
- **参数名固定**：只读取 `command`、`path` 和 `file_path`。若某工具为其命令或路径参数取了别的名字，则只能按工具名匹配。
- **没有匹配的 `ask` 规则时授权无效**：授权只放宽此插件自身的 `ask`，因此在已交付的空表上，`/allow` 存下的行在部署方为该工具添加 `ask` 规则之前不起任何作用。该命令的确认信息会说明这一点，而不是让用户自行发现。
- **没有编辑界面**：授权只能由 `/allow` 添加，只能通过编辑 settings 文档移除；没有撤销命令、列表命令或配置 UI。
- **没有按会话或按 agent（智能体）的作用域**：规则表是进程级的，授权是用户级的，因此两者都无法在两个会话之间不同，也无法限定在单个回合内。一次性权限仍由 `ctx.approval` 负责。
- **规则表在插件生命周期内固定**：更改行必须重新加载插件；部署运行期间只有授权会变化。
