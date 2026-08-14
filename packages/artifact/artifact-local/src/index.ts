/**
 * `LocalArtifactStore`: the host-filesystem implementation of the
 * `@deepseek-ai/dsh-artifact` storage seam. Keeps each artifact's versions in
 * an owner-private directory below `DSH_HOME` and publishes every version
 * through a staged write and rename (see `./store.ts`).
 *
 * @module @deepseek-ai/dsh-artifact-local
 */

import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ArtifactStore } from '@deepseek-ai/dsh-artifact'
import type { ArtifactId, ArtifactRecord, SaveArtifact, StoredArtifact } from '@deepseek-ai/dsh-artifact'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { listArtifactFiles, readArtifactFile, saveArtifactFile } from './store.ts'

export { listArtifactFiles, readArtifactFile, saveArtifactFile } from './store.ts'

/** Default maximum UTF-8 bytes accepted for one artifact version. */
export const DEFAULT_MAX_ARTIFACT_BYTES = 4 * 1024 * 1024

/** Local artifact backend configuration. */
export interface Config {
  /** Explicit harness home; omitted follows `DSH_HOME`, then `~/.dsh`. */
  dshHome?: string
  /** Maximum UTF-8 bytes accepted for one artifact version's text. */
  maxArtifactBytes?: number
}

/**
 * Versioned local artifact backend. Every artifact owns one 0700 directory
 * below `<DSH_HOME>/artifacts/v1`, holding one 0600 file per version plus the
 * published record; a predictable world-readable location would let other
 * local users read a deliverable or plant a symlink in the staging area.
 */
export class LocalArtifactStore extends ArtifactStore {
  static Config: z<Config> = z.object({
    dshHome: z.string(),
    maxArtifactBytes: z.number().step(1).min(1).default(DEFAULT_MAX_ARTIFACT_BYTES),
  })

  /** Absolute versioned storage root. */
  readonly root: string

  /** Resolved cap on one version's UTF-8 byte length. */
  readonly maxArtifactBytes: number

  /**
   * @param ctx - Cordis context that owns the service.
   * @param config - harness home and the artifact size cap.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx)
    this.root = resolve(join(resolveDshHome(config.dshHome), 'artifacts', 'v1'))
    this.maxArtifactBytes = config.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES
  }

  async save(input: SaveArtifact): Promise<ArtifactRecord> {
    return saveArtifactFile(this.root, input, this.maxArtifactBytes)
  }

  async read(artifactId: ArtifactId): Promise<StoredArtifact> {
    return readArtifactFile(this.root, artifactId)
  }

  async list(): Promise<ArtifactRecord[]> {
    return listArtifactFiles(this.root)
  }
}

export default LocalArtifactStore
