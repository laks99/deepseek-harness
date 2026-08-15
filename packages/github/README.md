# github/ — GitHub integration family

English | [中文](README.zh.md)

Model-facing GitHub work. It is a single **product** package today: the pull-request tools shell out to the user's own [`gh` CLI](https://cli.github.com) through the [subprocess seam](../subprocess/README.md), so there is no provider contract to replace and no GitHub credential in the harness.

| Package | Role | ctx key |
|---|---|---|
| [`tool-github/`](tool-github/README.md) | Reads, opens, and comments on pull requests through `gh`. | (registers on `ctx.tools`) |

The child README owns the tool schemas, the `gh` execution contract, the approval gate on the two outward-facing tools, and the deployment rows.

A second package appears here only when a role genuinely splits — a non-`gh` GitHub backend would make the current package a Service Definition plus a provider. Until then the family stays one leaf, matching the [capability-seam rule](../../docs/glossary.md#capability-seam) that a seam is introduced by a real second implementation.
