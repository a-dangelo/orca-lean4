import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const skipDirs = new Set(['node_modules', '.orca', '.git', 'dist', 'out', 'coverage', '.lake', '.beam'])
const testPattern = /\.test\.(?:tsx?|mts|jsx?|mjs)$/i

async function findTestFiles(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name.startsWith('.') || skipDirs.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await findTestFiles(full, out)
    } else if (entry.isFile() && testPattern.test(entry.name)) {
      out.push(path.relative(repoRoot, full))
    }
  }
  return out.sort()
}

const orcaBin = process.env.ORCA_CLI_COMMAND || 'orca'
const probe = spawnSync(orcaBin, ['plugin', 'test', '.', '--json'], {
  cwd: repoRoot,
  encoding: 'utf8'
})

const combinedProbe = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`
const missingDeclarativeResources =
  combinedProbe.includes('orca-test-register.mjs') && combinedProbe.includes('ERR_MODULE_NOT_FOUND')

if (!missingDeclarativeResources) {
  if (probe.stdout) process.stdout.write(probe.stdout)
  if (probe.stderr) process.stderr.write(probe.stderr)
  process.exit(probe.status ?? 1)
}

console.error(
  '[test-runner] Headless orcad omits resources/plugins/declarative/orca-test-register.mjs; running node:test with local orca/testing shim.'
)

const files = await findTestFiles(repoRoot)
if (files.length === 0) {
  console.error('No *.test.* files found')
  process.exit(1)
}

const loaderPath = path.join(repoRoot, 'scripts', 'orca-loader.mjs')
if (!existsSync(loaderPath)) {
  throw new Error(`Missing loader at ${loaderPath}`)
}

const run = spawnSync(
  process.execPath,
  ['--test', '--import', loaderPath, ...files],
  {
    cwd: repoRoot,
    stdio: 'inherit'
  }
)

process.exit(run.status ?? 1)
