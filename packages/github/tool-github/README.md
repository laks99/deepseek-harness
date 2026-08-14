# @deepseek-ai/dsh-tool-github

English | [中文](README.zh.md)

The model-facing GitHub pull-request tools — `gh_pr_view`, `gh_pr_diff`, `gh_pr_create`, and `gh_pr_comment` — backed by the user's own [`gh` CLI](https://cli.github.com). The package owns model-facing concerns and nothing else: tool names, JSON schemas, the explicit `resolve(request): Spec` step that turns arguments into a `gh` argument vector, validation of `gh` output at the process boundary, prompt guidance, result formatting, and the approval gate on the two tools that publish. Process execution belongs to [`ctx.subprocess`](../../subprocess/subprocess/README.md); this package never spawns directly.

The harness holds no GitHub credential. `gh` reads the credentials `gh auth login` stored for it, and the subprocess seam's scrub keeps the harness's own secrets out of the child.

## Tools

| Tool | Args | Behavior |
|---|---|---|
| `gh_pr_view` | `pr?` (number or string), `repo?` | Reads one pull request as `gh pr view --json number,title,state,url,author,baseRefName,headRefName,body`. Omitting `pr` reads the current branch's pull request. The body is cut at a fixed 8192 bytes. |
| `gh_pr_diff` | `pr?`, `repo?` | Reads the unified diff (`gh pr diff --color never`). The **head** is kept up to `maxDiffBytes` and a notice naming the cap is appended when it is cut. |
| `gh_pr_create` | `title`, `body`, `base?`, `draft?` | Opens a pull request from the current branch. **Publishes to GitHub.** Nothing is filled in from the branch: the model writes `title` and `body` itself. |
| `gh_pr_comment` | `pr`, `body` | Posts a comment on a pull request. **Publishes to GitHub.** |

`gh_pr_view` and `gh_pr_diff` opt into concurrent scheduling because they only read. The outward pair stays exclusive.

Only the read tools take `repo`. The outward pair acts on the repository the session is working in, so a mis-targeted publish cannot reach an unrelated repository; a deployment that needs cross-repository posting adds it deliberately rather than inheriting it from a read argument.

## Execution contract

Every call runs exactly one `gh` process:

- **`gh` is resolved on PATH per call** through `ctx.subprocess.resolveExecutable('gh')` — never probed at load and never cached, so a composition boots on a host without `gh` and a PATH change between calls is picked up. A lookup miss becomes `GH_NOT_INSTALLED` naming `brew install gh` and <https://cli.github.com>.
- **Authentication is read from the exit code the command already returned.** `gh help exit-codes` documents 0 success, 1 failure, 2 cancelled, and 4 authentication required, so exit 4 becomes `GH_NOT_AUTHENTICATED` naming `gh auth login`. No call runs a separate `gh auth status` pre-flight: that would double the process count per tool call, and the classification would then rest on prose `gh` is free to reword rather than on its documented codes.
- **The working directory is the calling agent's session cwd** (`process.cwd()` when a call has no agent), so `gh` resolves the repository the agent is working in.
- **stdout is piped and head-bounded**, not collected. The subprocess seam's bounded collection retains a stream's *tail*, while a cut diff or JSON document is only useful from its head; [`TextRetainer`](../../util/output-retention/README.md) keeps the head on a UTF-8 boundary and reports the exact omitted byte count.
- **`exec.signal` is forwarded**, so the cooperative tool-call budget (`timeoutMs`, enforced by [`dsh-tool-call-timeout-policy`](../../guard/timeout-policy/README.md)) and caller cancellation terminate the process tree.
- **The child environment neutralizes interactive `gh`**: `NO_COLOR`, `CLICOLOR=0`, `PAGER`/`GH_PAGER=cat`, `GH_PROMPT_DISABLED`, and `GH_NO_UPDATE_NOTIFIER` are layered onto the seam's scrubbed parent environment, so a pager cannot hang the call and ANSI escapes cannot corrupt a parsed diff.

`gh` output is treated as untrusted wire data. Unknown JSON fields are tolerated (`gh` adds fields across releases); a missing or wrongly-typed required field fails with `GH_UNEXPECTED_OUTPUT` naming the exact field, including `author.login`.

### Error codes

| Code | Meaning |
|---|---|
| `GH_NOT_INSTALLED` | `gh` is absent from PATH. |
| `GH_NOT_AUTHENTICATED` | `gh` exited 4, its documented authentication code. |
| `GH_FAILED` | `gh` could not start, was killed by a signal, or exited non-zero; the message quotes the first stderr line. |
| `GH_UNEXPECTED_OUTPUT` | `gh` succeeded but its stdout was not the documented JSON or URL. |
| `GH_ABORTED` | The tool-call timeout or caller cancellation cut the call short. |

Each is carried on a `GithubError` (a `HarnessError` subclass), so the registry exposes `{ name, code }` on `isError` results and permission, retry, and UI layers branch without parsing messages.

## Outward-action discipline

`gh_pr_create` and `gh_pr_comment` publish. Three mechanisms keep them deliberate:

1. Their **descriptions** state that they publish to GitHub and that they are called only when the user asked for it in this conversation.
2. The package registers a **`tools/pre-execute` listener** that returns `{ kind: 'ask' }` for exactly these two names (every other call delegates through `next()`). The gate lives with the tools, so no composition can mount them without it.
3. The **base bundle ships the whole row `disabled: true`**, so the surface is opt-in per deployment.

**An ask that no channel can answer is a denial.** `ctx.tools` turns `ask` into a denial when no approval support is mounted, and the mounted approval service denies when no answerer is attached. So in a headless composition both outward tools always fail with their ask reason as the message, and only a product that mounts an approval channel — the desktop and web surfaces — can complete them. That is fail-closed and deliberate; the keyless snapshot pins the denial transcript.

A deployment whose authority to publish is established out of band (a CI bot that cannot answer a prompt) sets `requireApproval: false`. That is the only way to run the outward tools without a channel, because this repository's approval seam has no auto-approve setting: its `never` policy rejects rather than allows.

## Config

| Key | Default | Meaning |
|---|---|---|
| `maxDiffBytes` | `262144` | Cap on one `gh_pr_diff` result. The head is kept; a notice naming this field is appended when the diff is cut. |
| `timeoutMs` | `60000` | Cooperative tool-call timeout budget (ms) on all four tools. |
| `graceMs` | `3000` | Terminate-escalation grace handed to the subprocess seam; bounded by `MAX_TIMER_DELAY_MS`. |
| `stderrMaxBytes` | `65536` | Cap on the retained stderr tail quoted in `GH_FAILED` messages. |
| `requireApproval` | `true` | Whether `gh_pr_create` and `gh_pr_comment` ask for approval before running. |

The 8192-byte body cap and the 1 MiB cap on a metadata response are fixed rather than configurable: both bound fields GitHub itself caps, and exceeding the latter means `gh` returned something the tool cannot read at all.

```yaml
- id: tool-github
  name: '@deepseek-ai/dsh-tool-github'
  disabled: false
```

The base bundle carries this row `disabled: true`; a deployment enables it in its own patch layer. `gh` must be installed and authenticated on the host — the tools do not install or authenticate anything.

## Model Experience

### System prompt

#### What the model sees

The plugin contributes one section, ordered after the core file, shell, and delegation tool sections. A scoped tool restriction does not remove it.

##### GitHub tool guidance

```markdown
Use the gh_pr_* tools for pull-request work — viewing, diffing, opening, and commenting — and bash git for everything local, such as branches, commits, and the diff of uncommitted work. When you write a pull-request body, read the branch's commits and diff first and summarize them yourself, and follow the repository's pull-request template or Test Plan conventions when it has them. Never open a pull request or post a comment unless the user asked for it in this conversation.
```

#### Token effect

One fixed guidance section per request while the plugin is loaded, even when a scoped restriction hides the schemas.

#### KV Cache effect

Prefix-stable while the section text and plugin lifecycle are unchanged; mounting or unmounting the plugin invalidates reuse from this section onward.

### Tool schemas

#### What the model sees

The model sees the generated [`gh_pr_view`, `gh_pr_diff`, `gh_pr_create`, and `gh_pr_comment` schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-github). Caps, budgets, and the approval gate are deployment settings, not model arguments.

#### Token effect

Fixed schema cost per request for all four tools; the package registers them together, so there is no per-tool enablement to trade off.

#### KV Cache effect

Prefix-stable while definitions and visibility are unchanged. Plugin lifecycle or a scoped restriction may invalidate reuse from the first changed schema token.

### Pull-request result

#### What the model sees

A successful `gh_pr_view` is exactly the shape below. An empty body renders as `(No description.)`, and a body over 8192 bytes is cut and gains `(Body truncated at 8192 bytes; open the pull-request URL for the rest.)`.

##### Pull-request rendering

```markdown
#<number> <title> [<state>]
<url>
author: <login>
<headRefName> -> <baseRefName>

<body>
```

#### Token effect

Data-dependent and bounded by the fixed body cap; the result is resent until compaction.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing entries.

### Diff result

#### What the model sees

The raw unified diff, or `(The pull request has no changes.)` when it is empty. A cut diff ends with a blank line and `(Diff truncated at the maxDiffBytes cap of <n> bytes; <m> bytes omitted. Read the changed files directly, or raise the maxDiffBytes config to see the rest.)`

#### Token effect

The dominant cost of this package, bounded by `maxDiffBytes`; the retained diff is resent until compaction, so a large cap is a per-request cost, not a one-off.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing entries.

### Publish results

#### What the model sees

`Opened pull request <url>` or `Posted comment <url>`. Under the default gate the model instead sees `Error: gh_pr_create publishes a new pull request to GitHub; it runs only with explicit user approval.` (or the `gh_pr_comment` wording) whenever no approval channel answers.

#### Token effect

One short line per call; the denial is the same length as the success.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing entries.

### Failure results

#### What the model sees

`Error:` followed by the `GH_*` message — for example `the gh CLI is not installed or not on PATH. Install it with "brew install gh" or from https://cli.github.com, then run "gh auth login".` Each names the remediation, so the model reports a fixable host problem instead of retrying.

#### Token effect

Only the failing call adds these retained tokens; a quoted stderr excerpt is one line.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing entries.

## Known Limitations and Deferred Work

- **Pull requests only** — there are no issue tools, no review-thread or review-comment tools, no merge, close, or label operations, and no checks/status reads. `gh` covers all of them; each is a separate model-facing surface with its own approval question, so they are added on evidence of need rather than because the CLI exposes them.
- **No webhook, GitHub App, or Action packaging** — the package is a CLI consumer. Running the harness *as* a GitHub Action needs the stream-json automation surface, and reacting to webhooks needs a server-side event intake; neither exists here.
- **Token environment variables do not reach `gh`** — the subprocess seam scrubs credential-shaped names (`*TOKEN*`, `*KEY*`, `*SECRET*`, `*PASSWORD*`) from every child, so `GH_TOKEN`/`GITHUB_TOKEN` set for the harness are absent in the child. `gh` must be authenticated through `gh auth login` (keyring or its own config). A deployment that must forward a token would do it deliberately through [`ctx.credentials`](../../credentials/credentials/README.md); this package adds no credential surface of its own.
- **`gh` must be on PATH** — there is no `ghCommand` override for an installation outside PATH. The seam's lookup is the one resolution path, and a config knob without a consumer would be speculative.
- **A `pr` argument is passed to `gh` verbatim** — `gh` resolves a number, URL, or branch name, and a branch name matches by `gh`'s own rules, so an ambiguous or prefix-like branch resolves however `gh` resolves it. The tools add no matching of their own and do not disambiguate.
- **A truncated diff is not recoverable from the result** — the omitted bytes are dropped rather than spilled, so a cut diff is followed up by reading the changed files. Routing the full diff through `ctx.spillStore` (as the search tools do) is deferred until a consumer needs it.
- **The outward tools cannot run in a composition without an approval channel** unless `requireApproval: false` is set, as the Outward-action discipline section above explains. There is no auto-approve policy in this repository's approval seam to defer to.
