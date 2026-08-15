# Agent Note: Supported stream-json output format on the headless bundle

Status: implemented

English | [中文](2026-08-14-headless-stream-json.zh.md)

## Problem

`dsh --profile headless "task"` printed one line: the last non-empty assistant text. A caller that wanted to know what the run did — which tools it called, why a turn ended, how many tokens it spent — had to wait for the process to exit and then read the persisted session log out of `.dsh/sessions`, which requires the same machine, the persistence row to be mounted, and knowledge of where the log lands. Nothing streamed while the run was live, so an automation could not show progress, and a run that never reached a `turn/end` left the caller with a bare empty line.

The event stream that answers all of this already existed and was already serialized for snapshots: `examples/headless-agent/tests/fixtures/headless-driver.ts` wrote one JSON object per committed session event, and every headless snapshot expected file was recorded from it. That emitter was explicitly test-only — the product had no way to ask for it.

## Decision

`--output-format <text|stream-json>`, parsed by the app's own command surface (`headless-startup`, beside the task positional) and provided to the runner row as ordinary config, defaulting to `text`.

`text` is the previous behavior byte for byte: the final assistant text and a newline.

`stream-json` writes one JSON object per line and nothing else on stdout. Frames:

- `{"type":"event","event":<session-log envelope>}` — one per event committed to the run's own session, written as it commits, so `seq` order is the order the log recorded.
- `{"type":"result","finalResponse":<string>,"turnEnd":<kind|null>}` — always the last line. `finalResponse` is the text `text` mode would have printed; `turnEnd` is the final `turn/end` reason kind, or `null` when the interval closed no turn (the case that already exits 1 with an empty text line).

stderr and the exit codes are identical in both formats: a terminal `error` reason still writes `dsh: <code>: <message>`, and the exit code is still 0 for a final `completed` turn and 1 otherwise.

**The stream starts before the Agent exists.** The runner mints the `SessionId` first, installs the `session/event` listener filtered to that id, and only then calls `agents.create`, so the session's opening events (permission preset, sandbox mode, the task's inbox receipt) are frames instead of history the caller has to reconstruct. The listener is disposed at the flush barrier, after `whenIdle()` and `sessions.flush()`, which is what makes the result frame provably last: events appended during disposal have nowhere to go. Filtering by session id also keeps a delegated subagent's child session out of the parent's stream.

**Every path terminates the stream.** The writer is created where the plugin mounts, not inside the run, so the driver's own failure handler still holds it: a thrown run (a rejected `agents.create`, for one) writes `{"type":"result","finalResponse":"","turnEnd":null}` before reporting the error on stderr and exiting 1. A consumer that blocks until the result frame unblocks whatever happened, and the reason stays on stderr where both formats already put it.

**A frame that cannot be serialized or written is a hard failure**, never a dropped line: the writer reports it on stderr, requests exit 1, and closes the stream, so a reader never sees a gap in `seq` or a result frame that outlived a lost event. `Session.append` already proves every event's data JSON-serializable, so this path guards the stream itself (a broken pipe, a closed stdout), not the log.

**One home for the format.** `packages/bundle/headless/src/stream-json.ts` owns the frame types, the vocabulary `--output-format` accepts, and the writer. The snapshot fixture driver imports that writer instead of formatting its own records, so the ten scenarios that drive arbitrary compositions through `runFixtureTurn` pin the product's wire format, and the shipped flag is proved end to end by its own scenario (`dsh --profile headless --output-format stream-json` over the real profile, whose expected stream is the persisted session log's events in the same order).

## Alternatives considered

**A trimmed event schema instead of the verbatim envelope.** Projecting each event into a stable, product-shaped record (`{kind: "tool_call", name, args}`) would decouple readers from `SESSION_FORMAT_VERSION` and hide internal event types. Rejected: it is a second model-visible vocabulary to design, document, version, and keep exhaustive against a merge-extensible event map — every plugin that adds an event would have to add a projection or be silently invisible. The envelope is already the format the persisted log, the replay fixtures, and the snapshot normalizers speak, so a reader that can parse one can parse both, and the cost lands where the repository already accepts it: pre-release, the format tracks the session log and carries no compatibility promise (stated in the package README's Known Limitations).

**Emitting only the run's turn interval, as `text` mode folds it.** Symmetric with `finalResponse`, and it would have skipped the pre-turn setup events. Rejected: those events (permission preset, sandbox mode, runtime-context message) are exactly what an automation needs to audit what the run was allowed to do, and "everything this session logged" is a rule with no boundary to argue about.

**Keeping the emitter in the fixture and adding a second one to the product.** Least churn — the recorded expected streams would not have moved. Rejected outright: two homes for one wire format is how the two drift, and the fixture's records (`session_event`, a `sessionId` on every line, an aggregate `usage` in the result) were never designed as a product contract. Porting them cost a mechanical rewrite of nine expected files and five result assertions in sibling suites; the aggregate `usage` is not lost, because the per-step usage events it summed are themselves frames.

**A separate `--stream-json` boolean flag.** Rejected: a format is one choice, so it is one option with a closed value set; a boolean pair invites the invalid both-set state and has nowhere to grow a third format.

## Consequences

An automation can now consume a live headless run without touching the filesystem, and can distinguish an aborted turn from a completed one without inferring it from the exit code alone. `finalResponse` keeps a single-line consumer working with one extra `type` check.

The format is coupled to `SESSION_FORMAT_VERSION`: a session-log change is a stream change, and pre-release neither carries a compatibility promise. Readers are told to switch on `type` and ignore unknown members.

The snapshot fixture driver is no longer independent of the shipped package — `examples/` now declares `@deepseek-ai/dsh-headless`, and a change to the writer moves every recorded headless stream. That coupling is the point: the recorded streams are now evidence about the product, not about a test helper.

Two frames are all the stream has, so a reader cannot tell a suppressed banner from a run that produced no output; the format has no place for out-of-band diagnostics. Anything the runner needs to say outside the frames still goes to stderr, which is why stderr is unchanged rather than folded into a frame.

Two truncation windows stay open, both recorded in the package README. Disposing the observer at the flush barrier is what makes the result frame last, and it also means events a plugin appends while the tree tears down reach the persisted log but never the stream. And a forced exit — `SIGINT` during shutdown, or a disposal that outruns the launcher's five-second grace — calls `process.exit`, dropping buffered stdout; a whole session of frames is far more bytes than one text line, so a slow consumer is exposed where `text` mode effectively was not. The bounded drain that would close it belongs to the launcher's shared shutdown controller, which serves every surface, so this bundle documents the window instead of reaching into it.
