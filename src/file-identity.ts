import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { HostResult, JsonValue } from 'orca/host'
import type { OrcaWorkerApi, PluginHooks } from 'orca/worker'
import type { LeanDocumentIdentity, LeanFileCandidate, LeanPendingJump, LeanSandboxInfo } from './protocol'
import { containerUriToHostUri, isLocalHostId, isPathInsideSbx, requiresSandbox, SandboxResolver } from './sandbox'

type LocalWorkspace = HostResult<'workspace.list'>['workspaces'][number] & { root: string; sandbox?: LeanSandboxInfo }

function matchesWorkspaceId(workspace: Pick<LocalWorkspace, 'id' | 'sandbox'>, id: string | undefined): boolean {
  return id !== undefined && (workspace.id === id ||
    (workspace.sandbox !== undefined && id === `sbx:${workspace.sandbox.name}:${workspace.sandbox.containerRoot}`))
}

function workspaceById(workspaces: LocalWorkspace[], id: string | undefined): LocalWorkspace | undefined {
  return workspaces.find(workspace => matchesWorkspaceId(workspace, id))
}

interface OpenPanel {
  text: string
  version: number
  workspaceId?: string
  pinnedSandboxWorkspaceId?: string
  identity: LeanDocumentIdentity | null
}

interface PendingOpen extends LeanPendingJump {
  workspaceId: string
  relativePath: string
  filePath: string
  contentHash: string
  originUri?: string
  expiresAt: number
}

const pendingTtlMs = 15_000
const candidateLimit = 50
const ignored = new Set([
  '.git', 'node_modules', '.beam', '.orca', '.sbx', '.formalising', '.ada', '.planning', '.scratch',
  '.claude', 'target', '.venv', 'venv', '.direnv', 'dist', 'build'
])
// On-disk size of each scanned file, so a registration reads only files that could match.
const fileSizes = new WeakMap<LeanFileCandidate, number>()
const scanBudgetMs = { focused: 6_000, others: 6_000, headers: 4_000, packages: 4_000 }
const listLimit = 200
const sandboxNotRunning = 'Sandbox not running for this workspace'

function hash(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('hex')
}

function headerFingerprint(text: string): string | null {
  const headers: string[] = []
  for (const line of stripLeanComments(text).split('\n')) {
    const header = line.trim().replace(/\s+/g, ' ')
    if (/^(?:(?:public|meta) )*(import|namespace)\s/.test(header)) headers.push(header)
    const declaration = /^(?:(?:private|protected|noncomputable|unsafe|partial) )*(def|theorem|structure|inductive) ([^\s(:{\u27e8]+)/.exec(header)
    if (declaration) return JSON.stringify([...headers, declaration[1], declaration[2]])
  }
  return headers.length ? JSON.stringify(headers) : null
}

function hasDeclarationHeader(fingerprint: string | null): boolean {
  if (!fingerprint) return false
  const parsed = JSON.parse(fingerprint) as string[]
  return parsed.length >= 2 && /^(?:def|theorem|structure|inductive)$/.test(parsed[parsed.length - 2])
}

const declarationLineRe =
  /^(?:(?:private|protected|noncomputable|unsafe|partial|public|meta)\s+)*(?:def|theorem|lemma|structure|inductive|class|instance|abbrev|axiom|opaque)\s/
const boilerplateLineRe =
  /^(?:(?:--.*|\/-.*|-\/)|(?:(?:public|meta|private)\s+)*import\s|(?:module|prelude|namespace|end|section|open|variable|universe|set_option|attribute|export|local|scoped)\b|#[a-zA-Z_]|[{}\[\]().,;]+$)/

function stripLeanComments(text: string): string {
  let out = ''
  let depth = 0
  let inString = false
  let inGuillemet = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (depth > 0) {
      if (ch === '/' && next === '-') {
        depth++
        i++
      } else if (ch === '-' && next === '/') {
        depth--
        i++
      } else if (ch === '\n') {
        out += '\n'
      }
      continue
    }
    if (inString) {
      out += ch
      if (ch === '\\' && i + 1 < text.length) {
        out += text[++i]
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (inGuillemet) {
      out += ch
      if (ch === '»') inGuillemet = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
    } else if (ch === '«') {
      inGuillemet = true
      out += ch
    } else if (ch === '/' && next === '-') {
      depth = 1
      out += ' '
      i++
    } else if (ch === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') i++
      if (i < text.length) out += '\n'
    } else {
      out += ch
    }
  }
  return out
}

function moduleSuffixesFromRelativePath(relativePath: string): { full: string; suffixes: string[] } | null {
  if (!relativePath.endsWith('.lean')) return null
  const withoutExt = relativePath.slice(0, -'.lean'.length)
  const stripped = withoutExt.startsWith('.lake/packages/')
    ? withoutExt.split('/').slice(3).join('/')
    : withoutExt
  const parts = stripped.split('/').filter(Boolean)
  if (!parts.length) return null
  const suffixes: string[] = []
  for (let i = 0; i < parts.length; i++) {
    suffixes.push(JSON.stringify(parts.slice(i)))
  }
  return { full: JSON.stringify(parts), suffixes }
}

function extractLeanImports(text: string): Set<string> {
  const stripped = stripLeanComments(text)
  const imports = new Set<string>()
  let pos = 0
  const skipWs = () => {
    while (pos < stripped.length && /[\s;]/.test(stripped[pos])) pos++
  }
  const readToken = (): { text: string; segments: string[]; quoted: boolean } | null => {
    skipWs()
    if (pos >= stripped.length) return null
    let raw = ''
    let currentSegment = ''
    const segments: string[] = []
    let quoted = false
    while (pos < stripped.length && !/[\s;]/.test(stripped[pos])) {
      if (stripped[pos] === '«') {
        const close = stripped.indexOf('»', pos + 1)
        if (close < 0) return null
        const inner = stripped.slice(pos + 1, close)
        raw += inner
        currentSegment += inner
        quoted = true
        pos = close + 1
      } else if (stripped[pos] === '.') {
        segments.push(currentSegment)
        currentSegment = ''
        raw += '.'
        pos++
      } else {
        const ch = stripped[pos++]
        raw += ch
        currentSegment += ch
      }
    }
    if (currentSegment || segments.length) segments.push(currentSegment)
    return raw ? { text: raw, segments, quoted } : null
  }
  const isKeyword = (tok: { text: string; quoted: boolean } | null, word: string) =>
    tok !== null && !tok.quoted && tok.text === word
  while (true) {
    const saved = pos
    const tok = readToken()
    if (!tok) break
    if (isKeyword(tok, 'module') || isKeyword(tok, 'prelude')) continue
    let current: { text: string; segments: string[]; quoted: boolean } | null = tok
    while (isKeyword(current, 'public') || isKeyword(current, 'meta') || isKeyword(current, 'private')) {
      current = readToken()
    }
    if (!isKeyword(current, 'import')) {
      pos = saved
      break
    }
    let target = readToken()
    if (isKeyword(target, 'all')) target = readToken()
    if (!target) break
    imports.add(JSON.stringify(target.segments))
  }
  return imports
}

function importsCurrentFile(
  nextText: string,
  relativePath: string,
  priorTexts: ReadonlyArray<string> = []
): boolean {
  const names = moduleSuffixesFromRelativePath(relativePath)
  if (!names) return false
  const nextImports = extractLeanImports(nextText)
  if (!nextImports.size) return false
  if (nextImports.has(names.full)) return true
  const priorImports = new Set<string>()
  for (const prior of priorTexts) {
    for (const imp of extractLeanImports(prior)) priorImports.add(imp)
  }
  return names.suffixes.some((suffix) => nextImports.has(suffix) && !priorImports.has(suffix))
}

function isPlausibleSameFileEdit(
  nextText: string,
  priorTexts: ReadonlyArray<string>,
  relativePath: string
): boolean {
  if (importsCurrentFile(nextText, relativePath, priorTexts)) return false
  const strippedNext = stripLeanComments(nextText)
  const priorRefs: string[] = []
  const seenRefs = new Set<string>()
  for (const prior of priorTexts) {
    const stripped = stripLeanComments(prior)
    if (!seenRefs.has(stripped)) {
      seenRefs.add(stripped)
      priorRefs.push(stripped)
    }
  }
  if (!priorRefs.length) return false
  const nextHeader = headerFingerprint(strippedNext)
  if (nextHeader !== null && hasDeclarationHeader(nextHeader)) {
    if (priorRefs.some((ref) => headerFingerprint(ref) === nextHeader)) {
      return true
    }
  }
  const substantive = (text: string) =>
    text
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !boilerplateLineRe.test(l))
  const nextLines = substantive(strippedNext)
  if (!nextLines.length) return false
  const matchesReference = (reference: string): boolean => {
    const refLines = substantive(reference)
    if (!refLines.length) return false
    const refSet = new Set(refLines)
    let shared = 0
    let sharedDecl = false
    for (const line of nextLines) {
      if (!refSet.has(line)) continue
      shared++
      if (declarationLineRe.test(line)) sharedDecl = true
    }
    return sharedDecl || shared * 2 >= Math.min(nextLines.length, refLines.length)
  }
  return priorRefs.some((ref) => matchesReference(ref))
}

export function relativeInside(root: string, filePath: string): string | null {
  const relative = path.relative(root, filePath)
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return null
  }
  return relative.split(path.sep).join('/')
}

export function leanFilePath(uri: string): string | null {
  try {
    if (!/^file:\/\//i.test(uri)) return null
    const url = new URL(uri)
    if (url.protocol !== 'file:' || url.hostname || url.search || url.hash) return null
    const filePath = fileURLToPath(url)
    return path.extname(filePath) === '.lean' ? filePath : null
  } catch {
    return null
  }
}

function fileKey(file: Pick<LeanFileCandidate, 'sandbox' | 'uri'>): string {
  return JSON.stringify([file.sandbox?.name, file.uri])
}

function candidate(workspace: LocalWorkspace, relativePath: string, filePath: string, mtimeMs: number): LeanFileCandidate {
  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    workspaceRoot: workspace.root,
    relativePath,
    filePath,
    uri: pathToFileURL(filePath).href,
    mtimeMs,
    hostId: workspace.hostId,
    ...(workspace.sandbox ? { sandbox: workspace.sandbox } : {})
  }
}

async function workspaceFile(workspace: LocalWorkspace, relativePath: string, beforeSave = false): Promise<LeanFileCandidate | null> {
  const requested = path.resolve(workspace.root, relativePath)
  const relative = relativeInside(workspace.root, requested)
  if (!relative || path.extname(relative) !== '.lean') return null
  // Host Lean tooling must never open sandbox files through a local workspace.
  if (!workspace.sandbox && isPathInsideSbx(requested)) return null
  try {
    const canonical = await realpath(requested)
    if (!relativeInside(workspace.root, canonical) || path.extname(canonical) !== '.lean') return null
    if (!workspace.sandbox && isPathInsideSbx(canonical)) return null
    const info = await stat(canonical)
    if (!info.isFile()) return null
    const found = candidate(workspace, relative, canonical, info.mtimeMs)
    fileSizes.set(found, info.size)
    return found
  } catch (error) {
    if (!beforeSave || (error as NodeJS.ErrnoException).code !== 'ENOENT') return null
    // The first save of a new file can arrive before the leaf exists.
    const missing = await lstat(requested).then(() => false, (err: NodeJS.ErrnoException) => err.code === 'ENOENT')
    if (!missing) return null
    const parent = await realpath(path.dirname(requested)).catch(() => null)
    if (!parent || (parent !== workspace.root && !relativeInside(workspace.root, parent))) return null
    if (!workspace.sandbox && isPathInsideSbx(parent)) return null
    return candidate(workspace, relative, path.join(parent, path.basename(requested)), 0)
  }
}

/**
 * Lists the `.lean` files of a workspace. `.lake` is skipped, since it holds thousands of dependency
 * files; with `includeLake` only `.lake/packages` is scanned (never `.lake/build`).
 */
async function* workspaceFiles(
  workspace: LocalWorkspace, directory = '', includeLake = false
): AsyncGenerator<LeanFileCandidate> {
  if (includeLake && directory === '') {
    yield* workspaceFiles(workspace, '.lake/packages')
    return
  }
  const dirPath = directory ? path.join(workspace.root, directory) : workspace.root
  if (directory) {
    const dirInfo = await lstat(dirPath).catch(() => null)
    if (!dirInfo || !dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return
  }
  const canonicalDir = await realpath(dirPath).catch(() => null)
  if (!canonicalDir || (canonicalDir !== workspace.root && !relativeInside(workspace.root, canonicalDir))) return
  if (!workspace.sandbox && isPathInsideSbx(canonicalDir)) return
  const entries = await readdir(canonicalDir, { withFileTypes: true }).catch(() => [])
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const relative = directory ? directory + '/' + entry.name : entry.name
    if (ignored.has(entry.name) || entry.name === '.lake') continue
    if (entry.isDirectory()) {
      yield* workspaceFiles(workspace, relative)
    } else if (entry.isFile() && entry.name.endsWith('.lean')) {
      const filePath = path.join(canonicalDir, entry.name)
      if (!workspace.sandbox && isPathInsideSbx(filePath)) continue
      const info = await lstat(filePath).catch(() => null)
      if (!info || !info.isFile() || info.isSymbolicLink()) continue
      const file = candidate(workspace, relative, filePath, info.mtimeMs)
      fileSizes.set(file, info.size)
      yield file
    }
  }
}

type ContentMatch =
  | { status: 'resolved'; file: LeanFileCandidate; tier: 'content-hash' | 'fuzzy-header'; candidates: LeanFileCandidate[] }
  | { status: 'ambiguous' | 'unresolved' | 'unmatched'; candidates: LeanFileCandidate[] }

const scanConcurrency = 12

async function matchWorkspaceContent(
  text: string, contentHash: string, workspaces: LocalWorkspace[], interrupted: () => boolean,
  options: { preferred?: LocalWorkspace; exactAcrossAllFiles?: boolean; allowFuzzyHeader?: boolean; excludeUri?: string } = {}
): Promise<ContentMatch> {
  const { preferred, exactAcrossAllFiles, excludeUri } = options
  const allowFuzzy = options.allowFuzzyHeader ?? !exactAcrossAllFiles
  const fingerprint = allowFuzzy ? headerFingerprint(text) : null
  const files: LeanFileCandidate[] = []
  const exact: LeanFileCandidate[] = []
  const fuzzy: LeanFileCandidate[] = []
  const deferredHeaders: Array<{ workspace: LocalWorkspace; file: LeanFileCandidate }> = []
  const seen = new Set<string>()
  // A file can only match when its size fits the editor text (LF text, so CRLF on disk adds at most
  // one byte per line). This avoids reading every file in every workspace.
  const normalized = text.replace(/\r\n?/g, '\n')
  const lfBytes = Buffer.byteLength(normalized, 'utf8')
  const newlineCount = normalized.split('\n').length - 1
  const sizeCouldMatch = (file: LeanFileCandidate): boolean => {
    const size = fileSizes.get(file)
    return size === undefined || (size >= lfBytes && size <= lfBytes + newlineCount)
  }
  const scan = async (list: LocalWorkspace[], includeLake: boolean, budgetMs: number): Promise<boolean> => {
    if (!list.length) return true
    const deadline = Date.now() + budgetMs
    let complete = true
    const perWorkspaceFiles: LeanFileCandidate[][] = Array.from({ length: list.length }, () => [])
    const perWorkspaceDeferred: Array<Array<{ workspace: LocalWorkspace; file: LeanFileCandidate }>> =
      Array.from({ length: list.length }, () => [])
    const scanOne = async (index: number): Promise<void> => {
      const workspace = list[index]
      for await (const file of workspaceFiles(workspace, '', includeLake)) {
        if (!complete || interrupted()) {
          complete = false
          return
        }
        const key = fileKey(file)
        if (file.uri === excludeUri || seen.has(key)) continue
        seen.add(key)
        if (!includeLake) perWorkspaceFiles[index].push(file)
        if (sizeCouldMatch(file)) {
          const text = await readFile(file.filePath, 'utf8').catch(() => null)
          if (text !== null) {
            if (hash(text) === contentHash) {
              const verified = await workspaceFile(workspace, file.relativePath)
              if (verified) exact.push(verified)
            } else if (!includeLake && fingerprint && headerFingerprint(text) === fingerprint) {
              const verified = await workspaceFile(workspace, file.relativePath)
              if (verified) fuzzy.push(verified)
            }
          }
        } else if (!includeLake && fingerprint) {
          perWorkspaceDeferred[index].push({ workspace, file })
        }
        if (Date.now() > deadline) {
          complete = false
          return
        }
      }
    }
    if (list.length === 1) {
      await scanOne(0)
    } else {
      let nextIndex = 0
      const workers = Math.min(list.length, scanConcurrency)
      await Promise.all(Array.from({ length: workers }, async () => {
        while (complete && !interrupted()) {
          const index = nextIndex++
          if (index >= list.length) return
          await scanOne(index)
        }
      }))
    }
    for (let i = 0; i < list.length; i++) {
      if (perWorkspaceFiles[i].length) files.push(...perWorkspaceFiles[i])
      if (perWorkspaceDeferred[i].length) deferredHeaders.push(...perWorkspaceDeferred[i])
    }
    return complete
  }

  const unresolved = (): ContentMatch => ({ status: 'unresolved', candidates: files.slice(0, candidateLimit) })
  const result = (complete: boolean, acceptUnique: boolean): ContentMatch | null => {
    if (exact.length > 1) {
      const candidates = exact.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, candidateLimit)
      return { status: 'ambiguous', candidates }
    }
    if (!complete) return unresolved()
    if (acceptUnique && exact.length === 1) {
      return { status: 'resolved', file: exact[0], tier: 'content-hash', candidates: files.slice(0, candidateLimit) }
    }
    return null
  }
  const preferPrimarySandboxRepos = !preferred &&
    workspaces.some(item => item.sandbox && item.kind !== 'worktree') &&
    workspaces.some(item => item.sandbox && item.kind === 'worktree')
  const focused = preferred
    ? workspaces.filter(item => item === preferred)
    : preferPrimarySandboxRepos
      ? workspaces.filter(item => item.sandbox && item.kind !== 'worktree')
      : []
  const focusedSet = new Set(focused)
  const others = workspaces.filter(item => !focusedSet.has(item))
  const afterFocused = result(await scan(focused, false, scanBudgetMs.focused), !exactAcrossAllFiles)
  if (afterFocused) return afterFocused
  if (preferPrimarySandboxRepos && exactAcrossAllFiles && exact.length === 1) {
    const afterFocusedPackages = result(await scan(focused, true, scanBudgetMs.packages), true)
    if (afterFocusedPackages) return afterFocusedPackages
  }
  const afterOthers = result(await scan(others, false, scanBudgetMs.others), !exactAcrossAllFiles)
  if (afterOthers) return afterOthers
  const scanHeaders = async (): Promise<ContentMatch | null> => {
    if (!fingerprint) return null
    // Only an edited buffer needs a header search through files of a different size.
    const headerDeadline = Date.now() + scanBudgetMs.headers
    for (const { workspace, file } of deferredHeaders) {
      if (interrupted()) return unresolved()
      if (fuzzy.length > 1 || Date.now() > headerDeadline) return unresolved()
      const text = await readFile(file.filePath, 'utf8').catch(() => null)
      if (text !== null && headerFingerprint(text) === fingerprint) {
        const verified = await workspaceFile(workspace, file.relativePath)
        if (verified) fuzzy.push(verified)
      }
    }
    if (fuzzy.length === 1) {
      return { status: 'resolved', file: fuzzy[0], tier: 'fuzzy-header', candidates: files.slice(0, candidateLimit) }
    }
    return null
  }
  if (exactAcrossAllFiles) {
    // Check every dependency before accepting an exact project match or falling back to fuzzy headers.
    const afterPackages = result(await scan([...focused, ...others], true, scanBudgetMs.packages), true)
    if (afterPackages) return afterPackages
    const afterHeaders = await scanHeaders()
    if (afterHeaders) return afterHeaders
    return fuzzy.length ? unresolved() : { status: 'unmatched', candidates: files.slice(0, candidateLimit) }
  }
  const afterHeaders = await scanHeaders()
  if (afterHeaders) return afterHeaders
  // Pass 3: dependency files in .lake/packages, for a Mathlib or other library file opened directly.
  if (fuzzy.length === 0) {
    if (preferPrimarySandboxRepos) {
      const afterFocusedPackages = result(await scan(focused, true, scanBudgetMs.packages), true)
      if (afterFocusedPackages) return afterFocusedPackages
      const afterOtherPackages = result(await scan(others, true, scanBudgetMs.packages), true)
      if (afterOtherPackages) return afterOtherPackages
    } else {
      const packages = !preferred ? [...focused, ...others] : focused
      const afterPackages = result(await scan(packages, true, scanBudgetMs.packages), true)
      if (afterPackages) return afterPackages
    }
  }
  return fuzzy.length ? unresolved() : { status: 'unmatched', candidates: files.slice(0, candidateLimit) }
}

export class FileIdentity {
  readonly panels = new Map<string, OpenPanel>()
  private readonly panelGenerations = new Map<string, number>()
  private readonly pending = new Set<PendingOpen>()
  private readonly removedWorkspaces = new Set<string>()
  private readonly orca: OrcaWorkerApi
  readonly sandboxResolver: SandboxResolver
  private hintWrite = Promise.resolve()
  focusedWorkspaceId?: string

  constructor(orca: OrcaWorkerApi, sandboxResolver: SandboxResolver = new SandboxResolver()) {
    this.orca = orca
    this.sandboxResolver = sandboxResolver
  }

  private bumpGeneration(panelId: string): number {
    const next = (this.panelGenerations.get(panelId) ?? 0) + 1
    this.panelGenerations.set(panelId, next)
    return next
  }

  async resolvePreferredWorkspace(requestedWorkspaceId?: string, fallbackWorkspaceId?: string): Promise<string | undefined> {
    if (requestedWorkspaceId !== undefined) return requestedWorkspaceId
    const context = await this.orca.host.call('workspace.readContext').catch(() => undefined)
    if (context === undefined) return fallbackWorkspaceId ?? this.focusedWorkspaceId
    return typeof context?.workspaceId === 'string' ? context.workspaceId : undefined
  }

  /**
   * Workspaces whose files are on this machine. A remote or `.sbx` workspace is included only while a
   * running sandbox mounts it, and then carries `sandbox`; it is never treated as local.
   */
  private async workspaces(preferred?: string, options?: { includeDiscoveredSandboxes?: boolean }): Promise<LocalWorkspace[]> {
    const { workspaces } = await this.orca.host.call('workspace.list')
    const roots = await Promise.all(workspaces.map(workspace => realpath(workspace.path).catch(() => null)))
    const needsSandbox = (workspace: typeof workspaces[number], root: string) =>
      requiresSandbox(workspace.hostId, workspace.path) || requiresSandbox(workspace.hostId, root)
    const localPreferred = !preferred?.startsWith('sbx:') && workspaces.some((workspace, i) =>
      workspace.id === preferred && roots[i] !== null && !needsSandbox(workspace, roots[i]))
    const reachable = await Promise.all(workspaces.map(async (workspace, i): Promise<LocalWorkspace | null> => {
      const root = roots[i]
      if (!root || this.removedWorkspaces.has(workspace.id)) return null
      if (!needsSandbox(workspace, root)) return { ...workspace, root }
      if (localPreferred) return null
      const match = await this.sandboxResolver.matchHostPath(root, false, workspace.hostId)
      return match ? {
        ...workspace,
        root,
        sandbox: { name: match.name, hostMount: match.hostMount, containerMount: match.containerMount, containerRoot: match.containerPath }
      } : null
    }))
    const preferredHost = workspaces.find((workspace) => workspace.id === preferred)?.hostId
    const sameHost = (hostId: string | null) => preferredHost !== undefined &&
      (hostId === preferredHost || (isLocalHostId(hostId) && isLocalHostId(preferredHost)))
    const rank = (workspace: LocalWorkspace) => workspace.id === preferred ? 0 : sameHost(workspace.hostId) ? 1 : 2
    const listed = reachable.filter((workspace): workspace is LocalWorkspace => workspace !== null)
      .sort((a, b) => rank(a) - rank(b))
    if (!options?.includeDiscoveredSandboxes || localPreferred) return listed
    const discovered = await this.sandboxResolver.discoverWorkspaces()
    const seen = new Set<string>()
    return [...listed, ...discovered].filter(workspace => {
      if (this.removedWorkspaces.has(workspace.id)) return false
      if (!workspace.sandbox) return true
      const key = JSON.stringify([workspace.sandbox.name, workspace.root])
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  /** Why a workspace cannot be bound right now: its sandbox is required but not running. */
  async checkWorkspaceSandboxBlocked(workspaceId = this.focusedWorkspaceId): Promise<string | null> {
    if (!workspaceId) return null
    if (workspaceId.startsWith('sbx:')) {
      const workspaces = await this.workspaces(workspaceId, { includeDiscoveredSandboxes: true })
      return workspaceById(workspaces, workspaceId) ? null : sandboxNotRunning
    }
    const { workspaces } = await this.orca.host.call('workspace.list')
    const workspace = workspaces.find((item) => item.id === workspaceId)
    if (!workspace) return null
    const root = await realpath(workspace.path).catch(() => null)
    const needsSandbox = requiresSandbox(workspace.hostId, workspace.path) || (root !== null && requiresSandbox(workspace.hostId, root))
    if (!needsSandbox) return null
    if (!root) return sandboxNotRunning
    return await this.sandboxResolver.matchHostPath(root, false, workspace.hostId) ? null : sandboxNotRunning
  }

  async listFiles(workspaceId?: string, query = ''): Promise<LeanFileCandidate[]> {
    const needle = query.trim().toLowerCase()
    const includeLake = needle.includes('.lake') || needle.includes('mathlib')
    const workspaces = await this.workspaces(workspaceId, { includeDiscoveredSandboxes: !workspaceId || workspaceId.startsWith('sbx:') })
    if (!workspaceId) {
      workspaces.sort((a, b) =>
        Number(Boolean(b.sandbox)) - Number(Boolean(a.sandbox)) ||
        Number(a.kind === 'worktree') - Number(b.kind === 'worktree')
      )
    }
    const requested = workspaceById(workspaces, workspaceId)
    const targets = workspaceId ? (requested ? [requested] : []) : workspaces
    if (!targets.length) return []
    const perWorkspaceCap = !workspaceId && !needle && targets.length > 1
      ? Math.max(12, Math.floor(listLimit / Math.min(targets.length, 10)))
      : listLimit
    const deadline = Date.now() + 4_000
    const files: LeanFileCandidate[] = []
    const collectBatch = async (batch: LocalWorkspace[]): Promise<void> => {
      if (!batch.length || files.length >= listLimit || Date.now() > deadline) return
      const collected: LeanFileCandidate[][] = Array.from({ length: batch.length }, () => [])
      const remaining = listLimit - files.length
      let batchFound = 0
      let nextIndex = 0
      const workers = Math.min(batch.length, scanConcurrency)
      await Promise.all(Array.from({ length: workers }, async () => {
        while (Date.now() <= deadline && batchFound < remaining) {
          const index = nextIndex++
          if (index >= batch.length) return
          const bucket = collected[index]
          for await (const file of workspaceFiles(batch[index], '', includeLake)) {
            if (file.relativePath.toLowerCase().includes(needle)) {
              bucket.push(file)
              batchFound++
              if (bucket.length >= perWorkspaceCap || batchFound >= remaining) break
            }
            if (Date.now() > deadline) break
          }
        }
      }))
      for (const bucket of collected) {
        for (const file of bucket) {
          files.push(file)
          if (files.length >= listLimit) return
        }
      }
    }
    if (workspaceId) {
      await collectBatch(targets)
      return files
    }
    const sandboxPrimary = targets.filter((workspace) => workspace.sandbox && workspace.kind !== 'worktree')
    const sandboxWorktrees = targets.filter((workspace) => workspace.sandbox && workspace.kind === 'worktree')
    const localTargets = targets.filter((workspace) => !workspace.sandbox)
    await collectBatch(sandboxPrimary)
    await collectBatch(sandboxWorktrees)
    await collectBatch(localTargets)
    return files
  }

  /**
   * Maps LSP URIs to workspace files, keyed by the input URI. With `sandboxContext` the URIs are
   * container URIs of that sandbox and only its workspaces match; without it only local ones do.
   */
  async locateUris(uris: string[], sandboxContext?: LeanSandboxInfo): Promise<Map<string, LeanFileCandidate>> {
    const found = new Map<string, LeanFileCandidate>()
    if (!uris.length) return found
    const preferred = sandboxContext ? undefined : await this.resolvePreferredWorkspace()
    const workspaces = (await this.workspaces(preferred, {
      includeDiscoveredSandboxes: preferred === undefined || preferred.startsWith('sbx:')
    }))
      .filter((workspace) => sandboxContext ? workspace.sandbox?.name === sandboxContext.name : !workspace.sandbox)
    // Prefer the deepest workspace when a folder and a worktree overlap.
    workspaces.sort((a, b) => b.root.length - a.root.length)
    await Promise.all([...new Set(uris)].map(async (uri) => {
      let hostUri: string | null = uri
      if (sandboxContext) {
        const containerPath = leanFilePath(uri)
        if (!containerPath) return
        const mapped = await this.sandboxResolver.matchContainerPath(sandboxContext.name, containerPath)
        if (mapped) {
          // A deeper read-only mount shadows any shallower writable mount: treat as container-only peek.
          if (mapped.readOnly) return
          hostUri = pathToFileURL(mapped.hostPath).href
        } else {
          hostUri = containerUriToHostUri(uri, sandboxContext)
        }
      }
      const file = hostUri && await this.locateIn(hostUri, workspaces)
      if (file) found.set(uri, file)
    }))
    return found
  }

  private async locateIn(uri: string, workspaces: LocalWorkspace[]): Promise<LeanFileCandidate | null> {
    const filePath = leanFilePath(uri)
    if (!filePath) return null
    const canonical = await realpath(filePath).catch(() => null)
    if (!canonical) return null
    for (const workspace of workspaces) {
      if (!workspace.sandbox && (isPathInsideSbx(filePath) || isPathInsideSbx(canonical))) continue
      const relative = relativeInside(workspace.root, filePath) ?? relativeInside(workspace.root, canonical)
      if (!relative) continue
      const file = await workspaceFile(workspace, relative)
      if (file) return file
    }
    return null
  }

  queueJump(
    file: Pick<LeanFileCandidate, 'workspaceId' | 'relativePath' | 'filePath'>,
    text: string,
    jump: LeanPendingJump,
    originUri?: string
  ): PendingOpen {
    this.prunePending()
    for (const entry of this.pending) {
      if (entry.workspaceId === file.workspaceId && entry.uri === jump.uri) this.pending.delete(entry)
    }
    const entry: PendingOpen = {
      workspaceId: file.workspaceId, relativePath: file.relativePath, filePath: file.filePath,
      ...jump, contentHash: hash(text), originUri,
      expiresAt: Date.now() + pendingTtlMs
    }
    this.pending.add(entry)
    return entry
  }

  cancelJump(entry: PendingOpen): void {
    this.pending.delete(entry)
  }

  private prunePending(): void {
    for (const entry of this.pending) {
      if (entry.expiresAt <= Date.now()) this.pending.delete(entry)
    }
  }

  private consumeJump(entry: PendingOpen): LeanPendingJump {
    this.pending.delete(entry)
    const { uri, line, character, endLine, endCharacter } = entry
    return { uri, line, character, endLine, endCharacter }
  }

  private jumpForFile(file: LeanFileCandidate): LeanPendingJump | null {
    this.prunePending()
    const entry = [...this.pending].find((item) => item.workspaceId === file.workspaceId && item.uri === file.uri)
    return entry ? this.consumeJump(entry) : null
  }

  private bind(
    panelId: string,
    panel: OpenPanel,
    file: LeanFileCandidate,
    resolutionTier: LeanDocumentIdentity['resolutionTier']
  ) {
    if (this.panels.get(panelId) !== panel || this.removedWorkspaces.has(file.workspaceId)) {
      throw new Error('Lean document registration is no longer active')
    }
    const { mtimeMs: _, workspaceName: _name, ...fields } = file
    const identity: LeanDocumentIdentity = {
      panelId, ...fields, resolutionTier, ...(file.sandbox ? { sandboxName: file.sandbox.name } : {})
    }
    panel.identity = identity
    panel.pinnedSandboxWorkspaceId = file.sandbox ? file.workspaceId : undefined
    return identity
  }

  private async storedBinding(
    contentHash: string,
    workspaces: LocalWorkspace[],
    options: { blockStoppedSandbox?: boolean } = {}
  ): Promise<{ status: 'resolved'; file: LeanFileCandidate } | { status: 'blocked' } | { status: 'none' }> {
    if (!this.orca.grantedCapabilities.includes('storage:own')) return { status: 'none' }
    const stored = await this.orca.storage.get('bindings').catch(() => null)
    const hint = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored[contentHash] : null
    if (!hint || typeof hint !== 'object' || Array.isArray(hint)) return { status: 'none' }
    const { workspaceId, relativePath } = hint
    if (typeof workspaceId !== 'string' || typeof relativePath !== 'string') return { status: 'none' }
    const workspace = workspaceById(workspaces, workspaceId)
    if (!workspace) {
      if (
        options.blockStoppedSandbox &&
        (workspaceId.startsWith('sbx:') || Boolean(await this.checkWorkspaceSandboxBlocked(workspaceId)))
      ) {
        return { status: 'blocked' }
      }
      return { status: 'none' }
    }
    const file = await workspaceFile(workspace, relativePath)
    const text = file && await readFile(file.filePath, 'utf8').catch(() => null)
    return file && typeof text === 'string' && hash(text) === contentHash
      ? { status: 'resolved', file }
      : { status: 'none' }
  }

  async register(
    panelId: string,
    input: { text: string; workspaceId?: string; knownPath?: string; version: number },
    signal?: AbortSignal
  ) {
    if (signal?.aborted) {
      return {
        status: 'unresolved' as const,
        identity: null,
        candidates: [] as LeanFileCandidate[],
        pendingJump: null,
        stale: true
      }
    }
    const previous = this.panels.get(panelId)
    if (previous && input.version < previous.version) {
      return {
        status: previous.identity ? 'resolved' as const : 'unresolved' as const,
        identity: previous.identity,
        candidates: [] as LeanFileCandidate[],
        pendingJump: null,
        stale: true
      }
    }
    const generation = this.bumpGeneration(panelId)
    const latest = previous && previous.version > input.version ? previous : input
    const panel: OpenPanel = { text: latest.text, version: latest.version, workspaceId: input.workspaceId, identity: null }
    this.panels.set(panelId, panel)
    const contentHash = hash(latest.text)
    const preferred = await this.resolvePreferredWorkspace(input.workspaceId)
    const abortIfNeeded = () => {
      if (signal?.aborted && this.panels.get(panelId) === panel && this.panelGenerations.get(panelId) === generation) {
        this.panels.delete(panelId)
      }
    }
    const staleReg = () => {
      abortIfNeeded()
      return {
        status: 'unresolved' as const,
        identity: null,
        candidates: [] as LeanFileCandidate[],
        pendingJump: null,
        stale: true
      }
    }
    const allWorkspaces = await this.workspaces(preferred, {
      includeDiscoveredSandboxes: !input.workspaceId || preferred?.startsWith('sbx:')
    })
    const preferredWorkspace = workspaceById(allWorkspaces, preferred)
    if (preferred && !preferredWorkspace && (preferred.startsWith('sbx:') || await this.checkWorkspaceSandboxBlocked(preferred))) {
      if (signal?.aborted) return staleReg()
      return { status: 'unresolved' as const, identity: null, candidates: [] as LeanFileCandidate[], pendingJump: null, stale: false }
    }
    // Never let a sandbox editor fall back to local host twins (or a local editor bind a sandbox twin).
    const workspaces = preferredWorkspace
      ? allWorkspaces.filter((item) => (item.sandbox?.name ?? null) === (preferredWorkspace.sandbox?.name ?? null))
      : allWorkspaces
    // Desktop Orca omits paired remote/sandbox workspaces from workspace.list, so an unlisted readContext ID
    // (as well as null) indicates a paired sandbox tab and must prefer running sandboxes over local twins.
    const unlistedPairedContext = !input.workspaceId && preferred !== undefined && !preferredWorkspace
    const pairedContext = preferred === undefined || unlistedPairedContext
    const sandboxFirst = pairedContext ? workspaces.filter(item => item.sandbox) : []
    const primary = unlistedPairedContext ? sandboxFirst : (sandboxFirst.length ? sandboxFirst : workspaces)
    const resolved = (identity: LeanDocumentIdentity, pendingJump: LeanPendingJump | null = null) =>
      ({ status: 'resolved' as const, identity, candidates: [], pendingJump, stale: false })
    if (signal?.aborted) return staleReg()

    this.prunePending()
    const matches = [...this.pending].filter((item) => item.contentHash === contentHash)
    const scopedMatches = input.workspaceId
      ? matches.filter((item) => item.workspaceId === input.workspaceId)
      : preferred
        ? matches.filter((item) => item.workspaceId === preferred)
        : matches
    const knownPath = input.knownPath
    const matchingPending = knownPath
      ? scopedMatches.filter((item) => item.relativePath === knownPath || item.filePath === knownPath)
      : scopedMatches
    const pending = matchingPending.length === 1 ? matchingPending[0] : undefined
    // Without a workspace ID, queued opens and previous registrations cannot distinguish sandbox twins.
    if (pending && !sandboxFirst.length) {
      const workspace = workspaceById(primary, pending.workspaceId)
      const file = workspace && await workspaceFile(workspace, pending.relativePath)
      if (file?.uri === pending.uri && this.pending.has(pending) && pending.expiresAt > Date.now() && !signal?.aborted) {
        // Guard against mis-binding a different panel when multiple workspace files share the same hash.
        let duplicateCount = 0
        if (!knownPath && workspace) {
          for await (const candidate of workspaceFiles(workspace)) {
            if (signal?.aborted) return staleReg()
            const text = await readFile(candidate.filePath, 'utf8').catch(() => null)
            if (text !== null && hash(text) === contentHash) {
              duplicateCount++
              if (duplicateCount > 1) break
            }
          }
        }
        if (signal?.aborted) return staleReg()
        if (
          duplicateCount <= 1 &&
          this.pending.has(pending) &&
          pending.expiresAt > Date.now() &&
          this.panels.get(panelId) === panel &&
          !panel.identity
        ) {
          return resolved(this.bind(panelId, panel, file, 'pending-open'), this.consumeJump(pending))
        }
      }
    }
    if (signal?.aborted) return staleReg()
    if (panel.identity) return resolved(panel.identity)
    if (
      !sandboxFirst.length &&
      previous?.identity &&
      (input.workspaceId === undefined ||
        matchesWorkspaceId({ id: previous.identity.workspaceId, sandbox: previous.identity.sandbox }, input.workspaceId))
    ) {
      const workspace = workspaceById(primary, previous.identity.workspaceId)
      const file = workspace && await workspaceFile(workspace, previous.identity.relativePath)
      if (file?.uri === previous.identity.uri) {
        const diskText = await readFile(file.filePath, 'utf8').catch(() => null)
        if (hash(previous.text) === contentHash || (diskText !== null && hash(diskText) === contentHash)) {
          abortIfNeeded()
          if (signal?.aborted) {
            return { status: 'unresolved' as const, identity: null, candidates: [] as LeanFileCandidate[], pendingJump: null, stale: true }
          }
          return resolved(
            this.bind(panelId, panel, file, previous.identity.resolutionTier),
            this.jumpForFile(file)
          )
        }
      }
    }

    const interrupted = () => Boolean(signal?.aborted || panel.identity || this.panels.get(panelId) !== panel)
    const hint = await this.storedBinding(contentHash, primary, { blockStoppedSandbox: pairedContext })
    if (signal?.aborted || this.panels.get(panelId) !== panel) return staleReg()
    if (panel.identity) return resolved(panel.identity)
    if (hint.status === 'blocked') {
      return { status: 'unresolved' as const, identity: null, candidates: [] as LeanFileCandidate[], pendingJump: null, stale: false }
    }
    if (hint.status === 'resolved') return resolved(this.bind(panelId, panel, hint.file, 'content-hash'))

    let match = await matchWorkspaceContent(latest.text, contentHash, primary, interrupted, { preferred: preferredWorkspace })
    const localConfirmed = match.status === 'ambiguous' || (match.status === 'resolved' && match.tier === 'content-hash')
    if (sandboxFirst.length && match.status === 'unmatched' && !interrupted()) {
      // Never let a confirmed paired sandbox tab (unlisted remote workspace ID) fall back to local Mac
      // checkouts; an unmounted container-only worktree must stay unbound instead of launching a local
      // Lake/Mathlib build on the host. When context is completely null, allow exact local matches only.
      if (!unlistedPairedContext) {
        const locals = workspaces.filter(item => !item.sandbox)
        const fallback = await matchWorkspaceContent(latest.text, contentHash, locals, interrupted, {
          allowFuzzyHeader: false
        })
        match = fallback.status === 'unmatched'
          ? { ...fallback, candidates: [...match.candidates, ...fallback.candidates].slice(0, candidateLimit) }
          : fallback
      }
    } else if (!input.workspaceId && preferredWorkspace && !preferredWorkspace.sandbox && !localConfirmed && !interrupted()) {
      // Desktop Orca can still report the last focused local workspace when a paired sandbox tab opens.
      // When no local workspace has an exact byte match (unmatched, unresolved, or only a stale fuzzy-header
      // match), check running sandboxes so an exact sandbox file or remembered sandbox binding wins.
      const discovered = (await this.sandboxResolver.discoverWorkspaces()).filter(item => !this.removedWorkspaces.has(item.id))
      if (discovered.length && !interrupted()) {
        const sbxHint = await this.storedBinding(contentHash, discovered, { blockStoppedSandbox: true })
        if (signal?.aborted || this.panels.get(panelId) !== panel) return staleReg()
        if (panel.identity) return resolved(panel.identity)
        if (sbxHint.status === 'blocked') {
          return { status: 'unresolved' as const, identity: null, candidates: [] as LeanFileCandidate[], pendingJump: null, stale: false }
        }
        if (sbxHint.status === 'resolved') return resolved(this.bind(panelId, panel, sbxHint.file, 'content-hash'))
        const sbxMatch = await matchWorkspaceContent(latest.text, contentHash, discovered, interrupted)
        if (sbxMatch.status === 'resolved' && sbxMatch.tier === 'content-hash') {
          match = sbxMatch
        } else if (match.status !== 'resolved') {
          match = sbxMatch.status === 'unmatched'
            ? { ...sbxMatch, candidates: [...sbxMatch.candidates, ...match.candidates].slice(0, candidateLimit) }
            : sbxMatch
        }
      }
    }
    if (signal?.aborted || this.panels.get(panelId) !== panel) return staleReg()
    if (panel.identity) return resolved(panel.identity)
    if (match.status === 'resolved') {
      if ((sandboxFirst.length || match.file.sandbox) && pending && pending.workspaceId === match.file.workspaceId &&
        pending.uri === match.file.uri && this.pending.has(pending) && pending.expiresAt > Date.now()) {
        return resolved(this.bind(panelId, panel, match.file, 'pending-open'), this.consumeJump(pending))
      }
      return resolved(this.bind(panelId, panel, match.file, match.tier))
    }
    return { status: match.status === 'unmatched' ? 'unresolved' as const : match.status,
      candidates: match.candidates, identity: null, pendingJump: null, stale: false }
  }

  async bindManually(panelId: string, input: { workspaceId: string; relativePath: string; text: string; version: number }) {
    this.bumpGeneration(panelId)
    const prior = this.panels.get(panelId)
    const workspaces = await this.workspaces(input.workspaceId, { includeDiscoveredSandboxes: input.workspaceId.startsWith('sbx:') })
    const workspace = workspaceById(workspaces, input.workspaceId)
    if (!workspace && await this.checkWorkspaceSandboxBlocked(input.workspaceId)) {
      throw Object.assign(new Error(sandboxNotRunning), { code: 'sandbox_not_running' })
    }
    const file = workspace && !path.isAbsolute(input.relativePath) && await workspaceFile(workspace, input.relativePath)
    if (!file) throw Object.assign(new Error('Choose a Lean file inside a local workspace'), { code: 'invalid_params' })
    if (this.panels.get(panelId) !== prior) throw new Error('Lean document registration is no longer active')
    const current = prior && prior.version > input.version ? prior : input
    const panel: OpenPanel = { text: current.text, version: current.version, workspaceId: input.workspaceId, identity: null }
    this.panels.set(panelId, panel)
    const identity = this.bind(panelId, panel, file, 'manual')
    const pendingJump = this.jumpForFile(file)
    // Keep hints keyed by content. Panel IDs change when editors are reopened.
    if (this.orca.grantedCapabilities.includes('storage:own')) this.hintWrite = this.hintWrite.then(async () => {
      const stored = await this.orca.storage.get('bindings')
      const bindings = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
      const entry: JsonValue = { workspaceId: identity.workspaceId, relativePath: identity.relativePath }
      const key = hash(input.text)
      const recent = Object.entries(bindings).filter(([currentKey]) => currentKey !== key).slice(-99)
      await this.orca.storage.set('bindings', Object.fromEntries([...recent, [key, entry]]))
    }).catch((error: unknown) => this.orca.log(`Lean 4 could not store binding: ${String(error)}`))
    await this.hintWrite
    return { identity, pendingJump }
  }

  async observeSave(event: PluginHooks['editor.save.before']['event'], promote: (
    identity: LeanDocumentIdentity, panel: OpenPanel, pendingJump: LeanPendingJump | null
  ) => void): Promise<void> {
    if (!event.path.endsWith('.lean')) return
    const contentHash = hash(event.text)
    if (![...this.panels.values()].some(panel => !panel.identity && hash(panel.text) === contentHash)) return
    const preferred = await this.resolvePreferredWorkspace(event.workspaceId ?? undefined)
    const workspaces = await this.workspaces(preferred, {
      includeDiscoveredSandboxes: preferred === undefined || preferred.startsWith('sbx:')
    })
    const workspace = workspaceById(workspaces, event.workspaceId ?? undefined)
    if (!workspace && event.workspaceId?.startsWith('sbx:')) return
    if (preferred === undefined) workspaces.sort((a, b) => Number(Boolean(b.sandbox)) - Number(Boolean(a.sandbox)))
    const file = workspace ? await workspaceFile(workspace, event.path, true) :
      path.isAbsolute(event.path) ? await this.locateIn(pathToFileURL(event.path).href, workspaces) : null
    if (!file || this.removedWorkspaces.has(file.workspaceId)) return
    if ([...this.panels.values()].some((panel) => panel.identity?.uri === file.uri)) return
    const fileWorkspace = workspace ?? workspaceById(workspaces, file.workspaceId)
    const eligible = [...this.panels].filter(([, panel]) =>
      !panel.identity && hash(panel.text) === contentHash &&
      (!panel.workspaceId || (fileWorkspace ? matchesWorkspaceId(fileWorkspace, panel.workspaceId) : panel.workspaceId === file.workspaceId)))
    if (eligible.length !== 1) return
    const [panelId, panel] = eligible[0]
    if (this.panels.get(panelId) !== panel || panel.identity || hash(panel.text) !== contentHash) return
    promote(this.bind(panelId, panel, file, 'save-hook'), panel, this.jumpForFile(file))
  }

  isObsoleteSync(panelId: string, input: { version: number; expectedUri?: string }): boolean {
    const previous = this.panels.get(panelId)
    if (previous && input.version <= previous.version) return true
    if (input.expectedUri !== undefined && previous?.identity?.uri !== input.expectedUri) return true
    return false
  }

  async syncReplaced(
    panelId: string,
    input: {
      text: string
      version: number
      expectedUri?: string
      previousText?: string
      previousUri?: string
      previousDrafts?: ReadonlyArray<{ base: string; text: string }>
      workspaceId?: string
    },
    extraOpenDocs:
      | ReadonlyArray<{ identity: LeanDocumentIdentity; text: string }>
      | (() => ReadonlyArray<{ identity: LeanDocumentIdentity; text: string }>) = [],
    signal?: AbortSignal,
    panelJumps: ReadonlyArray<PendingOpen> = []
  ): Promise<{
    action: 'kept' | 'rebound' | 'unresolved'
    status: 'resolved' | 'ambiguous' | 'unresolved'
    identity: LeanDocumentIdentity | null
    candidates: LeanFileCandidate[]
    pendingJump: LeanPendingJump | null
    stale: boolean
  }> {
    const staleResult = () => ({
      action: 'kept' as const,
      status: 'resolved' as const,
      identity: null,
      candidates: [] as LeanFileCandidate[],
      pendingJump: null,
      stale: true
    })

    if (signal?.aborted || this.isObsoleteSync(panelId, input)) {
      return staleResult()
    }

    const previous = this.panels.get(panelId)
    const generation = this.bumpGeneration(panelId)
    const currentIdentity = previous?.identity ?? null
    const trackedPanel: OpenPanel = previous ?? {
      text: input.text,
      version: input.version,
      workspaceId: input.workspaceId,
      identity: null
    }
    if (!previous) this.panels.set(panelId, trackedPanel)
    const previousText = previous?.text ?? ''
    const contentHash = hash(input.text)
    const isStale = () =>
      Boolean(signal?.aborted) ||
      this.panelGenerations.get(panelId) !== generation ||
      this.panels.get(panelId) !== trackedPanel ||
      trackedPanel.identity !== currentIdentity ||
      (currentIdentity !== null && this.removedWorkspaces.has(currentIdentity.workspaceId))
    const staleSync = () => {
      if (signal?.aborted && !previous && this.panelGenerations.get(panelId) === generation && this.panels.get(panelId) === trackedPanel) {
        this.panels.delete(panelId)
      }
      return staleResult()
    }

    const keep = () => {
      if (isStale() || !currentIdentity) return staleSync()
      trackedPanel.text = input.text
      trackedPanel.version = Math.max(trackedPanel.version, input.version)
      return {
        action: 'kept' as const,
        status: 'resolved' as const,
        identity: currentIdentity,
        candidates: [] as LeanFileCandidate[],
        pendingJump: null,
        stale: false
      }
    }

    const unbind = (status: 'ambiguous' | 'unresolved', candidates: LeanFileCandidate[]) => {
      if (isStale()) return staleSync()
      const pinnedSandboxWorkspaceId = input.workspaceId === undefined
        ? (currentIdentity?.sandbox ? currentIdentity.workspaceId : trackedPanel.pinnedSandboxWorkspaceId)
        : undefined
      const nextPanel: OpenPanel = {
        text: input.text,
        version: Math.max(trackedPanel.version, input.version),
        workspaceId: input.workspaceId ?? pinnedSandboxWorkspaceId ?? currentIdentity?.workspaceId,
        pinnedSandboxWorkspaceId,
        identity: null
      }
      this.panels.set(panelId, nextPanel)
      return {
        action: 'unresolved' as const,
        status,
        identity: null,
        candidates: candidates.slice(0, candidateLimit),
        pendingJump: null,
        stale: false
      }
    }

    const rebind = (
      file: LeanFileCandidate,
      tier: LeanDocumentIdentity['resolutionTier'],
      pendingJump: LeanPendingJump | null
    ) => {
      if (isStale() || this.removedWorkspaces.has(file.workspaceId)) return staleSync()
      const nextPanel: OpenPanel = {
        text: input.text,
        version: Math.max(trackedPanel.version, input.version),
        workspaceId: file.workspaceId,
        identity: null
      }
      this.panels.set(panelId, nextPanel)
      const identity = this.bind(panelId, nextPanel, file, tier)
      return {
        action: 'rebound' as const,
        status: 'resolved' as const,
        identity,
        candidates: [] as LeanFileCandidate[],
        pendingJump,
        stale: false
      }
    }

    let sourceDiskMatches = false
    let canKeepSource = false
    let sourceCouldConflict = false
    const confirmedPriorTexts: string[] = []
    if (currentIdentity) {
      const currentDiskText = await readFile(currentIdentity.filePath, 'utf8').catch(() => null)
      if (isStale()) return staleSync()
      const currentDiskHash = currentDiskText !== null ? hash(currentDiskText) : undefined
      sourceDiskMatches = currentDiskHash === contentHash
      const previousHash = hash(previousText)
      confirmedPriorTexts.push(previousText)
      const priorUri = input.previousUri ?? input.expectedUri
      if (input.previousText !== undefined && priorUri === currentIdentity.uri && input.previousText !== previousText) {
        confirmedPriorTexts.push(input.previousText)
      }
      if (currentDiskText !== null && !confirmedPriorTexts.includes(currentDiskText)) {
        confirmedPriorTexts.push(currentDiskText)
      }
      const unconfirmedDraftTexts: string[] = []
      if (input.previousDrafts?.length) {
        const candidatePriorTexts = [...confirmedPriorTexts]
        const candidatePriorHashes = new Set(candidatePriorTexts.map((t) => hash(t)))
        for (const draft of input.previousDrafts) {
          if (draft.text === draft.base) continue
          if (hash(draft.base) === previousHash) {
            // Local draft typed directly on top of the text this worker already confirmed for currentIdentity.
            if (!confirmedPriorTexts.includes(draft.text)) confirmedPriorTexts.push(draft.text)
            if (!candidatePriorTexts.includes(draft.text)) {
              candidatePriorTexts.push(draft.text)
              candidatePriorHashes.add(hash(draft.text))
            }
          } else if (
            candidatePriorHashes.has(hash(draft.base)) ||
            isPlausibleSameFileEdit(draft.base, candidatePriorTexts, currentIdentity.relativePath)
          ) {
            // Unconfirmed draft whose base might be a paused same-file replacement of currentIdentity:
            // never allow it to authorize keep(), only use it to block rebinding to another file.
            if (!candidatePriorTexts.includes(draft.base)) {
              candidatePriorTexts.push(draft.base)
              candidatePriorHashes.add(hash(draft.base))
            }
            if (!candidatePriorTexts.includes(draft.text)) {
              candidatePriorTexts.push(draft.text)
              candidatePriorHashes.add(hash(draft.text))
            }
            if (!unconfirmedDraftTexts.includes(draft.text)) unconfirmedDraftTexts.push(draft.text)
          }
        }
      }
      canKeepSource =
        sourceDiskMatches ||
        isPlausibleSameFileEdit(input.text, confirmedPriorTexts, currentIdentity.relativePath)
      sourceCouldConflict =
        canKeepSource ||
        (unconfirmedDraftTexts.length > 0 &&
          isPlausibleSameFileEdit(input.text, [...confirmedPriorTexts, ...unconfirmedDraftTexts], currentIdentity.relativePath))
    }

    const currentExtraOpenDocs = () => (typeof extraOpenDocs === 'function' ? extraOpenDocs() : extraOpenDocs)

    const hasOpenBufferContent = (file: LeanFileCandidate): boolean => {
      if (currentIdentity && file.uri === currentIdentity.uri) return false
      for (const [otherPanelId, other] of this.panels) {
        if (
          otherPanelId !== panelId &&
          other.identity?.uri === file.uri && other.identity.sandbox?.name === file.sandbox?.name &&
          !this.removedWorkspaces.has(other.identity.workspaceId) &&
          hash(other.text) === contentHash
        ) {
          return true
        }
      }
      for (const { identity: otherIdentity, text: otherText } of currentExtraOpenDocs()) {
        if (
          otherIdentity.uri === file.uri && otherIdentity.sandbox?.name === file.sandbox?.name &&
          !this.removedWorkspaces.has(otherIdentity.workspaceId) &&
          hash(otherText) === contentHash
        ) {
          return true
        }
      }
      return false
    }

    const hasLiveContent = async (file: LeanFileCandidate): Promise<boolean> => {
      const disk = await readFile(file.filePath, 'utf8').catch(() => null)
      if (disk !== null && hash(disk) === contentHash) return true
      return hasOpenBufferContent(file)
    }

    const ambiguousWithCurrent = async (
      matches: LeanFileCandidate[],
      workspaces: LocalWorkspace[]
    ) => {
      const candidates = [...matches]
      if (currentIdentity) {
        const currentWs = workspaceById(workspaces, currentIdentity.workspaceId)
        const currentFile = currentWs && await workspaceFile(currentWs, currentIdentity.relativePath)
        if (isStale()) return staleSync()
        if (currentFile && !candidates.some((c) => c.uri === currentFile.uri)) {
          candidates.push(currentFile)
        }
      }
      return unbind('ambiguous', candidates)
    }

    const findOwnPending = () => {
      if (!currentIdentity) return []
      this.prunePending()
      return panelJumps.filter((item) =>
        this.pending.has(item) &&
        item.expiresAt > Date.now() &&
        item.contentHash === contentHash &&
        item.uri !== currentIdentity.uri &&
        item.originUri === currentIdentity.uri)
    }

    const keepDiskMatch = async (lookupWorkspaces?: LocalWorkspace[]) => {
      const ownPending = findOwnPending()
      if (ownPending.length >= 1) {
        const list = lookupWorkspaces ?? await this.workspaces(input.workspaceId ?? ownPending[0].workspaceId, {
          includeDiscoveredSandboxes:
            (input.workspaceId ?? ownPending[0].workspaceId).startsWith('sbx:') || currentIdentity?.sandbox !== undefined
        })
        if (isStale()) return staleSync()
        const pendingFiles: LeanFileCandidate[] = []
        for (const pending of ownPending) {
          if (!this.pending.has(pending) || pending.expiresAt <= Date.now()) continue
          const workspace = workspaceById(list, pending.workspaceId)
          const file = workspace && await workspaceFile(workspace, pending.relativePath)
          if (isStale()) return staleSync()
          if (file?.uri === pending.uri && this.pending.has(pending) && pending.expiresAt > Date.now()) {
            pendingFiles.push(file)
          }
        }
        if (pendingFiles.length > 0) {
          return ambiguousWithCurrent(pendingFiles, list)
        }
      }
      return keep()
    }

    // Keep replacements for a confirmed sandbox binding scoped to that sandbox (including across
    // unresolved replacements while the sandbox is unavailable) until an explicit workspace change
    // is supplied; a stale local readContext must never rebind it to a host copy.
    const pinnedSandboxWorkspaceId = currentIdentity?.sandbox
      ? currentIdentity.workspaceId
      : trackedPanel.pinnedSandboxWorkspaceId
    const preferred = pinnedSandboxWorkspaceId && input.workspaceId === undefined
      ? pinnedSandboxWorkspaceId
      : await this.resolvePreferredWorkspace(input.workspaceId, currentIdentity?.workspaceId)
    if (isStale()) return staleSync()

    // Fast path for local bindings staying in the same local workspace: check only whether a
    // pending cross-file jump from this URI also recorded the same open-time contentHash without
    // invoking `sbx` or running a full scan.
    if (currentIdentity && !currentIdentity.sandbox && sourceDiskMatches && preferred === currentIdentity.workspaceId) {
      return keepDiskMatch()
    }

    const allWorkspaces = await this.workspaces(preferred, {
      includeDiscoveredSandboxes: !input.workspaceId || preferred?.startsWith('sbx:') || currentIdentity?.sandbox !== undefined
    })
    if (isStale()) return staleSync()
    const preferredWorkspace = workspaceById(allWorkspaces, preferred)
    if (preferred && !preferredWorkspace && (preferred.startsWith('sbx:') || await this.checkWorkspaceSandboxBlocked(preferred))) {
      return unbind('unresolved', [])
    }
    const currentWorkspace = currentIdentity ? workspaceById(allWorkspaces, currentIdentity.workspaceId) : undefined
    // Never keep a stopped sandbox binding or fall through to a local twin when its sandbox stops.
    if (
      currentIdentity?.sandbox &&
      !currentWorkspace &&
      (!preferredWorkspace || preferredWorkspace.sandbox?.name === currentIdentity.sandbox.name)
    ) {
      return unbind('unresolved', [])
    }
    // Fast path for a still-running sandbox binding staying in the same workspace scope.
    if (
      currentIdentity?.sandbox &&
      currentWorkspace &&
      sourceDiskMatches &&
      (preferred === undefined || (!input.workspaceId && !preferredWorkspace) || matchesWorkspaceId(currentWorkspace, preferred))
    ) {
      return keepDiskMatch(allWorkspaces)
    }

    const scopedSandboxName = preferredWorkspace
      ? (preferredWorkspace.sandbox?.name ?? null)
      : currentIdentity?.sandbox
        ? currentIdentity.sandbox.name
        : undefined
    const scoped = scopedSandboxName !== undefined
      ? allWorkspaces.filter((item) => (item.sandbox?.name ?? null) === scopedSandboxName)
      : allWorkspaces
    const unlistedPairedContext = !input.workspaceId && preferred !== undefined && !preferredWorkspace
    const pairedContext = preferred === undefined || unlistedPairedContext
    const sandboxFirst = pairedContext && !currentIdentity?.sandbox ? scoped.filter(item => item.sandbox) : []
    let workspaces = unlistedPairedContext && !currentIdentity?.sandbox
      ? sandboxFirst
      : (sandboxFirst.length ? sandboxFirst : scoped)
    const sourceInScope = () => Boolean(currentIdentity && workspaceById(workspaces, currentIdentity.workspaceId))
    const collectOpenMatches = () => {
      const workspaceIds = new Set(workspaces.map(item => item.id))
      const matches = new Map<string, LeanDocumentIdentity>()
      for (const [otherPanelId, other] of this.panels) {
        if (otherPanelId === panelId || !other.identity) continue
        if (currentIdentity && other.identity.uri === currentIdentity.uri) continue
        if (!workspaceIds.has(other.identity.workspaceId) || this.removedWorkspaces.has(other.identity.workspaceId)) continue
        if (hash(other.text) === contentHash) matches.set(fileKey(other.identity), other.identity)
      }
      for (const { identity: otherIdentity, text: otherText } of currentExtraOpenDocs()) {
        if (currentIdentity && otherIdentity.uri === currentIdentity.uri) continue
        if (!workspaceIds.has(otherIdentity.workspaceId) || this.removedWorkspaces.has(otherIdentity.workspaceId)) continue
        if (hash(otherText) === contentHash) matches.set(fileKey(otherIdentity), otherIdentity)
      }
      return matches
    }

    if (pairedContext && !currentIdentity?.sandbox) {
      const hint = await this.storedBinding(contentHash, workspaces, { blockStoppedSandbox: true })
      if (isStale()) return staleSync()
      if (hint.status === 'blocked') return unbind('unresolved', [])
      if (hint.status === 'resolved') return rebind(hint.file, 'content-hash', this.jumpForFile(hint.file))
    }
    let disk = await matchWorkspaceContent(input.text, contentHash, workspaces, isStale, {
      preferred: preferredWorkspace,
      exactAcrossAllFiles: true,
      allowFuzzyHeader: sandboxFirst.length > 0,
      excludeUri: sourceInScope() ? currentIdentity?.uri : undefined
    })
    if (isStale()) return staleSync()
    if (sandboxFirst.length && disk.status === 'unmatched' && !collectOpenMatches().size) {
      if (!unlistedPairedContext) {
        workspaces = scoped.filter(item => !item.sandbox)
        if (sourceInScope() && sourceDiskMatches) {
          return keepDiskMatch(workspaces)
        }
        const fallback = await matchWorkspaceContent(input.text, contentHash, workspaces, isStale, {
          exactAcrossAllFiles: true,
          allowFuzzyHeader: false,
          excludeUri: sourceInScope() ? currentIdentity?.uri : undefined
        })
        if (isStale()) return staleSync()
        disk = fallback.status === 'unmatched'
          ? { ...fallback, candidates: [...disk.candidates, ...fallback.candidates].slice(0, candidateLimit) }
          : fallback
      }
    } else if (
      !input.workspaceId &&
      !currentIdentity?.sandbox &&
      !canKeepSource &&
      preferredWorkspace &&
      !preferredWorkspace.sandbox &&
      (disk.status === 'unmatched' || disk.status === 'unresolved') &&
      !collectOpenMatches().size
    ) {
      const discovered = (await this.sandboxResolver.discoverWorkspaces()).filter(item => !this.removedWorkspaces.has(item.id))
      if (isStale()) return staleSync()
      if (discovered.length) {
        workspaces = discovered
        const sbxHint = await this.storedBinding(contentHash, discovered, { blockStoppedSandbox: true })
        if (isStale()) return staleSync()
        if (sbxHint.status === 'blocked') return unbind('unresolved', [])
        if (sbxHint.status === 'resolved') return rebind(sbxHint.file, 'content-hash', this.jumpForFile(sbxHint.file))
        const fallback = await matchWorkspaceContent(input.text, contentHash, discovered, isStale, {
          exactAcrossAllFiles: true,
          allowFuzzyHeader: true
        })
        if (isStale()) return staleSync()
        disk = fallback.status === 'unmatched'
          ? { ...fallback, candidates: [...fallback.candidates, ...disk.candidates].slice(0, candidateLimit) }
          : fallback
      }
    }
    if (disk.status === 'ambiguous' || disk.status === 'unresolved') return unbind(disk.status, disk.candidates)
    const files = disk.candidates
    const exact = disk.status === 'resolved' && disk.tier === 'content-hash' ? [disk.file] : []

    const keepOrUnbind = async () => {
      if (!canKeepSource || !currentIdentity || !sourceInScope()) return unbind('unresolved', files)
      const ownPending = findOwnPending()
      if (ownPending.length > 0) {
        const pendingFiles: LeanFileCandidate[] = []
        for (const pending of ownPending) {
          const workspace = workspaceById(workspaces, pending.workspaceId)
          const file = workspace && await workspaceFile(workspace, pending.relativePath)
          if (isStale()) return staleSync()
          if (file?.uri === pending.uri && this.pending.has(pending) && pending.expiresAt > Date.now()) {
            pendingFiles.push(file)
          }
        }
        if (pendingFiles.length > 0) return ambiguousWithCurrent(pendingFiles, workspaces)
      }
      return keep()
    }

    // Combine exact on-disk matches with live open-buffer matches (re-read synchronously after
    // async path resolution) so pending jumps, unsaved open buffers, and on-disk files are all
    // checked together and any conflict fails closed as ambiguous.
    const resolvedOpenFiles = new Map<string, LeanFileCandidate | null>()
    const resolveOpenFile = async (matched: LeanDocumentIdentity): Promise<LeanFileCandidate | null> => {
      const key = fileKey(matched)
      if (resolvedOpenFiles.has(key)) return resolvedOpenFiles.get(key) ?? null
      const workspace = workspaceById(workspaces, matched.workspaceId)
      const file = workspace ? await workspaceFile(workspace, matched.relativePath) : null
      const valid = file?.uri === matched.uri ? file : null
      resolvedOpenFiles.set(key, valid)
      return valid
    }
    let unresolvedOpenChurn = false
    let liveOpenCandidates: LeanFileCandidate[] = []
    for (let pass = 0; pass < 3; pass++) {
      unresolvedOpenChurn = false
      const openMatches = collectOpenMatches()
      if (openMatches.size === 0) {
        liveOpenCandidates = []
        break
      }
      for (const matched of openMatches.values()) {
        await resolveOpenFile(matched)
        if (isStale()) return staleSync()
      }
      const liveMatches = collectOpenMatches()
      liveOpenCandidates = []
      for (const key of liveMatches.keys()) {
        if (!resolvedOpenFiles.has(key)) {
          unresolvedOpenChurn = true
          break
        }
        const file = resolvedOpenFiles.get(key)
        if (file) liveOpenCandidates.push(file)
      }
      if (!unresolvedOpenChurn) break
    }
    if (unresolvedOpenChurn) {
      return unbind('ambiguous', exact)
    }
    const allExact = new Map<string, LeanFileCandidate>()
    for (const file of exact) allExact.set(fileKey(file), file)
    for (const file of liveOpenCandidates) allExact.set(fileKey(file), file)
    if (allExact.size > 1) {
      return unbind('ambiguous', [...allExact.values()].sort((a, b) => b.mtimeMs - a.mtimeMs))
    }
    const consumeJumpForSyncTarget = (target: LeanFileCandidate): { tier: LeanDocumentIdentity['resolutionTier']; jump: LeanPendingJump | null } => {
      this.prunePending()
      if (currentIdentity) {
        // A bound panel switching files may only consume a pending jump originated by itself
        // (never steal a pending jump queued by a different file/tab).
        const matchedOwn = panelJumps.find((item) =>
          this.pending.has(item) &&
          item.expiresAt > Date.now() &&
          item.uri === target.uri &&
          item.workspaceId === target.workspaceId &&
          item.originUri === currentIdentity.uri
        )
        if (matchedOwn) return { tier: 'pending-open', jump: this.consumeJump(matchedOwn) }
        return { tier: 'content-hash', jump: null }
      }
      // An unbound panel opening a file may consume any matching pending jump for that destination.
      const matchedPending = [...this.pending].find((item) =>
        item.expiresAt > Date.now() &&
        item.uri === target.uri &&
        item.workspaceId === target.workspaceId
      )
      if (matchedPending) return { tier: 'pending-open', jump: this.consumeJump(matchedPending) }
      return { tier: 'content-hash', jump: null }
    }
    if (allExact.size === 1) {
      const [only] = allExact.values()
      if (sourceCouldConflict && sourceInScope()) {
        return ambiguousWithCurrent([only], workspaces)
      }
      // Prefer the deepest registered local workspace for the matched URI (matching locateUris)
      // so nested workspaces claim their own files and preserve their pending jumps.
      const deepestWorkspaces = workspaces.filter(item => item.sandbox?.name === only.sandbox?.name).sort((a, b) => b.root.length - a.root.length)
      const target = (await this.locateIn(only.uri, deepestWorkspaces)) ?? only
      if (isStale()) return staleSync()
      // If this bound panel has an ownPending jump to a DIFFERENT URI whose open-time bytes
      // matched input.text (e.g. target C changed on disk while project file B acquired C's
      // open-time bytes), refuse to guess B and fail closed as ambiguous.
      const conflictingOwnPending = findOwnPending().filter((item) => item.uri !== target.uri)
      if (conflictingOwnPending.length > 0) {
        const candidates: LeanFileCandidate[] = [target]
        for (const pending of conflictingOwnPending) {
          const workspace = workspaceById(workspaces, pending.workspaceId)
          const file = workspace && await workspaceFile(workspace, pending.relativePath)
          if (isStale()) return staleSync()
          if (file?.uri === pending.uri && !candidates.some((c) => c.uri === file.uri)) {
            candidates.push(file)
          }
        }
        return unbind('ambiguous', candidates)
      }
      const matchedInLiveOpen = liveOpenCandidates.some((c) => c.uri === target.uri)
      const stillLive = matchedInLiveOpen
        ? hasOpenBufferContent(target) || await hasLiveContent(target)
        : await hasLiveContent(target)
      if (isStale()) return staleSync()
      if (!stillLive) return keepOrUnbind()
      for (const key of collectOpenMatches().keys()) {
        if (key !== fileKey(target)) return unbind('ambiguous', [target])
      }
      const { tier, jump } = consumeJumpForSyncTarget(target)
      return rebind(target, tier, jump)
    }

    if (disk.status === 'resolved' && disk.tier === 'fuzzy-header') {
      const text = await readFile(disk.file.filePath, 'utf8').catch(() => null)
      if (isStale()) return staleSync()
      if (text !== null && headerFingerprint(text) === headerFingerprint(input.text)) {
        return rebind(disk.file, 'fuzzy-header', null)
      }
    }

    // Only keep the previous binding when the replacement text is plausibly an edit/merge of the
    // currently bound file and no matching pending jump from this URI conflicts with it.
    return keepOrUnbind()
  }

  removeWorkspace(workspaceId: string): void {
    this.removedWorkspaces.add(workspaceId)
    if (this.focusedWorkspaceId === workspaceId) this.focusedWorkspaceId = undefined
    for (const [panelId, panel] of this.panels) {
      if (panel.workspaceId === workspaceId || panel.identity?.workspaceId === workspaceId) {
        this.bumpGeneration(panelId)
        this.panels.delete(panelId)
      }
    }
    for (const entry of this.pending) {
      if (entry.workspaceId === workspaceId) this.pending.delete(entry)
    }
  }
}
