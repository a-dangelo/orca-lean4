import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Environment for child processes that run Lean tooling.
 *
 * GUI apps on macOS and Linux do not inherit the shell's PATH, so `lake`, `lean` and `lean-beam`
 * (usually in ~/.elan/bin and ~/.local/bin) would not be found. Keep the inherited entries first
 * and append the usual install locations that exist.
 */
export function leanToolEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform === 'win32') return { ...base }
  const home = os.homedir()
  const entries = (base.PATH ?? '').split(path.delimiter).filter(Boolean)
  for (const directory of [
    path.join(home, '.local', 'bin'),
    path.join(home, '.elan', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]) {
    if (entries.includes(directory)) continue
    try {
      if (statSync(directory).isDirectory()) entries.push(directory)
    } catch {
      // Missing or inaccessible install locations cannot contribute tools.
    }
  }
  return { ...base, PATH: entries.join(path.delimiter) }
}

/**
 * Environment for host `lean-beam` launches.
 *
 * Ensures `~/.local/bin` precedes `~/.elan/bin` when both exist so an `elan` proxy binary at
 * `~/.elan/bin/lean-beam` cannot shadow the standalone `lean-beam` wrapper in `~/.local/bin`.
 */
export function beamToolEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = leanToolEnv(base)
  if (process.platform === 'win32') return env
  const home = os.homedir()
  const localBin = path.join(home, '.local', 'bin')
  const elanBin = path.join(home, '.elan', 'bin')
  const entries = (env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const localIndex = entries.indexOf(localBin)
  const elanIndex = entries.indexOf(elanBin)
  if (localIndex > elanIndex && elanIndex >= 0) {
    entries.splice(localIndex, 1)
    entries.splice(elanIndex, 0, localBin)
    return { ...env, PATH: entries.join(path.delimiter) }
  }
  return env
}
