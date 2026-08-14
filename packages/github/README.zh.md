# github/：GitHub 集成家族

[English](README.md) | 中文

面向模型的 GitHub 工作。目前它是单一**产品**包：pull request 工具调用用户自己的 [`gh` CLI](https://cli.github.com)，经由[子进程接缝](../subprocess/README.md)执行，因此不存在可替换的提供方约定，harness 中也不保存任何 GitHub 凭据。

| 包 | 职责 | ctx 键 |
|---|---|---|
| [`tool-github/`](tool-github/README.md) | 通过 `gh` 读取、创建 pull request 并发表评论。 | （注册到 `ctx.tools`） |

子级 README 负责工具 schema、`gh` 执行约定、两个对外工具的审批门禁，以及部署行。

只有当职责真正拆分时，这里才会出现第二个包——一个非 `gh` 的 GitHub 后端会把当前包变成服务定义加提供方。在此之前该家族保持单个叶子，符合[能力接缝规则](../../docs/glossary.md#capability-seam)：接缝由真实的第二个实现引入。
