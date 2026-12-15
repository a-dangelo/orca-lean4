import { build } from 'esbuild'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const entryPoint = path.join(repoRoot, 'editor', 'main.ts')
const outFile = path.join(repoRoot, 'editor', 'bundle.js')

const MAX_SCRIPT_BYTES = 16 * 1024 * 1024

await build({
  entryPoints: [entryPoint],
  outfile: outFile,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  external: ['orca', 'orca/*'],
  sourcemap: false,
  minify: true,
  legalComments: 'eof',
  define: {
    'process.env.NODE_ENV': '"production"'
  }
})

const info = await stat(outFile)
if (info.size > MAX_SCRIPT_BYTES) {
  throw new Error(`editor/bundle.js exceeds 16 MiB limit (${info.size} bytes)`)
}

const code = await readFile(outFile, 'utf8')
if (/\beval\s*\(/.test(code) || /\bnew\s+Function\s*\(/.test(code)) {
  throw new Error('editor/bundle.js contains forbidden dynamic code evaluation (eval / new Function)')
}

console.log(`Built editor/bundle.js (${(info.size / 1024).toFixed(1)} KiB)`)
