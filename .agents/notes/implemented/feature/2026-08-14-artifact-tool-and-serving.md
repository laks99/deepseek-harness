# Agent Note: The artifact tool and its sandboxed serving route

Status: implemented

English | [中文](2026-08-14-artifact-tool-and-serving.zh.md)

## Problem

The [artifact store seam](2026-08-14-artifact-store.md) shipped as declared vocabulary plus one backend: no tool published into it, no route served out of it, and `artifact/saved` had no producer. A model still had two ways to hand a person a document — write a file into the workspace, which has no identity beyond its path, or paste the whole document into its reply, which costs the tokens twice and leaves the person with chat text rather than a page.

Serving is the harder half. An artifact body is model-authored markup, and the only origin that can serve it is the harness's own — the same origin that holds the gateway's `/api` surface. A page served naively there could read the session's storage, call every RPC the browser can, and exfiltrate over the network, on text a model wrote from tool output it read somewhere.

## Decision

Ship the two Consumers together, because a publish the model cannot point anyone at is not a deliverable.

`@deepseek-ai/dsh-tool-artifact` registers the model-facing `artifact` tool with `create` and `update` commands. `ApiProxy.downloads.artifact` implements `GET /api/artifact/<id>` beside `downloads.sessionLog`, and the fetch carrier mounts it on the same `/api` prefix, behind the same browser-trust fence.

### The model gets one line back, never the document

A tool result enters durable history and every later request. Echoing the published document would spend its tokens a second time and again on every subsequent turn until compaction, for text the model just wrote and already has in its own call arguments. So success is exactly one line naming the published version and where to find it: `Artifact <name> v<version>: <url>` where a web server is mounted, `Artifact <name> v<version> saved (id <artifactId>)` where none is.

The URL is resolved at CALL time from the optional `webServer` service, not at registration. The port exists only after the server binds, and the same tool must work unchanged in the headless composition, which mounts a store and no server at all. That is why the seam needs no URL concept: the address is the serving Consumer's knowledge, and the tool asks the composition for it once per call.

### The route is sandboxed by a fixed header set

Every response carries `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'unsafe-inline'` plus `X-Content-Type-Options: nosniff`. `sandbox` puts the page in an opaque origin, so it shares nothing with the harness GUI it is served beside — no same-origin storage, no cookies, no gateway calls — while `allow-scripts` keeps a self-contained interactive page working. `default-src 'none'` with only inline styles/scripts and `data:` images means the page is exactly as self-contained as the tool description promises: it can style and script itself and show embedded images, and it can reach no network target at all, so a document assembled from web or repository text cannot phone anywhere.

These headers are a security invariant, not a deployment choice, so they are fixed in source rather than exposed as config. A deployment that wants a different policy is asking to change what the harness executes on its users' behalf, which is a code change with a review.

### A version pin refuses rather than substitutes

The seam reads latest-wins, so `?version=<n>` states what the caller expects to receive rather than selecting a version. A pin naming any other version answers 404: serving different bytes under a URL that asked for a specific version would make an update silently change what a reader is looking at. Reaching earlier versions needs a per-version read on the seam, which no consumer has asked for.

### `Session.append` gains the log intent its own note anticipated

`artifact/saved` is declared `ignorable`, and no producer could set that marker: `Session.append` accepted surface metadata only, and the [session-log versioning note](../architecture/2026-08-10-session-log-version-mechanism.md) recorded that the surface would arrive with its first user. This is that user. Non-surface appends now take an optional `LogIntent`, whose `ignorable` marks a record whose loss cannot change how the rest of the log reconstructs. The conditional tuple keeps the two intents apart: a surface event still requires a `SurfaceIntent` and cannot be marked ignorable at all, which is correct — an event that produces a model message is never safe to skip.

### The tool's invariant is production, not shape

The seam's companion already validates each record's fields and version ordering. This package owns a different relationship: it is what appends `artifact/saved`, and it does so only from inside its own tool call. The companion tracks the call brackets the log carries — `tool/call`…`tool/result` natively, `tool/code-dispatch-start`…`tool/code-dispatch` under Code Mode — and fails a record appended with no `artifact` call in flight. It matches the tool NAME rather than this package's identity, because a deployment may mount a different Consumer under that name and the record would still belong to that call.

## Alternatives considered

**Give the render intent `locations` so the produced-files row picks it up.** Rejected: [`ui-deliverables`](../../../../packages/client/ui-deliverables) collects a mutation's `locations` as paths a UI opens, and an artifact has no path — its bytes live under an opaque identifier below `DSH_HOME`. Passing the store's private file path would leak host layout into a model-visible presenter and offer the user a file the GUI cannot meaningfully open. The call still presents as `kind: 'edit'`, so a UI that learns to address artifacts by identifier can claim it; until then the deliverables row skips it, recorded as a limitation.

**Serve artifacts from a separate origin or port.** Rejected for now: it is the strongest isolation, but it needs a second listener, its own trust fence, and a URL the GUI can still resolve. The `sandbox` directive already denies the same-origin access that motivates a separate origin, so the extra listener buys defense in depth at a cost the first version cannot justify.

**Serve with `Content-Disposition: attachment`.** Rejected: it defeats the point. An artifact is meant to open as a page, not download as a file.

**Put the route behind the loopback-privileged method set.** Rejected: that set fences reconnaissance and configuration surfaces — settings, credentials, native dialogs. An artifact is a deliverable whose whole purpose is being opened, and a LAN deployment's user reaching it from a phone is the expected case. It keeps the shared `/api` trust fence like every sibling GET.

**Let the model choose the URL, or return the store's file path when headless.** Rejected: the identifier is the only address the seam publishes, and a host path is neither reachable from a viewer nor safe to put in a transcript that may be shared.

**Register the tool unconditionally and refuse at call time when no store is mounted.** Rejected: a permanently refusing tool spends catalog tokens on every request to say so. Conditional registration follows `read_image`'s precedent with the attachment store.

**Mount the tool row in the web bundle beside the store.** Rejected: the Web surface moved every model-facing tool behind agent presets, so a bundle-level row would give the tool to every session regardless of its preset. The store is host-plane (the route resolves it on the host, and an artifact outlives the session that published it); the tool is a `standard` preset row like `tool-web` and `tool-todo`.

**Read the previous version on every update.** Rejected: an update that supplies both `name` and `media_type` needs nothing from it, and the seam exposes no metadata-only read, so the read costs the whole previous body. Carrying either field over still pays that cost, which is recorded as a limitation rather than hidden.

## Consequences

A model can publish a document and hand a person a link to it, and rewriting it keeps the link. The transcript cost of a deliverable is now the call that carried it, not the call plus every later request.

What the harness executes on its users' behalf grew by one page per artifact. The sandboxing header set is the whole of that defense, and it is pinned byte-exact by a route test, because a weakened directive would not fail any other test.

The carry-over read leaves a window the backend's lock does not cover: it serializes version assignment, not the tool's read-then-save pair, so two concurrent updates can both carry metadata from the version they read, and a rename landing between one call's read and its save is overwritten by the older name. The bytes and the version chain stay correct, and a metadata-only read on the seam would close both this window and the wasted body read — future work, deferred until a second Consumer needs the same operation.

The GUI has no artifact affordance yet: nothing lists artifacts, and a published one appears in the transcript as a URL in the tool result. The produced-files row skips it for the reason above. A model that loses an `artifact_id` cannot recover it from the store — there is no read-back or listing tool — so a compacted-away call is unrecoverable, and the identifier survives only in the session log. The URL is always the loopback address; a reverse-proxied deployment gets a line pointing at `127.0.0.1` until an external-origin option exists. Only the latest version is servable, even though the local backend still holds every earlier version's bytes on disk.

The `standard` preset's tool row likewise contributes nothing in a composition that mounts no store — a bare interactive TUI, for instance, outside the headless and web-app bundles — and that is by design: a preset names the tools an agent may call, while a deployment separately owns which backends exist to serve them.
