# artifact/ - durable artifact capability family

English | [中文](README.zh.md)

The named-artifact storage seam, its local filesystem implementation, and the model-facing tool that publishes through it. All are product packages.

| Package | Role | ctx key |
|---|---|---|
| `artifact/` | Artifact identity, the text-media vocabulary, the `artifact/saved` log event, and the storage service | `ctx.artifactStore` |
| `artifact-local/` | Owner-private versioned storage below `DSH_HOME` | (registers on `ctx.artifactStore`) |
| `tool-artifact/` | The model-facing `artifact` tool: publishes one version and appends `artifact/saved` | (registers on `ctx.tools`) |

The Service Definition and Service Provider are split across two packages because a remote object store is the anticipated second provider. The route that serves a stored artifact to a viewer is the other Consumer and lives with the API gateway ([`host/apiproxy`](../host/apiproxy)), because serving is a transport concern rather than an artifact one.
