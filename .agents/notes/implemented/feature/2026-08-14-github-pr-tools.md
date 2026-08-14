# Agent Note: gh-backed pull-request tools

Status: implemented

English | [中文](2026-08-14-github-pr-tools.zh.md)

## Problem

The harness had no GitHub integration. Everything a coding agent does with a pull request — reading its description, reviewing its diff, opening it, commenting on it — went through `bash` and raw `gh`/`git` invocations. That left three costs. The model paid for parsing `gh` output itself, in prose the tool schema never described, with no bound on how much of a diff entered the request. A product had no way to treat "open a pull request" differently from "list files", because both were the same `bash` call, so the one action in the set that publishes to the outside world inherited whatever policy `bash` had. And the harness could not report a fixable host problem: a missing or unauthenticated `gh` surfaced as a shell exit code the model would retry.

## Decision

`packages/github/tool-github/` (`@deepseek-ai/dsh-tool-github`) registers four tools over `ctx.subprocess`: `gh_pr_view`, `gh_pr_diff`, `gh_pr_create`, `gh_pr_comment`. It is the only member of a new `packages/github/` group. The package owns model-facing concerns and process execution belongs to the subprocess seam; the harness holds no GitHub credential.

**One process per call, resolved per call.** `ctx.subprocess.resolveExecutable('gh')` runs on every invocation — no load-time probe (a composition boots on a host without `gh`) and no caching (PATH changes between calls). A lookup miss is `GH_NOT_INSTALLED` naming `brew install gh`.

**Authentication is read from the exit code the command already returned.** `gh help exit-codes` documents exit 4 as "requires authentication", so exit 4 becomes `GH_NOT_AUTHENTICATED` naming `gh auth login`. No call runs a separate `gh auth status` pre-flight.

**stdout is piped and head-bounded, not collected.** The subprocess seam's bounded collection retains a stream's tail; a cut diff or JSON document is only useful from its head. `TextRetainer`'s `head` strategy keeps the head on a UTF-8 boundary with an exact omitted-byte count, in bounded memory, while the tool still drains the pipe so the child cannot block.

**`gh` output is a wire boundary.** JSON is validated with the discipline a durable file gets: unknown fields tolerated (`gh` adds fields across releases), a missing or wrongly-typed required field failing loud and naming the field, including `author.login`. Bodies are cut at a fixed 8192 bytes; diffs at the configurable `maxDiffBytes` (default 262144).

**Model arguments cannot become `gh` options.** A pull-request target is emitted after the `--` option terminator (verified against gh 2.86: `gh pr view --json … -- --web` resolves `--web` as a branch name), and every value reaching the command line is refused if it starts with `-`. Both are needed: the terminator is what ends option parsing for positionals, and the validation is the portable half that also covers values travelling as flag operands, where a terminator cannot help. `gh pr create` emits no positional at all, so a terminator would protect nothing there and it relies on the validation alone. Model-authored bodies never reach the command line: they go to `gh` on stdin via `--body-file -`, bounded by `maxBodyBytes`.

**The outward-facing pair is gated in this package.** `gh_pr_create` and `gh_pr_comment` publish, so their descriptions say so, the package registers a `tools/pre-execute` listener for exactly those two names, and the base bundle carries the row `disabled: true`. The gate ships with the tools, so no composition can mount them without it, and no config turns it off. The listener delegates through `next()` first and converts only a downstream `allow` into `{ kind: 'ask' }`, so a sibling policy's deny survives — the ask is only added to a decision that was otherwise going to allow.

### What an unanswered ask does

`ctx.tools` converts `ask` to a denial when no approval support is mounted at all — the message is the listener's own ask reason. When `ApprovalService` is mounted but no answerer is attached, it denies differently: its own fail-closed default produces `tool "<name>" requires approval, but no approval channel is available`, which is what the shipped `base` + `headless` composition actually returns, since base mounts the service unconditionally and headless composes no answerer. A session under the `never` policy (the `danger-full-access` preset) gets a third message, `the user rejected tool "<name>"`, decided before any answerer is asked. Only a surface that mounts an answered approval channel can complete either outward tool. Every path above is fail-closed and intended; the keyless snapshot pins the no-service-mounted transcript rather than leaving it as prose.

This repository's approval seam has no auto-approve setting — its `never` policy rejects rather than allows — and no answerer shipped on this branch serves a headless composition. A non-interactive deployment that needs to publish therefore composes an `ApprovalService` answerer of its own; this package's approval tests show the shape. There is deliberately no config field that bypasses the gate: it would have had no consumer, and answering an ask honestly is the seam's own job.

### Asymmetric `repo` argument

Only `gh_pr_view` and `gh_pr_diff` take `repo`. The outward pair acts on the repository the session is working in, so a mis-targeted publish cannot reach an unrelated repository. The asymmetry is the point, not an oversight.

## Alternatives considered

**A GitHub capability seam (Service Definition + `gh` provider) instead of one product package.** A seam is introduced by a real second implementation; there is exactly one backend today and no consumer asking for another. Splitting now would invent a provider contract from a single implementation, which the capability-seam rule exists to prevent. A non-`gh` backend later turns this package into a Service Definition plus a provider.

**Collect stdout through the seam instead of piping it.** Much less code, and it is what the search tools do. Rejected because the seam's collection keeps the *tail*: an oversized diff would arrive starting mid-hunk, with the file headers — the most useful part — dropped. Requesting a cap larger than the intended one to detect overflow was also considered; it produces a middle regime where the result is complete-but-over-cap and a large regime where only the tail survives, so the model's experience of "too big" would depend on how much too big.

**Probe `gh auth status` before each call, or once at load.** A pre-flight doubles the process count for every tool call and still races: the credential can expire between the probe and the real command. A load-time probe additionally makes composition boot depend on host state, which the package's headless-composability requirement rules out. Reading the documented exit code costs nothing and cannot go stale.

**Parse `gh`'s stderr for its authentication wording.** The text ("To get started with GitHub CLI, please run: gh auth login") is prose `gh` may reword or localize; the exit code is documented contract. Stderr is still quoted in `GH_FAILED` messages, where it is a diagnostic rather than a classifier.

**A `ghCommand` config field pointing at a custom `gh` path.** Initially planned as the snapshot's way to reach a fake binary. Dropped once the loader-smoke harness turned out to support PATH injection directly: the snapshot prepends a fixture directory, which exercises the seam's real PATH lookup rather than bypassing it, and a config knob with no production consumer would have been speculative.

**A `requireApproval` config field disabling the gate.** Considered so a non-interactive deployment could publish without an answerer. Rejected on the same ground as `ghCommand`: no consumer. The CI case that motivated it is undercut anyway, because the subprocess seam scrubs `GH_TOKEN`/`GITHUB_TOKEN`, so a CI runner cannot authenticate `gh` by environment variable in the first place. A composition that must publish unattended composes an `ApprovalService` answerer, which answers the ask honestly instead of removing it.

**Passing bodies as `--body` arguments.** The obvious mapping, and what the first implementation did. Replaced with `--body-file -` on stdin: a model-authored body is unbounded prose, and putting it in the argument vector puts an `E2BIG` cliff between the model and a successful publish. stdin has no such limit, so the only bound left is the one this package states (`maxBodyBytes`) and can refuse against by name.

**Generating the fake `gh` into a temporary directory at test time.** The fixture is committed instead, so its behavior is reviewable in the diff rather than buried in test code; git carries its executable bit, and the test still `chmod`s it so a checkout that drops the mode bit works anyway. The two scenarios are skipped on Windows, where a POSIX shell shim cannot run — matching the repository rule that fixtures must replay on macOS and Linux.

**Issue, review-thread, merge, and label tools in the same change.** `gh` exposes them all, and each is a separate model-facing surface with its own approval question. Adding them because the CLI has them would be exactly the speculative-surface failure the package rules warn about; they are recorded as deferred in the README.

**Forwarding `GH_TOKEN`/`GITHUB_TOKEN` into the child.** The subprocess seam scrubs credential-shaped names by design, so a token set for the harness does not reach `gh`. Re-adding it would make this package a credential surface. `gh auth login` is the supported path; a deployment that must forward a token does it deliberately through `ctx.credentials`.

## Consequences

The model gets typed, bounded pull-request reads instead of raw `gh` output in a shell result, and a host problem it can report rather than retry. A product can now treat publishing differently from reading, because the two are different tool names with different policy.

The cost is a package that depends on a binary the harness does not ship or install, so its useful behavior is host-dependent in a way no other tool package is; the failure paths are therefore a larger share of the code and of the tests than the success paths. Diff truncation drops bytes rather than spilling them, so a cut diff must be followed up by reading files. And the gate has no off switch, so the outward tools do nothing in a composition that has not composed an answerer: correct, but a constraint a deployment meets before it meets any of the tools' behavior.

## Testing

67 package tests over a scriptable fake subprocess service cover the resolved argv tables, the flag-shaped-argument refusals, the option terminator's placement after every flag, the title and body caps, the JSON and URL validation (valid, missing field, wrong type, extra field, truncated), the diff cap at and beyond its boundary, every `GH_*` classification, the approval ask against a composed answerer that approves and one that rejects, a sibling deny outranking the ask, and disposal; per-file coverage is 100%. A real-Loader guard boots the package over the local subprocess provider. Two keyless snapshot scenarios in `examples/headless-agent` pin the assembled transcript: one with a fake `gh` first on PATH (a parsed view, a diff cut at a 64-byte cap, and the `gh_pr_create` denial), and one with an empty PATH (the `GH_NOT_INSTALLED` remediation).
