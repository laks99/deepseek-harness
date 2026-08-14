# memory/ - durable agent memory capability family

English | [中文](README.zh.md)

The per-workspace memory seam, its local filesystem implementation, and the model-facing tool that reads and writes through it. All are product packages.

| Package | Role | ctx key |
|---|---|---|
| `memory/` | Memory-file naming rules, the always-loaded index name, the `memory/written` log event, and the storage service | `ctx.memoryStore` |
| `memory-local/` | Owner-private per-workspace storage below `DSH_HOME` | (registers on `ctx.memoryStore`) |
| `tool-memory/` | The model-facing `memory` tool: reads, replaces, and lists notes, and appends `memory/written` | (registers on `ctx.tools`) |

The Service Definition and Service Provider are split across two packages because a synced or remote note store is the anticipated second provider: a deployment whose sessions run on more than one machine needs one without taking the filesystem backend's dependencies.

Nothing here decides what a model reads at the start of a session. The seam stores notes and names the index; loading that index into a request is a separate Consumer's job.
