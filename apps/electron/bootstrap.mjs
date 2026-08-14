// Electron's main process cannot execute TypeScript directly, and Electron's
// CLI does not reliably forward Node loader flags (`--import`) to its bundled
// Node runtime. This package.json "main" entry registers tsx's ESM loader
// hook programmatically instead — the same registration `node --import
// tsx/esm` performs via a CLI flag, done here as an in-process call — then
// loads the real entry point. Keep this file plain JavaScript: it must run
// before any TypeScript in this package is loadable.
import { register } from 'tsx/esm/api'

register()
await import('./main.ts')
