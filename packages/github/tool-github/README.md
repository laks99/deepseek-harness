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

`repo` requires `pr`: `gh` has no "current branch" to fall back on in a repository the session is not working in, so a call that sets `repo` without a `pr` target is refused before it reaches `gh` (real `gh` exits 1 with "argument required when using the --repo flag" for the same combination).

## Execution contract

Every call runs exactly one `gh` process:

- **`gh` is resolved on PATH per call** through `ctx.subprocess.resolveExecutable('gh')` — never probed at load and never cached, so a composition boots on a host without `gh` and a PATH change between calls is picked up. A lookup miss becomes `GH_NOT_INSTALLED` naming `brew install gh` and <https://cli.github.com>.
- **Authentication is read from the exit code the command already returned.** `gh help exit-codes` documents 0 success, 1 failure, 2 cancelled, and 4 authentication required, so exit 4 becomes `GH_NOT_AUTHENTICATED` naming `gh auth login`. No call runs a separate `gh auth status` pre-flight: that would double the process count per tool call, and the classification would then rest on prose `gh` is free to reword rather than on its documented codes.
- **The working directory is the calling agent's session cwd** (`process.cwd()` when a call has no agent), so `gh` resolves the repository the agent is working in.
- **stdout is piped and head-bounded**, not collected. The subprocess seam's bounded collection retains a stream's *tail*, while a cut diff or JSON document is only useful from its head; [`TextRetainer`](../../util/output-retention/README.md) keeps the head on a UTF-8 boundary and reports the exact omitted byte count.
- **`exec.signal` is forwarded**, so the cooperative tool-call budget (`timeoutMs`, enforced by [`dsh-tool-call-timeout-policy`](../../guard/timeout-policy/README.md)) and caller cancellation terminate the process tree.
- **Model arguments cannot become `gh` options.** A pull-request target is emitted after the `--` option terminator, so `gh` reads it as a positional even when it looks like a flag, and every value that reaches the command line is refused if it starts with `-`. Without both, `--web` on a read-only tool would open a browser and `--edit-last` on `gh_pr_comment` would rewrite the user's previous comment. `gh pr create` emits no positional at all, so a terminator would protect nothing there and it relies on the validation alone. Bodies never touch the command line at all: they go to `gh` on stdin via `--body-file -`.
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

A `GH_FAILED` message quotes the first line of `gh`'s stderr. When the retained tail lost its head the excerpt can begin mid-sentence, so it is prefixed `stderr tail:` rather than presented as the start of `gh`'s message.

Each is carried on a `GithubError` (a `HarnessError` subclass), so the registry exposes `{ name, code }` on `isError` results and permission, retry, and UI layers branch without parsing messages.

## Outward-action discipline

`gh_pr_create` and `gh_pr_comment` publish. Three mechanisms keep them deliberate:

1. Their **descriptions** state that they publish to GitHub and that they are called only when the user asked for it in this conversation.
2. The package registers a **`tools/pre-execute` listener**. Every call delegates through `next()` first; the listener then converts a downstream `allow` into `{ kind: 'ask' }` for exactly these two names, and leaves every other decision — and every other tool — untouched. The gate lives with the tools, so no composition can mount them without it.
3. The **base bundle ships the whole row `disabled: true`**, so the surface is opt-in per deployment.

The gate delegates through `next()` before raising its ask, so a sibling policy's deny survives: the ask is only ever added to a decision that was otherwise going to allow.

**An ask that no channel can answer is a denial, and the exact message names how far the request got.** Three cases occur in a real deployment:

- **No `ApprovalService` mounted at all** — `ctx.tools` denies with the listener's own ask reason: `Error: gh_pr_create publishes a new pull request to GitHub; it runs only with explicit user approval.` (`gh_pr_comment` denies the same way, with its own reason.) The keyless snapshot pins this transcript; its example composition mounts no approval plugin.
- **`ApprovalService` mounted with no answerer attached — the shipped `base` + `headless` composition.** The service's own fail-closed default applies: `Error: tool "gh_pr_create" requires approval, but no approval channel is available`.
- **Session approval policy `never` (the `danger-full-access` preset)** — the service rejects before any answerer would be asked: `Error: the user rejected tool "gh_pr_create"`.

Every case above is fail-closed and deliberate; only a product with a mounted, answered approval channel — such as the desktop and web surfaces — completes these calls.

There is no config that turns the gate off. A non-interactive composition that needs to publish composes an `ApprovalService` answerer of its own — this package's approval tests show the shape — because no shipped answerer serves a headless CLI composition today. A deployment that does not want to write one does not mount these tools.

## Config

| Key | Default | Meaning |
|---|---|---|
| `maxDiffBytes` | `262144` | Cap on one `gh_pr_diff` result. The head is kept; a notice naming this field is appended when the diff is cut. |
| `timeoutMs` | `60000` | Cooperative tool-call timeout budget (ms) on all four tools. |
| `graceMs` | `3000` | Terminate-escalation grace handed to the subprocess seam; bounded by `MAX_TIMER_DELAY_MS`. |
| `stderrMaxBytes` | `65536` | Cap on the retained stderr tail quoted in `GH_FAILED` messages. |
| `maxBodyBytes` | `65536` | Cap on a model-authored pull-request or comment body. The body reaches `gh` on stdin, so this bounds what one call publishes rather than the argument vector. |

The 8192-byte cap on a body the tools *read back*, the 1 KiB cap on an outgoing title, and the 1 MiB cap on a metadata response are fixed rather than configurable. The first two bound fields GitHub itself caps (and, for the title, the argument vector); exceeding the last means `gh` returned something the tool cannot read at all.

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

`Opened pull request <url>` or `Posted comment <url>` when the call is approved. Otherwise one of three denial messages, depending on how far the request got before failing closed: the listener's own ask reason with no `ApprovalService` composed at all (for example `Error: gh_pr_create publishes a new pull request to GitHub; it runs only with explicit user approval.`), `Error: tool "gh_pr_create" requires approval, but no approval channel is available` when one is composed but unanswered — the shipped `base` + `headless` composition — or `Error: the user rejected tool "gh_pr_create"` when the session's approval policy is `never`.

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
- **A body is capped, not chunked** — `maxBodyBytes` refuses an oversized pull-request or comment body rather than splitting or truncating it, because a silently shortened published body is worse than a refusal the model can act on.
- **A `pr` argument is resolved by `gh`, not by the tools** — once validated and placed after the option terminator, a number, URL, or branch name matches by `gh`'s own rules, so an ambiguous or prefix-like branch resolves however `gh` resolves it. The tools add no matching of their own and do not disambiguate. What they do guarantee is that the value is read as a target and never as an option.
- **A truncated diff is not recoverable from the result** — the omitted bytes are dropped rather than spilled, so a cut diff is followed up by reading the changed files. Routing the full diff through `ctx.spillStore` (as the search tools do) is deferred until a consumer needs it.
- **Pull-request content is attacker-controllable text with no lower-authority framing.** Anyone can open a pull request or write its title, body, or diff, and `gh_pr_view`/`gh_pr_diff` return that text into the model's context unmarked, at the same trust level as the rest of the conversation. The read tools carry no prompt-injection defense of their own; the mitigation this package ships is structural — the unconditional ask on `gh_pr_create` and `gh_pr_comment` breaks the read-then-publish loop an injected instruction would need to complete unattended. General content framing for untrusted external text is a repo-wide decision, not a per-package one, and is recorded as future work.
- **The approval gate binds only these four tool names.** A composition that also mounts `bash` can run the `gh` CLI directly through a shell call with no ask at all — the sandbox governs what a shell command can do to the filesystem, not which commands require approval. A deployment that wants the gate to be a real enforcement boundary must also gate shell access via a pre-execute policy of its own; this package's own `tools/pre-execute` listener is the pattern to follow.
- **No shipped answerer serves a headless CLI composition; the ACP automation surface forwards approvals to its client.** The outward tools always deny in the shipped `base` + `headless` bundle, and there is no bypass knob there. A deployment that needs them in a headless CLI composition composes its own `ApprovalService` answerer (this package's approval tests show the shape) or does not mount them; the approval seam has no auto-approve policy to fall back on, and `never` rejects rather than allows.
