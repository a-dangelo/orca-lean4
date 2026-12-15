import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const orcaBin = process.env.ORCA_CLI_COMMAND || 'orca'

if (!existsSync(path.join(repoRoot, '.orca', 'types', 'tsconfig.json'))) {
  spawnSync(orcaBin, ['plugin', 'types', '.', '--json'], {
    cwd: repoRoot,
    stdio: 'ignore'
  })
}

if (!existsSync(path.join(repoRoot, '.orca', 'types', 'tsconfig.json'))) {
  console.error(
    'Missing .orca/types/tsconfig.json. Run `orca plugin types .` on Orca desktop (or populate .orca/types for headless sbx).'
  )
  process.exit(1)
}

const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc')
const res = spawnSync(tscBin, ['--noEmit'], {
  cwd: repoRoot,
  stdio: 'inherit'
})
process.exit(res.status ?? 1)
