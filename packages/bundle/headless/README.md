# `@deepseek-ai/dsh-headless`

English | [中文](README.zh.md)

The dsh one-shot bundle. [`cordis.patch.yml`](cordis.patch.yml) rides directly over [`dsh-base`](../base/README.md): it supplies the coding persona and tool mode, disables HMR, mounts Code Mode's worker as a core execution capability, and inserts this package's `headless-runner` plugin (config `{task, outputFormat}`, resolved from the injected `headlessStartup` provider). It mounts no Host, HTTP server, Web runtime, or browser plugin.

After the Loader settles, the runner reads the shared [`ctx.agentDefaultModel`](../../core/agent-default-model/README.md), creates one fresh persisted Agent through `ctx.agents`, submits the task as an ordinary user message, and waits for quiescence. It flushes the Session before folding the owned durable event interval, writes what `outputFormat` selects to stdout, and requests exit through the launcher-provided `ctx.appExit` host hook ([`dsh-cmdline`](../../boot/cmdline/README.md)) (final `turn/end` completed → 0, otherwise 1). A terminal `error` reason also writes its code and message to stderr; successful runs keep stderr empty. The process opens no listening port. The invocation is this app's command line: the ordinary `headless-startup` provider ([`src/startup.ts`](src/startup.ts)) injects `ctx.cmdlineArgs` ([`dsh-cmdline`](../../boot/cmdline/README.md)), reads the positional argument and `--output-format` of `dsh --profile headless "task"`, prints the app's `--help`, and provides `headlessStartup`; the runner injects that service and reads both from lazy config. A missing or whitespace-only task, or an `--output-format` outside the two values below, is rejected before the runner activates.

## Output formats

`--output-format text` (the default) prints the last non-empty assistant text of the run, followed by a newline, and nothing else.

`--output-format stream-json` writes one JSON object per line and no other byte: no banner, no final text line. Every event committed to the run's own session — from the first, before the Agent exists, in `seq` order — arrives as it commits, and the run's terminal frame is always the last line. Events of any other session in the tree, a delegated subagent's included, stay out of the stream.

```jsonl
{"type":"event","event":{"type":"turn/start","seq":4,"time":1755100000000,"data":{"turn":1}}}
{"type":"result","finalResponse":"the tests pass","turnEnd":"completed"}
```

An `event` frame carries the session-log envelope verbatim ([`dsh-session`](../../core/session/README.md)), so a reader parses one format for the stream and for a persisted log. `finalResponse` is the text `text` mode would have printed, and `turnEnd` is the final `turn/end` reason kind — `null` when the interval closed no turn. Exit codes and stderr are the same in both formats, except the frame-write failure below, which only `stream-json` can produce.

A run that fails before producing a result still terminates the stream: it writes `{"type":"result","finalResponse":"","turnEnd":null}`, reports the reason on stderr, and exits 1. A consumer that blocks until the result frame therefore unblocks on every path. `turnEnd: null` therefore has two causes — a turn-less completion and this failure path — and both exit 1; stderr is what tells them apart, empty for the former and the failure's message for the latter.

A frame that cannot be serialized or written is the one exception, and it is a hard failure rather than a gap: the runner reports it on stderr, exits 1, and writes no further frames — including no result frame — so a reader never sees a hole in `seq` or a result that outlived a lost event.

## Model Experience

None, as the runner submits the task as an ordinary user message; prompts and tools belong to the base and headless bundle rows.

#### KV Cache effect

None; the runner adds nothing to the request prefix.

## Known Limitations and Deferred Work

- **One submitted task only** — the runner has no interactive follow-up surface; it waits through any work the Agent completes before returning to idle and prints the last non-empty assistant message in that interval.
- **`ctx.appExit` is launcher-owned** — booting the headless profile outside the `dsh` launcher fails loud at activation until the host provides the exit request.
- **`stream-json` frames are as stable as the session log** — an `event` frame is a session-log envelope, so the format tracks `SESSION_FORMAT_VERSION`, which carries no pre-release compatibility promise. A reader that must survive a log-format change should switch on `type` and ignore unknown members.
- **Teardown events are not streamed** — the observer is disposed at the flush barrier so nothing can follow the result frame. Events any plugin appends while the tree disposes reach the persisted log but never the stream.
- **A forced exit can truncate the stream** — `SIGINT` during shutdown, or a disposal that outruns the launcher's five-second grace, calls `process.exit`, which drops whatever stdout has buffered. A whole session's frames are far more bytes than a final text line, so a slow or paused consumer is the exposed case. `SIGINT` is also the only stop lever a streamed run has — nothing else interrupts it once started — so this is an ordinary way to end a long run, not just a rare race, and the one path that can end the stream without a result frame. The bounded drain would belong to the launcher's shared shutdown controller, which every surface uses, not to this bundle.
