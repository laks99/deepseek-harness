import { defineConfig } from 'tsdown'

/**
 * The stream-json format module is its own entry beside the shared workspace
 * three: the runner and the command-line provider both import it, and a shared
 * module that is not an entry emits a hash-named chunk the exact `files`
 * whitelist cannot publish.
 */
export default defineConfig({
  entry: [
    'lib/types/index.js',
    'lib/types/invariant.js',
    'lib/types/startup.js',
    'lib/types/stream-json.js',
  ],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
})
