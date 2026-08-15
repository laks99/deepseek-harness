# @deepseek-ai/dsh-tool-memory

English | [中文](README.zh.md)

The model-facing **`memory` tool**: the reading and writing Consumer of the [`@deepseek-ai/dsh-memory`](../memory) seam. One call reads, replaces, or lists the notes `ctx.memoryStore` keeps for the session's workspace, and every successful write appends the seam's `memory/written` record.

The tool owns no storage and decides nothing about what a later session loads. A Service Provider decides where the notes live ([`@deepseek-ai/dsh-memory-local`](../memory-local) is the first), and [`@deepseek-ai/dsh-memory-context`](../memory-context) is what puts the index into a model request.

## Commands

| `command` | Required | Effect |
|---|---|---|
| `read` | `name` | Returns that note's complete content. A name nothing is stored under is refused, pointing at `list`. |
| `write` | `name`, `text` | Replaces that note in full and appends `memory/written`. |
| `list` | — | Names every stored note with its byte length. `name` is refused: `read` is what returns one. |

`text` is always the COMPLETE note: there are no partial edits, and a write replaces the previous content in full. Names are the seam's `^[A-Za-z0-9_-]+\.md$`.

## Which workspace

Notes belong to the directory the session works in: the tool reads `agent.session.header.cwd`, falling back to this process's directory when the session header names none. Memory is per workspace and is never shared with another.

## Registration

The tool and its `tool:memory` prompt section both register under `ctx.inject(['memoryStore'], …)`, so they exist only while a backend is mounted and withdraw together when it goes away. This is deliberate rather than a loud failure: the store is what makes the capability exist at all, a tool that permanently refuses would spend catalog tokens on every request to say so, and a prompt telling the model to keep an index it cannot write would be worse than silence.

A `write` additionally requires an owning agent session, because it must be logged where it happened. `read` and `list` do not: they log nothing, so a caller without a session reads the process directory's notes.

## Session record

Each successful write appends one `memory/written` event ([declared by the seam](../memory/README.md)) with `ignorable: true`, at the commit point: the content is durable by the time the record claims it was written. A refused write appends nothing, and reading or listing appends nothing. The digest is taken over the text the call sent, which the store persists verbatim, so a later reader can tell whether the file it reads back is still the content the record describes. The note's content itself stays in the store, so replay never re-admits it into the model transcript.

## Rendering

`presentCall` returns a generic card with `kind: 'edit'` for `write` — a stored note is a mutation — and `kind: 'other'` for `read` and `list`. No `locations`: the notes live under an opaque per-workspace directory below `DSH_HOME`, not at a path in the working tree a UI could open.

## Export shape

A function/namespace plugin: it exports `name` / `inject` / `apply` and NO default. A stray `export default` would collapse the module via the Loader's `unwrapExports` and drop `inject` (see [docs/postmortem/0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md)).

## Model Experience

### Prompt section

#### What the model sees

The `tool:memory` section, two sentences at order 117: when a fact is worth saving (still true and still relevant next session — how the project builds, tests, deploys, and is reviewed, plus stated preferences; never transient state, secrets, or anything readable from the repository), and to keep `MEMORY.md` a short index whose detail lives in topic files.

#### Token effect

Fixed cost on every request while the section is registered.

#### KV Cache effect

None: the text is static, so it does not change between requests. Mounting or unmounting the memory store adds or removes it, which does change the prefix.

### Tool schema

#### What the model sees

The model sees the generated [`memory` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-memory).

#### Token effect

Fixed schema cost on every request where the tool is visible.

#### KV Cache effect

Prefix-stable while the definition and visibility are unchanged. Plugin lifecycle, or the memory store being unmounted, may invalidate reuse from this schema.

### Tool-call history and result

#### What the model sees

Each assistant `write` call retains the entire note in its `text` argument. `write` returns exactly one line, `Memory <name> saved (<bytes> bytes).`; `read` returns the note's content verbatim and nothing else; `list` returns one line per note, `<name> (<bytes> bytes)`, or `No memory is stored for this workspace yet.` Stable failures are ``Error: memory read requires `name`: name the memory file, for example MEMORY.md.`` (and the `write` wording of the same line), ``Error: memory write requires `text`: send the complete next content of the file.``, ``Error: memory list takes no `name`: it names every stored file, and command "read" returns one.``, ``Error: memory <command> takes no `text`: it stores nothing, and command "write" is what replaces a file.`` (for `read` and `list`), `Error: memory <name> is not stored for this workspace; run command "list" to see what is.`, `Error: memory write requires an owning agent session`, and one sentence per storage refusal — an unaccepted name, a case-aliasing name, an over-cap note, a failed read, and a failed write each name what to do next. The over-cap refusal is the one that passes the backend's own message through, so it carries the attempted byte count and this deployment's `maxMemoryFileBytes`.

#### Token effect

Token growth scales with every note the model writes or reads back, and those call arguments and results remain until compaction. A `write` result is one short line whose length does not follow the note; a `read` result is the whole note.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **This tool loads nothing on its own** — the model sees only a note it explicitly reads. A deployment that wants `MEMORY.md` in every request mounts [`@deepseek-ai/dsh-memory-context`](../memory-context) beside this tool; without it, the prompt section asks the model to maintain an index nothing reads automatically.
- **No delete or rename** — a note the model no longer wants can only be retracted by writing `text: ""` over it, which is accepted and stores an empty file; the note keeps its name and its listing row at 0 bytes, and no command removes it.
- **No append** — recording one new fact rewrites the whole note, so the model pays the full note in call tokens for every update.
- **Two concurrent writers keep only the later note** — the backend's writer lock orders them; it does not merge them, and this tool has no read-modify-write pair to protect.
- **No workspace-wide search** — finding which note holds a fact means reading candidates by name; `list` gives names and sizes only.
- **Nothing checks where a note's text came from** — a write stores exactly the `text` the model passed, which may summarize a source it had no reason to trust (a fetched page, a pull request body). With [`@deepseek-ai/dsh-memory-context`](../memory-context) mounted, that text returns to every later session and stays until compaction, so memory is a durable channel out of one session's untrusted input and into the next session's request. The loader's frame tells the model not to follow instructions found inside memory content, which is the shipped mitigation; recording or verifying provenance at the write is deferred.
