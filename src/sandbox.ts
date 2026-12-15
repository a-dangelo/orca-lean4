import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { leanToolEnv } from './env'
import type { LeanExternalPeekResult, LeanSandboxInfo } from './protocol'

// Docker-style `sbx` sandboxes. Files under a sandbox are agent-controlled, so the host must never run
// Lean tooling on them; everything inside a sandbox runs through `sbx exec` on a running sandbox only.

export interface SandboxMount {
  hostPath: string
  containerPath: string
  readOnly: boolean
}

export interface SandboxInstance {
  name: string
  id?: string
  status: string
  mounts: SandboxMount[]
  workspaces: string[]
}

export interface SandboxMatch {
  name: string
  hostMount: string
  containerMount: string
  /** The matched host path, mapped into the sandbox. */
  containerPath: string
}

export interface DiscoveredSandboxWorkspace {
  id: string
  hostId: string
  name: string
  kind: 'folder' | 'worktree'
  path: string
  root: string
  branch: null
  sandbox: LeanSandboxInfo
}

const ignoredMountSegments = new Set(['.formalising', '.ada', '.planning', '.scratch', '.claude', '.git'])
const ignoredMountPath = (mountPath: string) => mountPath.split('/').some(segment => ignoredMountSegments.has(segment))
const projectMarkers = new Set(['lakefile.toml', 'lakefile.lean', 'lean-toolchain'])

async function hasWorkspaceMarker(directory: string): Promise<boolean> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  return entries.some(entry => (entry.isFile() && projectMarkers.has(entry.name)) ||
    (entry.name === '.git' && (entry.isDirectory() || entry.isFile())))
}

async function* worktreeRoots(directory: string, depth = 1): AsyncGenerator<string> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const root = path.join(directory, entry.name)
    if (await hasWorkspaceMarker(root)) yield root
    else if (depth < 2) yield* worktreeRoots(root, depth + 1)
  }
}

export type SbxExecRunner = (
  args: readonly string[],
  options?: { timeoutMs?: number }
) => Promise<{ stdout: string; stderr?: string }>

const listTtlMs = 7_500
const commandTtlMs = 30_000
const containerPathPrefix = 'PATH="$HOME/.local/bin:$HOME/.elan/bin:$PATH"'
const mountFlags = new Set([
  'ro', 'rw', 'z', 'Z', 'cached', 'delegated', 'consistent', 'nocopy',
  'shared', 'slave', 'private', 'rshared', 'rslave', 'rprivate'
])
// Sandbox names become `sbx` arguments, so a leading '-' must never reach it.
const sandboxNameRe = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

export function isLocalHostId(hostId: string | null | undefined): boolean {
  return hostId === 'local' || hostId === null || hostId === undefined
}

export function isPathInsideSbx(filePath: string): boolean {
  return filePath.split(/[\\/]/).includes('.sbx')
}

export function requiresSandbox(hostId: string | null | undefined, filePath: string): boolean {
  return !isLocalHostId(hostId) || isPathInsideSbx(filePath)
}

function cleanAbsolute(value: string): string | null {
  if (!value.startsWith('/') || value.includes('\0')) return null
  const normalized = path.posix.normalize(value)
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

/** Parses `hostPath:containerPath[:flags]`. Paths may contain ':'; an unresolvable split is rejected. */
export function parseMountSpec(spec: string): SandboxMount | null {
  if (typeof spec !== 'string' || spec.includes('\0')) return null
  let rest = spec
  let flags: string[] = []
  const lastColon = spec.lastIndexOf(':')
  const tail = lastColon >= 0 ? spec.slice(lastColon + 1).split(',') : []
  if (tail.length && tail.every((flag) => mountFlags.has(flag))) {
    flags = tail
    rest = spec.slice(0, lastColon)
  } else if (tail.includes('ro')) {
    return null // unknown flags next to `ro`: never risk reading a read-only mount as writable
  }
  // Every ':/' is a possible separator. Identical mounts split symmetrically; otherwise require one choice.
  const splits: Array<[string, string]> = []
  for (let i = rest.indexOf(':/'); i >= 0; i = rest.indexOf(':/', i + 1)) {
    splits.push([rest.slice(0, i), rest.slice(i + 1)])
  }
  const chosen = splits.find(([host, container]) => host === container) ?? (splits.length === 1 ? splits[0] : null)
  if (!chosen) return null
  const hostPath = cleanAbsolute(chosen[0])
  const containerPath = cleanAbsolute(chosen[1])
  if (!hostPath || !containerPath) return null
  return { hostPath, containerPath, readOnly: flags.includes('ro') }
}

export function parseSbxListJson(raw: string): SandboxInstance[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { sandboxes?: unknown }).sandboxes)
      ? (parsed as { sandboxes: unknown[] }).sandboxes
      : null
  if (!items) return []
  const sandboxes: SandboxInstance[] = []
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue
    const { name, id, status, mounts, workspaces } = entry as Record<string, unknown>
    if (typeof name !== 'string' || !sandboxNameRe.test(name) || typeof status !== 'string') continue
    sandboxes.push({
      name,
      ...(typeof id === 'string' ? { id } : {}),
      status,
      mounts: Array.isArray(mounts)
        ? mounts.flatMap((spec) => {
          const mount = typeof spec === 'string' ? parseMountSpec(spec) : null
          return mount ? [mount] : []
        })
        : [],
      workspaces: Array.isArray(workspaces)
        ? workspaces.filter((item): item is string => typeof item === 'string')
        : []
    })
  }
  return sandboxes
}

function remap(filePath: string, from: string, to: string): string | null {
  if (!filePath.startsWith('/') || filePath.includes('\0')) return null
  const relative = path.posix.relative(from, filePath)
  if (relative === '') return path.posix.normalize(to)
  if (relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) return null
  return path.posix.join(to, relative)
}

export function hostPathToContainerPath(hostPath: string, hostMount: string, containerMount: string): string | null {
  return remap(hostPath, hostMount, containerMount)
}

export function containerPathToHostPath(containerPath: string, hostMount: string, containerMount: string): string | null {
  return remap(containerPath, containerMount, hostMount)
}

function fileUriPath(uri: string): string | null {
  try {
    const url = new URL(uri)
    return url.protocol === 'file:' && !url.hostname ? fileURLToPath(url) : null
  } catch {
    return null
  }
}

/** Maps a host file URI into the sandbox; URIs outside the mount are returned unchanged. */
export function hostUriToContainerUri(
  hostUri: string,
  sandbox: Pick<LeanSandboxInfo, 'hostMount' | 'containerMount'>
): string {
  const filePath = fileUriPath(hostUri)
  const mapped = filePath && hostPathToContainerPath(filePath, sandbox.hostMount, sandbox.containerMount)
  return mapped ? pathToFileURL(mapped).href : hostUri
}

export function containerUriToHostUri(
  containerUri: string,
  sandbox: Pick<LeanSandboxInfo, 'hostMount' | 'containerMount'>
): string | null {
  const filePath = fileUriPath(containerUri)
  const mapped = filePath && containerPathToHostPath(filePath, sandbox.hostMount, sandbox.containerMount)
  return mapped ? pathToFileURL(mapped).href : null
}

function sbxArgs(sandboxName: string, containerWorkdir: string, script: string, rest: readonly string[]): string[] {
  if (!sandboxNameRe.test(sandboxName)) throw new Error(`Invalid sandbox name: ${JSON.stringify(sandboxName)}`)
  if (!containerWorkdir || containerWorkdir.includes('\0')) throw new Error('Invalid sandbox working directory')
  if (!rest.length || !rest[0] || rest.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new Error('Invalid sandbox command')
  }
  // No -t: stdio carries LSP and JSON. Paths and user strings only ever travel as positional "$@".
  return ['exec', '-i', '-w', containerWorkdir, sandboxName, 'sh', '-c', script, '--', ...rest]
}

export function buildSbxExecArgs(
  sandboxName: string,
  containerWorkdir: string,
  command: string,
  args: readonly string[] = []
): string[] {
  return sbxArgs(sandboxName, containerWorkdir, `${containerPathPrefix} exec "$@"`, [command, ...args])
}

/**
 * Walks up from the file's directory to `workspaceRoot` (inclusive) for a Lake project marker.
 * Dependency files under `.lake/` start walking immediately above the first `.lake` segment so
 * opening `.lake/packages/<pkg>/...` reuses the owning project's Lake root instead of spawning
 * a separate server inside the dependency manifest.
 */
export function findLeanProjectRoot(filePath: string, workspaceRoot: string): string {
  const root = path.resolve(workspaceRoot)
  let directory = path.dirname(path.resolve(filePath))
  const relative = path.relative(root, directory)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return root
  const segments = relative ? relative.split(path.sep) : []
  const lakeIdx = segments.indexOf('.lake')
  if (lakeIdx >= 0) {
    directory = lakeIdx === 0 ? root : path.join(root, ...segments.slice(0, lakeIdx))
  }
  for (;;) {
    if (['lakefile.toml', 'lakefile.lean', 'lean-toolchain'].some((name) => existsSync(path.join(directory, name)))) {
      return directory
    }
    if (directory === root) return root
    const parent = path.dirname(directory)
    if (parent === directory) return root
    directory = parent
  }
}

const defaultExecSbx: SbxExecRunner = (args, options) => new Promise((resolve, reject) => {
  const child = execFile('sbx', [...args], {
    env: leanToolEnv(),
    timeout: options?.timeoutMs ?? 3_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8'
  }, (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr })))
  // `-i` forwards stdin; nothing is sent, so close it.
  child.stdin?.end()
})

// Runs inside the sandbox with `node -e`; mirrors readExternalFile's read-only, capped peek.
const readScript = String.raw`
const fs = require('fs')
const [file, lineArg, contextArg, expected] = process.argv.slice(1)
const real = fs.realpathSync(file)
if (!/\.lean$/i.test(real) || (expected && real !== expected)) process.exit(2)
const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
const info = fs.fstatSync(fd)
if (!info.isFile()) process.exit(2)
const limit = 2 * 1024 * 1024
const bytes = Buffer.alloc(Math.min(info.size, limit) + 1)
let total = 0
while (total < bytes.length) {
  const read = fs.readSync(fd, bytes, total, bytes.length - total, total)
  if (!read) break
  total += read
}
const capped = total > limit
const lines = bytes.subarray(0, Math.min(total, limit)).toString('utf8').split(/\r?\n/)
if (capped) lines.pop()
const line = Number(lineArg)
const context = Math.min(200, Number(contextArg))
if (capped && line >= lines.length) process.exit(2)
const target = Math.min(line, lines.length - 1)
const startLine = Math.max(0, target - context)
const endLine = Math.min(lines.length - 1, target + context)
const selected = lines.slice(startLine, endLine + 1)
process.stdout.write(JSON.stringify({
  filePath: real, line: target, startLine, endLine, lines: selected.map((text) => text.slice(0, 2048)),
  truncated: capped || startLine > 0 || endLine + 1 < lines.length || selected.some((text) => text.length > 2048)
}))
`

// The sandbox is untrusted: accept only output a faithful run of readScript could produce.
function parsePeek(stdout: string, expectedCanonicalPath?: string): LeanExternalPeekResult | null {
  const out = JSON.parse(stdout) as Record<string, unknown>
  const { filePath, line, startLine, endLine, lines, truncated } = out ?? {}
  if (typeof filePath !== 'string' || cleanAbsolute(filePath) !== filePath || !/\.lean$/i.test(filePath)) return null
  if (expectedCanonicalPath && filePath !== expectedCanonicalPath) return null
  if (typeof line !== 'number' || typeof startLine !== 'number' || typeof endLine !== 'number') return null
  if (![line, startLine, endLine].every(Number.isSafeInteger) || typeof truncated !== 'boolean') return null
  if (startLine < 0 || startLine > line || line > endLine || endLine - startLine > 400) return null
  if (!Array.isArray(lines) || lines.length !== endLine - startLine + 1) return null
  if (!lines.every((text) => typeof text === 'string' && text.length <= 2048)) return null
  return {
    // Container namespace: a sandbox file need not exist on the host.
    uri: pathToFileURL(filePath).href, filePath, displayName: path.posix.basename(filePath),
    line, character: 0, startLine, endLine, lines: lines as string[], truncated
  }
}

export class SandboxResolver {
  private readonly execSbx: SbxExecRunner
  private listCache?: { at: number; all: Promise<SandboxInstance[]>; running: Promise<SandboxInstance[]> }
  private readonly commandCache = new Map<string, { at: number; value: Promise<boolean> }>()

  constructor(options: { execSbx?: SbxExecRunner } = {}) {
    this.execSbx = options.execSbx ?? defaultExecSbx
  }

  private getListCache(forceRefresh = false) {
    if (!forceRefresh && this.listCache && Date.now() - this.listCache.at < listTtlMs) return this.listCache
    const entry: { at: number; all: Promise<SandboxInstance[]>; running: Promise<SandboxInstance[]> } = {
      at: Date.now(),
      all: Promise.resolve([]),
      running: Promise.resolve([])
    }
    entry.all = this.execSbx(['ls', '--json'], { timeoutMs: 10_000 })
      .then(({ stdout }) => parseSbxListJson(stdout))
      .catch(() => {
        if (this.listCache === entry) this.listCache = undefined
        return []
      })
    entry.running = entry.all.then((items) => items.filter((sandbox) => sandbox.status === 'running'))
    this.listCache = entry
    return entry
  }

  private listAll(forceRefresh = false): Promise<SandboxInstance[]> {
    return this.getListCache(forceRefresh).all
  }

  /** Running sandboxes only; a missing or failing `sbx` yields none. */
  listRunning(forceRefresh = false): Promise<SandboxInstance[]> {
    return this.getListCache(forceRefresh).running
  }

  async discoverWorkspaces(forceRefresh = false): Promise<DiscoveredSandboxWorkspace[]> {
    const workspaces: DiscoveredSandboxWorkspace[] = []
    const seenRoots = new Set<string>()
    const seenIds = new Set<string>()
    for (const { name, mounts } of await this.listRunning(forceRefresh)) {
      const resolvedMounts = await Promise.all(mounts.map(async (mount) => {
        const hostMount = await realpath(mount.hostPath).catch(() => null)
        const isDir = hostMount !== null && Boolean((await stat(hostMount).catch(() => null))?.isDirectory())
        return { mount, hostMount, isDir }
      }))
      // Validate each discovered root against the sandbox's complete mount table (including read-only
      // mounts) so a nested mount shadowing it inside the container never leaks or duplicates an ID.
      const unshadowed = (root: string, containerRoot: string): boolean => {
        let deepest: (typeof resolvedMounts)[number] | null = null
        for (const entry of resolvedMounts) {
          const mapped = containerPathToHostPath(
            containerRoot,
            entry.hostMount ?? path.resolve(entry.mount.hostPath),
            entry.mount.containerPath
          )
          if (mapped === null) continue
          if (!deepest || entry.mount.containerPath.length >= deepest.mount.containerPath.length) {
            deepest = entry
          }
        }
        if (!deepest || deepest.mount.readOnly || !deepest.hostMount) return false
        return containerPathToHostPath(containerRoot, deepest.hostMount, deepest.mount.containerPath) === root
      }
      // Visit deepest writable host mounts first so nested mounts agree with `matchHostPath`.
      const writable = resolvedMounts
        .filter((entry): entry is { mount: SandboxMount; hostMount: string; isDir: true } =>
          !entry.mount.readOnly && entry.isDir && entry.hostMount !== null &&
          !ignoredMountPath(entry.mount.hostPath) && !ignoredMountPath(entry.mount.containerPath) && !ignoredMountPath(entry.hostMount))
        .sort((a, b) => b.hostMount.length - a.hostMount.length)
      for (const { mount, hostMount } of writable) {
        const containerMount = mount.containerPath
        const addRoot = (root: string, kind: 'folder' | 'worktree') => {
          const containerRoot = hostPathToContainerPath(root, hostMount, containerMount)
          if (containerRoot === null || !unshadowed(root, containerRoot)) return
          const rootKey = JSON.stringify([name, root])
          const id = `sbx:${name}:${containerRoot}`
          if (seenRoots.has(rootKey) || seenIds.has(id)) return
          seenRoots.add(rootKey)
          seenIds.add(id)
          const basename = path.basename(root)
          workspaces.push({
            id, hostId: `sbx:${name}`,
            name: kind === 'worktree' ? `${name}/${basename}` : `${name} (${basename})`,
            kind, path: root, root, branch: null,
            sandbox: { name, hostMount, containerMount, containerRoot }
          })
        }
        const sbxDir = path.basename(path.dirname(hostMount)) === '.sbx'
        if (path.basename(hostMount) === 'worktrees' && !await hasWorkspaceMarker(hostMount)) {
          for await (const root of worktreeRoots(hostMount)) addRoot(root, 'worktree')
        } else if ((sbxDir && path.basename(hostMount) === 'repo') || await hasWorkspaceMarker(hostMount)) {
          addRoot(hostMount, 'folder')
        }
      }
    }
    const withMtime = await Promise.all(workspaces.map(async (workspace) => ({
      workspace,
      mtimeMs: workspace.kind === 'worktree'
        ? (await stat(workspace.root).catch(() => null))?.mtimeMs ?? 0
        : Number.MAX_SAFE_INTEGER
    })))
    withMtime.sort((a, b) =>
      Number(a.workspace.kind === 'worktree') - Number(b.workspace.kind === 'worktree') ||
      b.mtimeMs - a.mtimeMs ||
      a.workspace.name.localeCompare(b.workspace.name)
    )
    return withMtime.map((entry) => entry.workspace)
  }

  invalidateCache(): void {
    this.listCache = undefined
    this.commandCache.clear()
  }

  async isSandboxRunning(sandboxName: string, forceRefresh = false): Promise<boolean> {
    return (await this.listRunning(forceRefresh)).some((sandbox) => sandbox.name === sandboxName)
  }

  /** The deepest writable mount of a running sandbox that contains the canonical host path. */
  async matchHostPath(
    canonicalHostPath: string,
    forceRefresh = false,
    preferredHostId?: string | null
  ): Promise<SandboxMatch | null> {
    const all = await this.listAll(forceRefresh)
    const hint = preferredHostId && !isLocalHostId(preferredHostId)
      ? preferredHostId.replace(/^(?:runtime|sandbox|sbx):/, '')
      : undefined
    const explicit = hint
      ? all.find((s) => s.name === hint || s.id === hint || s.name === preferredHostId || s.id === preferredHostId)
      : undefined
    // If hostId names a specific sandbox, never silently fall over to another sandbox (even if
    // the named sandbox is stopped or another sandbox has a deeper mount).
    if (explicit) {
      if (explicit.status !== 'running') return null
      let bestExplicit: SandboxMatch | null = null
      for (const mount of explicit.mounts) {
        if (mount.readOnly) continue
        const hostMount = await realpath(mount.hostPath).catch(() => path.resolve(mount.hostPath))
        const containerPath = hostPathToContainerPath(canonicalHostPath, hostMount, mount.containerPath)
        if (containerPath === null || (bestExplicit && bestExplicit.hostMount.length >= hostMount.length)) continue
        bestExplicit = { name: explicit.name, hostMount, containerMount: mount.containerPath, containerPath }
      }
      return bestExplicit
    }
    const running = all.filter((sandbox) => sandbox.status === 'running')
    const hostScore = (sandbox: SandboxInstance): number =>
      sandbox.workspaces.some((ws) => hostPathToContainerPath(canonicalHostPath, path.resolve(ws), path.resolve(ws)) !== null) ? 1 : 0
    let best: { match: SandboxMatch; score: number } | null = null
    for (const sandbox of running) {
      const score = hostScore(sandbox)
      for (const mount of sandbox.mounts) {
        if (mount.readOnly) continue
        const hostMount = await realpath(mount.hostPath).catch(() => path.resolve(mount.hostPath))
        const containerPath = hostPathToContainerPath(canonicalHostPath, hostMount, mount.containerPath)
        if (containerPath === null) continue
        if (
          best &&
          (best.match.hostMount.length > hostMount.length ||
            (best.match.hostMount.length === hostMount.length && best.score >= score))
        ) {
          continue
        }
        best = {
          match: { name: sandbox.name, hostMount, containerMount: mount.containerPath, containerPath },
          score
        }
      }
    }
    return best?.match ?? null
  }

  /**
   * Maps a container path inside a running sandbox through its deepest matching mount (including
   * `:ro` mounts so callers can detect when a read-only mount shadows a shallower writable mount).
   */
  async matchContainerPath(
    sandboxName: string,
    containerPath: string
  ): Promise<{ hostPath: string; hostMount: string; containerMount: string; readOnly: boolean } | null> {
    const sandbox = (await this.listRunning()).find((item) => item.name === sandboxName)
    let best: { hostPath: string; hostMount: string; containerMount: string; readOnly: boolean } | null = null
    for (const mount of sandbox?.mounts ?? []) {
      if (best && best.containerMount.length > mount.containerPath.length) continue
      if (best && best.containerMount.length === mount.containerPath.length && (!mount.readOnly || best.readOnly)) continue
      const hostMount = await realpath(mount.hostPath).catch(() => path.resolve(mount.hostPath))
      const hostPath = containerPathToHostPath(containerPath, hostMount, mount.containerPath)
      if (hostPath !== null) {
        best = { hostPath, hostMount, containerMount: mount.containerPath, readOnly: mount.readOnly }
      }
    }
    return best
  }

  async readSandboxFile(
    sandboxName: string,
    containerPath: string,
    line = 0,
    contextLines = 12,
    expectedCanonicalPath?: string
  ): Promise<LeanExternalPeekResult | null> {
    if (!cleanAbsolute(containerPath) || !Number.isSafeInteger(line) || line < 0) return null
    if (!Number.isSafeInteger(contextLines) || contextLines < 0 || expectedCanonicalPath?.includes('\0')) return null
    // `sbx exec` starts a stopped sandbox, so check fresh state right before it.
    if (!await this.isSandboxRunning(sandboxName, true)) return null
    try {
      const { stdout } = await this.execSbx(buildSbxExecArgs(sandboxName, '/', 'node', [
        '-e', readScript, containerPath, String(line), String(contextLines), expectedCanonicalPath ?? ''
      ]), { timeoutMs: 5_000 })
      return parsePeek(stdout, expectedCanonicalPath)
    } catch {
      return null
    }
  }

  async isCommandAvailable(sandboxName: string, commandName: string): Promise<boolean> {
    if (!commandName || commandName.includes('\0')) return false
    const key = JSON.stringify([sandboxName, commandName])
    const cached = this.commandCache.get(key)
    if (cached && Date.now() - cached.at < commandTtlMs) return cached.value
    if (!await this.isSandboxRunning(sandboxName, true)) return false
    const value = this.execSbx(sbxArgs(sandboxName, '/', `${containerPathPrefix} command -v "$1" >/dev/null 2>&1`, [commandName]))
      .then(() => true, () => false)
    this.commandCache.set(key, { at: Date.now(), value })
    return value
  }
}
