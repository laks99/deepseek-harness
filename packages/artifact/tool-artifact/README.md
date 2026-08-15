# @deepseek-ai/dsh-tool-artifact

English | [中文](README.zh.md)

The model-facing **`artifact` tool**: the publishing Consumer of the [`@deepseek-ai/dsh-artifact`](../artifact) storage seam. One call puts a named, versioned text deliverable into `ctx.artifactStore`, appends the seam's `artifact/saved` record, and answers the model with ONE line naming the published version.

The tool owns no storage and no route. A Service Provider decides where the bytes live ([`@deepseek-ai/dsh-artifact-local`](../artifact-local) is the first), and the API gateway's `GET /api/artifact/<id>` ([`@deepseek-ai/dsh-host-apiproxy`](../../host/apiproxy)) serves them to a viewer.

## Commands

| `command` | Required | Optional | Effect |
|---|---|---|---|
| `create` | `name`, `text` | `media_type` (default `text/html`) | Mints a new artifact and publishes version 1. `artifact_id` is refused: a create that names an existing artifact is a contradiction, not an update. |
| `update` | `artifact_id`, `text` | `name`, `media_type` | Publishes the next version of that artifact. An omitted `name` or `media_type` is carried over from the version being replaced. |

`text` is always the COMPLETE document: there are no partial edits, and a published version replaces the previous one in full. The media vocabulary is the seam's (`text/html`, `text/markdown`, `text/plain`).

An `update` that supplies both `name` and `media_type` publishes without reading the previous version; leaving either to carry over costs one full read, because the seam exposes no metadata-only read.

## Registration

The tool registers under `ctx.inject(['artifactStore'], …)`, so it exists only while a backend is mounted and withdraws when that backend goes away. This is deliberate rather than a loud failure: the store is what makes the capability exist at all, and a tool that permanently refuses would spend catalog tokens on every request to say so. Execution additionally requires an owning agent session, because every published version must be logged where it happened.

## Where the model sends the user

The result line carries a URL only when the composition serves artifacts over HTTP. The tool reads the optional `webServer` service at CALL time — not at registration — because the port is known only after the server binds and because the same tool must work unchanged in a headless composition. The URL is the loopback address the Web surface prints (`http://127.0.0.1:<port>/api/artifact/<id>`), and it always resolves to the artifact's latest version.

What opens there is sandboxed and, for one media type, not a page at all. The route's `Content-Security-Policy` lists only `allow-scripts` in its `sandbox` directive (full policy in the [apiproxy README](../../host/apiproxy)), so a link, a form, or a download the document tries to trigger does nothing — there is no `allow-forms`, `allow-popups`, `allow-top-navigation`, or `allow-downloads`. `text/markdown` is served under its own content type with `X-Content-Type-Options: nosniff`, and browsers have no renderer for that type, so a markdown artifact downloads instead of opening; choose `text/html` when the user should read the document directly in the browser.

## Session record

Each successful save appends one `artifact/saved` event ([declared by the seam](../artifact/README.md)) with `ignorable: true`, at the commit point: the version is durable by the time the record claims it was published. A refused save appends nothing. The artifact body itself stays in the store, so replay never re-admits its bytes into the model transcript.

## Rendering

`presentCall` returns a generic card with `kind: 'edit'` — a published artifact is a mutation — and NO `locations`: the bytes live under an opaque identifier, not at a filesystem path a UI could open.

## Export shape

A function/namespace plugin: it exports `name` / `inject` / `apply` and NO default. A stray `export default` would collapse the module via the Loader's `unwrapExports` and drop `inject` (see [docs/postmortem/0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md)).

## Model Experience

### Tool schema

#### What the model sees

The model sees the generated [`artifact` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-artifact).

#### Token effect

Fixed schema cost on every request where the tool is visible.

#### KV Cache effect

Prefix-stable while the definition and visibility are unchanged. Plugin lifecycle, or the artifact store being unmounted, may invalidate reuse from this schema.

### Tool-call history and result

#### What the model sees

Each assistant tool call retains the entire document in its `text` argument. Success returns exactly one line: `Artifact <name> v<version>: <url>` where a web server is mounted, and `Artifact <name> v<version> saved (id <artifactId>)` where none is. Stable failures are ``Error: artifact create requires `name`: give the document a display name.``, ``Error: artifact create mints a new artifact and takes no `artifact_id`: use command "update" to publish a new version of an existing one.``, ``Error: artifact update requires `artifact_id`: pass the identifier a previous create returned, or use command "create".``, `Error: artifact requires an owning agent session`, and one sentence per storage refusal — a malformed identifier, an unusable name, an over-cap body, an unknown artifact, a corrupt stored copy, a failed read, and a failed write each name what to do next. The published document is NOT echoed back: the `artifact/saved` session event is durable audit and UI state, not a second model message.

#### Token effect

Token growth scales with every document the model publishes, and those call arguments remain until compaction. The result itself is one short line whose length does not follow the document.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **No read-back or listing tool** — a model that loses an `artifact_id` cannot recover it from the store; the identifier survives only in the session log and its own result line, so a compacted-away call is unrecoverable.
- **Two concurrent updates can carry stale metadata** — the backend's writer lock serializes version assignment, not this tool's read-then-save pair, so a rename that lands between another call's carry-over read and its save is overwritten by the older name or media type. The bytes and the version chain stay correct. Closing the window needs a metadata-only read on the seam, recorded as future work in the [Agent Note](../../../.agents/notes/implemented/feature/2026-08-14-artifact-tool-and-serving.md).
- **An update carries metadata over at the cost of a full read** — omitting `name` or `media_type` reads the version being replaced in full, because the seam has no metadata-only read.
- **No produced-files row** — [`ui-deliverables`](../../client/ui-deliverables) collects mutations by their `locations` paths, and an artifact has none, so a published artifact never appears in a turn's produced-files list. Surfacing it needs a UI that addresses artifacts by identifier.
- **The URL is the loopback address only** — a deployment reached through a reverse proxy or a LAN address gets a line pointing at `127.0.0.1`; an external-origin option is deferred until such a deployment exists.
- **Text media only** — the seam's vocabulary is `text/html`, `text/markdown`, and `text/plain`; binary deliverables need their own lifecycle.
