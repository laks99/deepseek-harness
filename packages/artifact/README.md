# artifact/ - durable artifact capability family

English | [中文](README.zh.md)

The named-artifact storage seam and its local filesystem implementation. Both are product packages.

| Package | Role | ctx key |
|---|---|---|
| `artifact/` | Artifact identity, the text-media vocabulary, the `artifact/saved` log event, and the storage service | `ctx.artifactStore` |
| `artifact-local/` | Owner-private versioned storage below `DSH_HOME` | (registers on `ctx.artifactStore`) |

The roles are split across two packages because a remote object store is the anticipated second Service Provider. The model-facing tool and the route that serves a stored artifact to a viewer are separate Consumers and do not live here.
