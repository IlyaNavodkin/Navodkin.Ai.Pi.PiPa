// Bundle the public SDK registry exports without loading the CLI, UI and agent loop.
// Keep native and third-party integrations external, as in the regular SDK worker.
import { rolldown } from 'rolldown'
import { isAbsolute } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const dir = 'dist/packages/pi-worker/src/catalog'
const sdk = '@earendil-works/pi-coding-agent'
const bundle = await rolldown({
  input: 'catalog',
  platform: 'node',
  external: id => id !== 'catalog' && !id.startsWith('@earendil-works/') &&
    !id.startsWith('typebox') && !id.startsWith('.') && !isAbsolute(id),
  treeshake: { moduleSideEffects: false },
  plugins: [{
    name: 'registry-exports',
    resolveId(id) { if (id === 'catalog') return id },
    load(id) {
      if (id === 'catalog') return 'export { ModelRuntime } from "@earendil-works/pi-coding-agent"; export { getSupportedThinkingLevels } from "@earendil-works/pi-ai"'
    },
  }],
})
try {
  await mkdir(dir, {recursive:true})
  await bundle.write({dir,format:'esm',entryFileNames:'catalog.mjs',chunkFileNames:'[name]-[hash].mjs'})
  const {name,version,piConfig} = createRequire(import.meta.url)('../node_modules/'+sdk+'/package.json')
  await writeFile(dir+'/package.json',JSON.stringify({name,version,piConfig,private:true}))
} finally { await bundle.close() }
