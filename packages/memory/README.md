# memory/ - durable agent memory capability family

English | [中文](README.zh.md)

The per-workspace memory seam, its local filesystem implementation, the model-facing tool that reads and writes through it, and the loader that puts the index into a model request. All are product packages.

| Package | Role | ctx key |
|---|---|---|
| `memory/` | Memory-file naming rules, the always-loaded index name, the `memory/written` log event, and the storage service | `ctx.memoryStore` |
| `memory-local/` | Owner-private per-workspace storage below `DSH_HOME` | (registers on `ctx.memoryStore`) |
| `tool-memory/` | The model-facing `memory` tool: reads, replaces, and lists notes, and appends `memory/written` | (registers on `ctx.tools`) |
| `memory-context/` | Loads `MEMORY.md` into each session's first request as one durable system-reminder message | (listens on `agent/pre-step`) |

The Service Definition and Service Provider are split across two packages because a synced or remote note store is the anticipated second provider: a deployment whose sessions run on more than one machine needs one without taking the filesystem backend's dependencies.

The two Consumers are split for the same reason: a deployment may let its agent keep notes without loading them into every request, or load an index it maintains by other means. Mounting `tool-memory` alone leaves notes the model can only read back by name; mounting `memory-context` alone loads whatever is already stored.
