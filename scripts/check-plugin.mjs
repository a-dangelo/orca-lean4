import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const orcaBin = process.env.ORCA_CLI_COMMAND || 'orca'

const errors = []
const warnings = []

// 1. Run `orca plugin validate . --json`
const validate = spawnSync(orcaBin, ['plugin', 'validate', '.', '--json'], {
  cwd: repoRoot,
  encoding: 'utf8'
})
if (validate.status !== 0) {
  errors.push(`orca plugin validate failed:\n${validate.stdout}\n${validate.stderr}`)
} else {
  const parsed = JSON.parse(validate.stdout)
  if (!parsed.ok || !parsed.result?.valid) {
    errors.push(`orca plugin validate reported invalid manifest: ${JSON.stringify(parsed)}`)
  }
}

// 2. Run `orca plugin inspect` on a clean copy (excluding sbx symlinks & ignored dev/build dirs)
const excludeNames = new Set([
  '.git',
  '.orca',
  'node_modules',
  '.planning',
  '.scratch',
  '.lake',
  '.beam',
  '.sbx',
  '.ada',
  '.formalising'
])
const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-lean4-inspect-'))
let inspectSummary = null
try {
  cpSync(repoRoot, tmpDir, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src)
      return !excludeNames.has(base)
    }
  })
  const inspect = spawnSync(orcaBin, ['plugin', 'inspect', tmpDir, '--json'], {
    cwd: repoRoot,
    encoding: 'utf8'
  })
  if (inspect.status !== 0) {
    errors.push(`orca plugin inspect failed:\n${inspect.stdout}\n${inspect.stderr}`)
  } else {
    inspectSummary = JSON.parse(inspect.stdout)
    if (!inspectSummary.ok || !inspectSummary.result?.valid) {
      errors.push(`orca plugin inspect invalid: ${JSON.stringify(inspectSummary)}`)
    }
  }
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}

// 3. Static checks mirroring `orca plugin check`
const manifest = JSON.parse(readFileSync(path.join(repoRoot, 'orca-plugin.json'), 'utf8'))

if (manifest.main) {
  const mainPath = path.join(repoRoot, manifest.main)
  if (!existsSync(mainPath)) {
    errors.push(`Missing worker main entry: ${manifest.main}`)
  } else {
    const src = readFileSync(mainPath, 'utf8')
    if (!/export\s+default\s+(?:async\s+)?function\s+activate\b/.test(src)) {
      errors.push(`Worker ${manifest.main} must export default function activate(orca)`)
    }
    if (!/export\s+(?:async\s+)?function\s+deactivate\b/.test(src)) {
      warnings.push(`Worker ${manifest.main} does not export deactivate()`)
    }
  }
}

for (const editor of manifest.contributes?.customEditors ?? []) {
  const entryPath = path.join(repoRoot, editor.entry)
  if (!existsSync(entryPath)) {
    errors.push(`Missing custom editor entry: ${editor.entry}`)
    continue
  }
  if (editor.entry.endsWith('.html')) {
    const html = readFileSync(entryPath, 'utf8')
    const refs = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)].map((m) => m[1])
    for (const ref of refs) {
      if (/^https?:\/\//i.test(ref)) {
        errors.push(`Custom editor HTML references external network URL: ${ref}`)
        continue
      }
      const resolved = path.resolve(path.dirname(entryPath), ref)
      if (!existsSync(resolved)) {
        errors.push(`Custom editor HTML references missing file: ${ref}`)
      }
    }
  }
}

const bundlePath = path.join(repoRoot, 'editor', 'bundle.js')
if (existsSync(bundlePath)) {
  const bundleStat = statSync(bundlePath)
  if (bundleStat.size > 16 * 1024 * 1024) {
    errors.push(`editor/bundle.js exceeds 16 MiB (${bundleStat.size} bytes)`)
  }
  const bundleCode = readFileSync(bundlePath, 'utf8')
  if (/\beval\s*\(/.test(bundleCode) || /\bnew\s+Function\s*\(/.test(bundleCode)) {
    errors.push('editor/bundle.js contains eval or new Function')
  }
  if (/node_modules\//.test(bundleCode)) {
    errors.push('editor/bundle.js references node_modules/')
  }
}

async function walkFiles(dir, files = []) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (excludeNames.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await walkFiles(full, files)
    } else if (entry.isFile()) {
      files.push(full)
    }
  }
  return files
}

const allFiles = await walkFiles(repoRoot)
let totalBytes = 0
for (const file of allFiles) {
  const st = statSync(file)
  totalBytes += st.size
  if (/\.tsx?$/.test(file) && st.size > 1024 * 1024) {
    errors.push(`TypeScript file exceeds 1 MiB limit: ${path.relative(repoRoot, file)} (${st.size} bytes)`)
  }
}
if (allFiles.length > 2000) {
  errors.push(`Plugin exceeds 2,000-file limit (${allFiles.length} files)`)
}
if (totalBytes > 50 * 1024 * 1024) {
  errors.push(`Plugin exceeds 50 MiB limit (${totalBytes} bytes)`)
}

const report = {
  ok: errors.length === 0,
  fileCount: allFiles.length,
  totalBytes,
  bundleBytes: existsSync(bundlePath) ? statSync(bundlePath).size : 0,
  inspectFileCount: inspectSummary?.result?.fileCount ?? null,
  inspectTotalBytes: inspectSummary?.result?.totalBytes ?? null,
  warnings,
  errors
}

console.log(JSON.stringify(report, null, 2))
if (errors.length > 0) {
  process.exit(1)
}
