import { constants } from 'node:fs'
import { open, readFile, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { FileIdentity, leanFilePath } from './file-identity'
import {
  buildSbxExecArgs, containerUriToHostUri, findLeanProjectRoot, hostPathToContainerPath, hostUriToContainerUri,
  isLocalHostId, requiresSandbox
} from './sandbox'
import { StdioLspClient } from './lsp-client'
import { LeanRpcSessionManager } from './rpc-client'
import type {
  LeanCompletionItem, LeanDefinitionResult, LeanDiagnostic, LeanDocumentIdentity, LeanExternalPeekResult,
  LeanFileProgress, LeanHoverResult, LeanLocation, LeanNavigationSource, LeanPlainGoalResult, LeanPlainTermGoalResult, LeanReferenceItem,
  LeanRpcInfoResult, LeanSandboxInfo, LeanSymbolItem, LspPosition, LspRange
} from './protocol'

type PostChannel = 'diagnostics' | 'fileProgress'

interface Document {
  text: string
  version: number
  panelIds: Set<string>
  posts?: Partial<Record<PostChannel, { at: number; timer?: ReturnType<typeof setTimeout> }>>
  diagnostics?: { uri: string; version?: number; diagnostics: LeanDiagnostic[] }
  progress?: { uri: string; processing: LeanFileProgress[]; done: boolean }
}

interface Session {
  client?: StdioLspClient
  starting?: Promise<StdioLspClient>
  ready?: Promise<StdioLspClient>
  initialized: boolean
}

interface Workspace {
  root: string
  workspaceRoots: Set<string>
  hostId?: string | null
  sandbox?: LeanSandboxInfo
  documents: Map<string, Document>
  session?: Session
  stopping?: Promise<void>
  removed: boolean
}

type Markup = string | { value: string; language?: string; kind?: string }
type Hover = { contents: Markup | Markup[]; range?: LspRange }
type Location = { uri: string; range: LspRange }
type LocationLink = {
  targetUri: string
  targetRange: LspRange
  targetSelectionRange?: LspRange
  originSelectionRange?: LspRange
}
type WorkspaceFile = Pick<LeanDocumentIdentity, 'uri' | 'filePath' | 'workspaceId' | 'workspaceRoot' | 'relativePath' | 'hostId' | 'sandbox'>
type TargetFile = { uri: string; filePath: string; workspace?: WorkspaceFile; sandboxName?: string; canonicalPath?: string }
type NavigationTarget = { location: LeanLocation & ReturnType<typeof targetMetadata>; file?: TargetFile }
type NavigationOptions = { peekOnly?: boolean; openIfCrossFile?: boolean; openInEditor?: boolean }

type RawDiagnostic = Omit<LeanDiagnostic, 'severity'> & { severity?: number }
type RawSymbol = LeanSymbolItem | { name: string; kind: number; location: Location; containerName?: string }
type RawCompletion = Omit<LeanCompletionItem, 'documentation'> & {
  documentation?: Markup
  textEdit?: { newText: string }
}

// Orca allows 256 KiB and 200 posts per 10 s to the editor frame.
const postIntervalMs = 200
const maxDiagnostics = 500
const maxDiagnosticMessage = 4_000

const sandboxNotRunning = 'Sandbox not running for this workspace'

function sessionKey(projectRoot: string, sandbox?: LeanSandboxInfo): string {
  return JSON.stringify([sandbox?.name ?? null, projectRoot])
}

function isPairedTarget(workspace: WorkspaceFile | undefined): boolean {
  return Boolean(
    workspace && (workspace.workspaceId.startsWith('sbx:') ||
      (workspace.sandbox && !isLocalHostId(workspace.hostId)))
  )
}

function toServerUri({ sandbox }: { sandbox?: LeanSandboxInfo }, uri: string): string {
  return sandbox ? hostUriToContainerUri(uri, sandbox) : uri
}

function fromServerUri({ sandbox }: { sandbox?: LeanSandboxInfo }, uri: string): string {
  return sandbox ? containerUriToHostUri(uri, sandbox) ?? uri : uri
}

function sandboxLeanPath(uri: string): string | null {
  try {
    const url = new URL(uri)
    if (url.protocol !== 'file:' || url.host || url.search || url.hash) return null
    const file = fileURLToPath(url)
    return path.posix.isAbsolute(file) && !file.includes('\0') && /\.lean$/i.test(file) ? path.posix.normalize(file) : null
  } catch {
    return null
  }
}

function commandLine(setting: unknown): [string, ...string[]] {
  if (typeof setting !== 'string' || !setting.trim()) return ['lake', 'env', 'lean', '--server']
  const args: string[] = []
  let token = ''
  let started = false
  let quote = ''
  for (let i = 0; i < setting.length; i++) {
    const character = setting[i]
    if (character === quote) {
      quote = ''
    } else if (!quote && /\s/.test(character)) {
      if (started) args.push(token)
      token = ''
      started = false
      continue
    } else if (!quote && (character === '"' || character === "'")) {
      quote = character
    } else if (character === '\\' && quote !== "'" && i + 1 < setting.length &&
        (quote ? /["\\]/ : /[\s"'\\]/).test(setting[i + 1])) {
      token += setting[++i]
    } else {
      token += character
    }
    started = true
  }
  if (started) args.push(token)
  if (quote || !args[0] || setting.includes('\0')) throw new Error('Invalid Lean language server command')
  return [args[0], ...args.slice(1)]
}

function markup(content: Markup): string {
  if (typeof content === 'string') return content
  if (content.language) {
    const fence = '```'
    return `${fence}${content.language}\n${content.value}\n${fence}`
  }
  return content.value
}

function symbol(item: RawSymbol): LeanSymbolItem {
  if ('location' in item) {
    return { name: item.name, kind: item.kind, range: item.location.range, selectionRange: item.location.range }
  }
  const { name, kind, range, selectionRange, detail, children } = item
  return { name, kind, range, selectionRange, detail, children: children?.map(symbol) }
}

function normalizeLocation(raw: Location | LocationLink): LeanLocation {
  if ('targetUri' in raw) {
    return { uri: raw.targetUri, range: raw.targetSelectionRange ?? raw.targetRange,
      targetRange: raw.targetRange, originSelectionRange: raw.originSelectionRange }
  }
  return { uri: raw.uri, range: raw.range }
}

function contains({ start, end }: LspRange, position: LspPosition): boolean {
  const compare = (a: LspPosition, b: LspPosition) => a.line - b.line || a.character - b.character
  return compare(start, position) <= 0 && (compare(position, end) < 0 ||
    (compare(start, end) === 0 && compare(position, start) === 0))
}

function sameRange(a: LspRange, b: LspRange): boolean {
  return a.start.line === b.start.line && a.start.character === b.start.character &&
    a.end.line === b.end.line && a.end.character === b.end.character
}

function targetMetadata(uri: string, file?: TargetFile) {
  const workspace = file?.workspace
  const targetKind = workspace && /(?:^|\/)\.lake\/packages\//.test(workspace.relativePath) ? 'dependency' : workspace ? 'workspace' : 'external'
  const filePath = file?.filePath ?? leanFilePath(uri)
  return { targetKind, isExternal: !workspace, workspaceId: workspace?.workspaceId,
    relativePath: workspace?.relativePath ?? (filePath ? path.basename(filePath) : uri) } as const
}

function peekLines(filePath: string, lines: string[], line: number, contextLines: number, capped = false): LeanExternalPeekResult | null {
  if (!Number.isSafeInteger(line) || line < 0 || !Number.isSafeInteger(contextLines)) return null
  if (capped && line >= lines.length) return null
  const context = Math.max(0, Math.min(200, contextLines))
  const target = Math.min(line, lines.length - 1)
  const startLine = Math.max(0, target - context)
  const endLine = Math.min(lines.length - 1, target + context)
  const selected = lines.slice(startLine, endLine + 1)
  return {
    uri: pathToFileURL(filePath).href, filePath, displayName: path.basename(filePath),
    line: target, character: 0, startLine, endLine, lines: selected.map((text) => text.slice(0, 2048)),
    truncated: capped || startLine > 0 || endLine + 1 < lines.length || selected.some((text) => text.length > 2048)
  }
}

export async function readExternalFile(
  uri: string,
  line = 0,
  contextLines = 12,
  expectedCanonicalPath?: string
): Promise<LeanExternalPeekResult | null> {
  const rawPath = leanFilePath(uri)
  if (!rawPath || !Number.isSafeInteger(line) || line < 0 || !Number.isSafeInteger(contextLines)) return null
  const byteLimit = 2 * 1024 * 1024
  try {
    const filePath = await realpath(rawPath)
    if (path.extname(filePath).toLowerCase() !== '.lean') return null
    if (expectedCanonicalPath && filePath !== expectedCanonicalPath) return null
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      const info = await handle.stat()
      if (!info.isFile()) return null
      const bytes = Buffer.alloc(Math.min(info.size, byteLimit) + 1)
      let total = 0
      while (total < bytes.length) {
        const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total)
        if (!bytesRead) break
        total += bytesRead
      }
      const capped = total > byteLimit
      const lines = bytes.subarray(0, Math.min(total, byteLimit)).toString('utf8').split(/\r?\n/)
      if (capped) lines.pop()
      return peekLines(filePath, lines, line, contextLines, capped)
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

export class LspManager {
  private readonly workspaces = new Map<string, Workspace>()
  private readonly panelWorkspaces = new Map<string, Workspace>()
  private readonly bindings = new Map<string, LeanDocumentIdentity>()
  private readonly allowedExternalTargets = new Map<string, Map<string, TargetFile>>()
  private readonly navigationGenerations = new Map<string, number>()
  private readonly inFlightOpensByOrigin = new Map<LeanDocumentIdentity, Set<ReturnType<FileIdentity['queueJump']>>>()
  private readonly unconsumedJumpsByPanel = new Map<string, Set<ReturnType<FileIdentity['queueJump']>>>()
  private readonly protectedReplacementJumps = new Map<ReturnType<FileIdentity['queueJump']>, number>()
  private readonly rpc = new LeanRpcSessionManager()
  private readonly orca: OrcaWorkerApi
  private readonly identity: FileIdentity
  private disposed = false
  private statusBarUpdate = Promise.resolve()
  private lastStatus?: { text: string; tone: string }
  constructor(orca: OrcaWorkerApi, identity: FileIdentity) {
    this.orca = orca
    this.identity = identity
  }

  private getDocument(panelId: string) {
    const identity = this.bindings.get(panelId)
    const workspace = this.panelWorkspaces.get(panelId)
    const document = identity && workspace?.documents.get(identity.uri)
    return identity && workspace && document ? { identity, workspace, document } : null
  }

  prepareForReplacement(panelId: string): {
    jumps: Array<ReturnType<FileIdentity['queueJump']>>
    release: () => void
  } {
    // Bump navigation generation so no in-flight lookup can start a new editor.open while the
    // replacement scan runs, while protecting this panel's already-queued jumps (including an
    // editor.open whose successful reply arrives mid-scan) until the replacement check finishes.
    const next = (this.navigationGenerations.get(panelId) ?? 0) + 1
    this.navigationGenerations.set(panelId, next)
    const jumps = new Set<ReturnType<FileIdentity['queueJump']>>()
    const origin = this.bindings.get(panelId)
    if (origin) {
      for (const entry of this.inFlightOpensByOrigin.get(origin) ?? []) jumps.add(entry)
    }
    for (const entry of this.unconsumedJumpsByPanel.get(panelId) ?? []) jumps.add(entry)
    const list = [...jumps]
    for (const entry of list) {
      this.protectedReplacementJumps.set(entry, (this.protectedReplacementJumps.get(entry) ?? 0) + 1)
    }
    let released = false
    return {
      jumps: list,
      release: () => {
        if (released) return
        released = true
        for (const entry of list) {
          const count = (this.protectedReplacementJumps.get(entry) ?? 0) - 1
          if (count > 0) this.protectedReplacementJumps.set(entry, count)
          else this.protectedReplacementJumps.delete(entry)
        }
      }
    }
  }

  private nextNavigation(panelId: string): number {
    this.cancelInFlightForOrigin(this.bindings.get(panelId))
    const next = (this.navigationGenerations.get(panelId) ?? 0) + 1
    this.navigationGenerations.set(panelId, next)
    return next
  }

  private isLatestNavigation(origin: LeanDocumentIdentity, generation: number): boolean {
    return this.bindings.get(origin.panelId) === origin &&
      this.navigationGenerations.get(origin.panelId) === generation
  }

  private cancelInFlightForOrigin(origin: LeanDocumentIdentity | undefined): void {
    if (!origin) return
    const entries = this.inFlightOpensByOrigin.get(origin)
    if (!entries) return
    this.inFlightOpensByOrigin.delete(origin)
    for (const entry of entries) this.identity.cancelJump(entry)
  }

  private cancelUnconsumedForPanel(panelId: string): void {
    const entries = this.unconsumedJumpsByPanel.get(panelId)
    if (!entries) return
    this.unconsumedJumpsByPanel.delete(panelId)
    for (const entry of entries) this.identity.cancelJump(entry)
  }

  private trackPendingJump(origin: LeanDocumentIdentity, entry: ReturnType<FileIdentity['queueJump']>): void {
    let entries = this.inFlightOpensByOrigin.get(origin)
    if (!entries) {
      entries = new Set()
      this.inFlightOpensByOrigin.set(origin, entries)
    }
    const now = Date.now()
    for (const existing of entries) {
      if (existing.expiresAt <= now) entries.delete(existing)
    }
    entries.add(entry)
  }

  private untrackPendingJump(
    origin: LeanDocumentIdentity,
    entry: ReturnType<FileIdentity['queueJump']>,
    cancel: boolean,
    forceCancel = false
  ): void {
    const entries = this.inFlightOpensByOrigin.get(origin)
    if (entries) {
      entries.delete(entry)
      if (!entries.size) this.inFlightOpensByOrigin.delete(origin)
    }
    if (cancel && (forceCancel || !this.protectedReplacementJumps.has(entry))) {
      this.identity.cancelJump(entry)
    } else {
      let panelEntries = this.unconsumedJumpsByPanel.get(origin.panelId)
      if (!panelEntries) {
        panelEntries = new Set()
        this.unconsumedJumpsByPanel.set(origin.panelId, panelEntries)
      }
      const now = Date.now()
      for (const existing of panelEntries) {
        if (existing.expiresAt <= now) panelEntries.delete(existing)
      }
      panelEntries.add(entry)
    }
  }

  openDocuments(): Array<{ identity: LeanDocumentIdentity; text: string }> {
    const out: Array<{ identity: LeanDocumentIdentity; text: string }> = []
    for (const identity of this.bindings.values()) {
      const text = this.panelWorkspaces.get(identity.panelId)?.documents.get(identity.uri)?.text
      if (text !== undefined) out.push({ identity, text })
    }
    return out
  }

  bind(identity: LeanDocumentIdentity, text: string, version: number): void {
    if (this.disposed) return
    if (!identity.sandbox && requiresSandbox(identity.hostId, identity.filePath)) {
      this.close(identity.panelId)
      this.orca.panels.post('lean.serverStatus', { state: 'error', message: sandboxNotRunning, workspaceId: identity.workspaceId },
        { panel: identity.panelId })
      return
    }
    const projectRoot = findLeanProjectRoot(identity.filePath, identity.workspaceRoot)
    const key = sessionKey(projectRoot, identity.sandbox)
    let workspace = this.workspaces.get(key)
    const prior = this.getDocument(identity.panelId)
    if (prior?.identity.uri === identity.uri && prior.workspace === workspace && prior.identity.workspaceRoot === identity.workspaceRoot) {
      this.cancelInFlightForOrigin(prior.identity)
      this.nextNavigation(identity.panelId)
      this.bindings.set(identity.panelId, identity)
      this.allowedExternalTargets.delete(identity.panelId)
      if (prior.document.text !== text) this.change(identity.panelId, text, version)
      return
    }
    this.close(identity.panelId)
    // Detach any prior URI's unconsumed jumps from this panel so a later replacement on the new
    // URI cannot inherit them (leaving the entries in FileIdentity.pending for separate tabs).
    this.unconsumedJumpsByPanel.delete(identity.panelId)
    if (!workspace) {
      workspace = { root: projectRoot, sandbox: identity.sandbox, hostId: identity.hostId,
        workspaceRoots: new Set(), documents: new Map(), removed: false }
      this.workspaces.set(key, workspace)
    }
    if (workspace.removed) return
    workspace.workspaceRoots.add(identity.workspaceRoot)
    this.panelWorkspaces.set(identity.panelId, workspace)
    this.bindings.set(identity.panelId, identity)
    const existing = workspace.documents.get(identity.uri)
    if (existing) {
      existing.panelIds.add(identity.panelId)
      if (existing.diagnostics) this.orca.panels.post('lean.diagnostics', existing.diagnostics, { panel: identity.panelId })
      if (existing.progress) this.orca.panels.post('lean.fileProgress', existing.progress, { panel: identity.panelId })
    } else {
      const document = { text, version: Math.max(version, 1), panelIds: new Set([identity.panelId]) }
      workspace.documents.set(identity.uri, document)
      if (workspace.session?.initialized) this.didOpen(workspace.session.client!, toServerUri(workspace, identity.uri), document)
    }
    void this.ensureClient(workspace).catch(() => undefined)
  }

  change(panelId: string, text: string, version: number): number | undefined {
    const binding = this.getDocument(panelId)
    if (!binding) return undefined
    // Keep already-completed unconsumed jumps intact across local edits so a delayed
    // host onReplace for a byte-identical target still detects the pending jump.
    this.nextNavigation(panelId)
    const { workspace, document, identity } = binding
    document.text = text
    document.version = Math.max(document.version + 1, version)
    if (workspace.session?.initialized) {
      workspace.session.client?.notify('textDocument/didChange', {
        textDocument: { uri: toServerUri(workspace, identity.uri), version: document.version },
        contentChanges: [{ text }]
      })
    }
    return document.version
  }

  close(panelId: string): void {
    const binding = this.getDocument(panelId)
    this.cancelInFlightForOrigin(binding?.identity)
    this.nextNavigation(panelId)
    this.panelWorkspaces.delete(panelId)
    this.bindings.delete(panelId)
    this.allowedExternalTargets.delete(panelId)
    if (!binding) return
    const { workspace, document, identity } = binding
    document.panelIds.delete(panelId)
    if (document.panelIds.size) return
    this.clearPostTimers(document)
    workspace.documents.delete(identity.uri)
    if (workspace.session?.initialized) this.didClose(workspace.session.client!, toServerUri(workspace, identity.uri))
    this.updateStatusBar()
  }

  private didOpen(client: StdioLspClient, uri: string, document: Document): void {
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'lean4', version: document.version, text: document.text }
    })
  }

  private didClose(client: StdioLspClient, uri: string): void {
    this.rpc.releaseUri(uri, client)
    client.notify('textDocument/didClose', { textDocument: { uri } })
  }

  private async ensureClient(workspace: Workspace): Promise<StdioLspClient> {
    if (workspace.stopping) await workspace.stopping
    if (workspace.removed || this.disposed) throw new Error('Lean workspace is closed')
    if (workspace.session?.ready) return workspace.session.ready
    const session: Session = { initialized: false }
    workspace.session = session
    // Callers can share initialization, including a failure and its cleanup.
    session.starting = this.start(workspace, session)
    session.ready = session.starting.catch(async (error: unknown) => {
      if (workspace.session === session) {
        this.orca.log(`Lean 4 language server failed: ${String(error)}`)
        this.serverStatus(workspace, 'error', error instanceof Error ? error.message : 'Lean 4 language server failed to start')
        await this.stop(workspace)
      }
      throw error
    })
    return session.ready
  }

  private async start(workspace: Workspace, session: Session): Promise<StdioLspClient> {
    const { sandbox, root } = workspace
    if (!sandbox && requiresSandbox(workspace.hostId, root)) throw new Error(sandboxNotRunning)
    const serverRoot = sandbox ? hostPathToContainerPath(root, sandbox.hostMount, sandbox.containerMount) : root
    if (!serverRoot) throw new Error('Lean project root is outside the sandbox mount')
    const setting = await this.orca.settings.get('serverCommand')
    const [cmd, ...cmdArgs] = commandLine(setting)
    const args = sandbox ? buildSbxExecArgs(sandbox.name, serverRoot, cmd, cmdArgs) : cmdArgs
    if (sandbox && !await this.identity.sandboxResolver.isSandboxRunning(sandbox.name, true)) throw new Error(sandboxNotRunning)
    if (workspace.session !== session || workspace.removed || this.disposed) throw new Error('Lean workspace is closed')
    const client = new StdioLspClient({
      command: sandbox ? 'sbx' : cmd, args, cwd: sandbox ? os.tmpdir() : root,
      onStderr: (text) => {
        if (text.trim()) this.orca.log(`[lean-lsp stderr] ${text.trim()}`)
      },
      onNotification: (method, params) => {
        if (workspace.session !== session) return
        try {
          this.notification(workspace, method, params)
        } catch {
          this.orca.log(`Lean 4 ignored an invalid ${method} notification`)
        }
      },
      onExit: () => {
        if (workspace.session === session && session.initialized) {
          this.serverStatus(workspace, 'error', 'Lean 4 language server exited')
          void this.stop(workspace)
        }
      }
    })
    session.client = client
    this.serverStatus(workspace, 'starting')
    client.start()
    const rootUri = pathToFileURL(serverRoot).href
    await client.request('initialize', {
      processId: sandbox ? null : process.pid,
      rootUri,
      capabilities: {
        general: { positionEncodings: ['utf-16'] },
        textDocument: {
          hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: { linkSupport: true },
          typeDefinition: { linkSupport: true },
          declaration: { linkSupport: true },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          publishDiagnostics: { versionSupport: true },
          completion: { completionItem: { documentationFormat: ['markdown', 'plaintext'] } }
        }
      }
    })
    if (workspace.session !== session) throw new Error('Lean workspace is closed')
    client.notify('initialized', {})
    session.initialized = true
    for (const [uri, document] of workspace.documents) this.didOpen(client, toServerUri(workspace, uri), document)
    this.serverStatus(workspace, 'ready')
    return client
  }

  private stop(workspace: Workspace): Promise<void> {
    if (workspace.stopping) return workspace.stopping
    const session = workspace.session
    const client = session?.client
    workspace.session = undefined
    if (client) this.rpc.invalidateClient(client)
    for (const [uri, document] of workspace.documents) this.clearResults(uri, document)
    this.updateStatusBar()
    workspace.stopping = Promise.all([client?.stop(), session?.starting?.catch(() => undefined)])
      .then(() => {}).finally(() => { workspace.stopping = undefined })
    return workspace.stopping
  }

  async restartServer(workspaceRoot?: string): Promise<boolean> {
    const targets = [...this.workspaces.values()].filter((workspace) =>
      !workspace.removed && (!workspaceRoot || workspace.workspaceRoots.has(workspaceRoot)))
    const results = await Promise.all(targets.map(async (workspace) => {
      await this.stop(workspace)
      if (!workspace.documents.size || workspace.removed || this.disposed) return false
      return this.ensureClient(workspace).then(() => true, () => false)
    }))
    return results.some(Boolean)
  }

  async removeWorkspace(root: string, sandboxName?: string): Promise<void> {
    for (const [panelId, identity] of this.bindings) {
      if (identity.workspaceRoot === root && (sandboxName === undefined || identity.sandbox?.name === sandboxName)) {
        this.close(panelId)
      }
    }
    await Promise.all([...this.workspaces].map(async ([key, workspace]) => {
      if (sandboxName !== undefined && workspace.sandbox?.name !== sandboxName) return
      if (!workspace.workspaceRoots.delete(root)) return
      if (!workspace.workspaceRoots.size) {
        workspace.removed = true
        this.workspaces.delete(key)
      }
      await this.stop(workspace)
      if (!workspace.removed && workspace.documents.size && !this.disposed) await this.ensureClient(workspace)
    }))
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    this.protectedReplacementJumps.clear()
    for (const origin of [...this.inFlightOpensByOrigin.keys()]) this.cancelInFlightForOrigin(origin)
    for (const panelId of [...this.unconsumedJumpsByPanel.keys()]) this.cancelUnconsumedForPanel(panelId)
    this.navigationGenerations.clear()
    this.panelWorkspaces.clear()
    this.bindings.clear()
    this.allowedExternalTargets.clear()
    this.rpc.disposeAll()
    for (const workspace of this.workspaces.values()) {
      for (const document of workspace.documents.values()) this.clearPostTimers(document)
      workspace.documents.clear()
    }
    await Promise.all([...this.workspaces.values()].map((workspace) => this.stop(workspace)))
    this.workspaces.clear()
    await this.statusBarUpdate
  }

  async restartFile(panelId: string): Promise<boolean> {
    const binding = this.getDocument(panelId)
    if (!binding) return false
    const { workspace, identity, document } = binding
    const client = await this.ensureClient(workspace)
    if (this.getDocument(panelId)?.document !== document || workspace.session?.client !== client) return false
    this.clearResults(identity.uri, document)
    this.updateStatusBar()
    this.didClose(client, toServerUri(workspace, identity.uri))
    document.version++
    this.didOpen(client, toServerUri(workspace, identity.uri), document)
    return true
  }

  private clearResults(uri: string, document: Document): void {
    this.clearPostTimers(document)
    for (const panel of document.panelIds) {
      if (document.diagnostics) this.orca.panels.post('lean.diagnostics', { uri, diagnostics: [] }, { panel })
      if (document.progress) this.orca.panels.post('lean.fileProgress', { uri, processing: [], done: true }, { panel })
    }
    document.diagnostics = undefined
    document.progress = undefined
  }

  private serverStatus(workspace: Workspace, state: 'starting' | 'ready' | 'error', message?: string): void {
    for (const document of workspace.documents.values()) {
      for (const panel of document.panelIds) {
        this.orca.panels.post('lean.serverStatus', { state, message, workspaceId: this.bindings.get(panel)?.workspaceId }, { panel })
      }
    }
  }

  private clearPostTimers(document: Document): void {
    for (const post of Object.values(document.posts ?? {})) clearTimeout(post.timer)
    document.posts = undefined
  }

  /** Coalesce updates per session, file and channel. Flush immediately when elaboration finishes. */
  private schedulePost(workspace: Workspace, uri: string, channel: PostChannel, immediate = false): void {
    const document = workspace.documents.get(uri)
    if (!document) return
    document.posts ??= {}
    const post = document.posts[channel] ??= { at: 0 }
    if (post.timer) {
      if (!immediate) return
      clearTimeout(post.timer)
    }
    const flush = (): void => {
      post.timer = undefined
      post.at = Date.now()
      if (this.disposed || workspace.removed) return
      if (channel === 'diagnostics' && document.diagnostics) {
        for (const panel of document.panelIds) this.orca.panels.post('lean.diagnostics', document.diagnostics, { panel })
      } else if (channel === 'fileProgress' && document.progress) {
        for (const panel of document.panelIds) this.orca.panels.post('lean.fileProgress', document.progress, { panel })
      }
      this.updateStatusBar()
    }
    const elapsed = Date.now() - post.at
    if (immediate || elapsed >= postIntervalMs) {
      flush()
    } else {
      const timer = setTimeout(flush, postIntervalMs - elapsed)
      timer.unref?.()
      post.timer = timer
    }
  }

  private notification(workspace: Workspace, method: string, params: unknown): void {
    if (method === 'textDocument/publishDiagnostics') {
      const { uri: serverUri, version, diagnostics } = params as { uri: string; version?: number; diagnostics: RawDiagnostic[] }
      const uri = fromServerUri(workspace, serverUri)
      const document = workspace.documents.get(uri)
      if (!document || (version !== undefined && version < document.version)) return
      const severities = ['error', 'warning', 'info', 'hint'] as const
      const normalized = diagnostics.slice(0, maxDiagnostics).map(({ range, severity, message, source, code }) =>
        ({
          range, severity: severities[(severity ?? 1) - 1] ?? 'error',
          message: message.length > maxDiagnosticMessage ? message.slice(0, maxDiagnosticMessage) + '…' : message,
          source, code
        }))
      const payload = { uri, version, diagnostics: normalized }
      document.diagnostics = payload
      this.schedulePost(workspace, uri, 'diagnostics')
    } else if (method === '$/lean/fileProgress') {
      const { textDocument: { uri: serverUri, version }, processing } = params as {
        textDocument: { uri: string; version?: number }; processing: LeanFileProgress[]
      }
      const uri = fromServerUri(workspace, serverUri)
      const document = workspace.documents.get(uri)
      if (!document || (version !== undefined && version < document.version)) return
      const payload = { uri, processing, done: processing.every(({ kind }) => kind === 2) }
      const justFinished = payload.done && !document.progress?.done
      document.progress = payload
      this.schedulePost(workspace, uri, 'fileProgress', justFinished)
    }
  }

  updateStatusBar(): void {
    if (!this.orca.host.has('statusBar.update')) return
    // Serialize calls so a slow host response cannot overwrite a newer status.
    this.statusBarUpdate = this.statusBarUpdate.then(async () => {
      const focused = this.identity.focusedWorkspaceId
      const documents = [...this.workspaces.values()].flatMap((workspace) => [...workspace.documents.values()])
        .filter((document) => !focused || [...document.panelIds].some((panel) => this.bindings.get(panel)?.workspaceId === focused))
      const errors = documents.reduce((count, document) =>
        count + (document.diagnostics?.diagnostics.filter(({ severity }) => severity === 'error').length ?? 0), 0)
      const warnings = documents.reduce((count, document) =>
        count + (document.diagnostics?.diagnostics.filter(({ severity }) => severity === 'warning').length ?? 0), 0)
      const checking = documents.some((document) => document.progress?.done === false)
      const text = checking ? 'Lean 4: Checking...' : errors ? `Lean 4: ${errors} error${errors === 1 ? '' : 's'}` :
        warnings ? `Lean 4: ${warnings} warning${warnings === 1 ? '' : 's'}` : 'Lean 4'
      const tone = checking ? 'accent' : errors ? 'danger' : warnings ? 'warning' : 'neutral'
      if (this.lastStatus?.text === text && this.lastStatus.tone === tone) return
      await this.orca.host.call('statusBar.update', { id: 'lean4-status', text, tone })
      this.lastStatus = { text, tone }
    }).catch(() => undefined)
  }

  private async request<T>(panelId: string, method: string, params: object = {}): Promise<T | null> {
    const binding = this.getDocument(panelId)
    if (!binding) return null
    const { workspace, identity } = binding
    const client = await this.ensureClient(workspace)
    if (this.getDocument(panelId)?.document !== binding.document || workspace.session?.client !== client) return null
    return client.request<T>(method, { textDocument: { uri: toServerUri(workspace, identity.uri) }, ...params })
  }

  private async locateTargetUris(uris: string[], sandbox?: LeanSandboxInfo) {
    // FileIdentity.locateUris resolves container URIs through the sandbox's deepest matching
    // mount (treating deeper :ro mounts as non-writable external peeks).
    return this.identity.locateUris(uris, sandbox)
  }

  private allowPeek(panelId: string, uri: string, file: TargetFile): void {
    let grants = this.allowedExternalTargets.get(panelId)
    if (!grants) {
      grants = new Map()
      this.allowedExternalTargets.set(panelId, grants)
    }
    grants.set(uri, file)
    grants.set(file.uri, file)
  }

  // FileIdentity verifies workspace membership. External files require an LSP response or a prior grant.
  private async resolveTargets(
    origin: LeanDocumentIdentity, locations: LeanLocation[], fromServer: boolean, peekOnly = false
  ): Promise<NavigationTarget[]> {
    const { panelId } = origin
    const uris = [...new Set(locations.map(({ uri }) => uri))]
    const grants = this.allowedExternalTargets.get(panelId)
    const wireUri = (uri: string) => fromServer ? uri : toServerUri(grants?.get(uri)?.workspace ?? origin, uri)
    const isOrigin = (uri: string) => fromServer ? uri === toServerUri(origin, origin.uri) : uri === origin.uri
    const workspaceFiles = await this.locateTargetUris(uris.filter(uri => !isOrigin(uri)).map(wireUri), origin.sandbox)
    if (this.bindings.get(panelId) !== origin) return []
    const resolved = new Map<string, TargetFile>()
    await Promise.all(uris.map(async (uri) => {
      const workspace = isOrigin(uri) ? origin : workspaceFiles.get(wireUri(uri))
      const issued = grants?.get(uri)
      if (!fromServer && origin.sandbox && issued?.sandboxName === origin.sandbox.name) {
        resolved.set(uri, issued)
        return
      }
      if (origin.sandbox && !workspace) {
        const filePath = fromServer && sandboxLeanPath(uri)
        if (filePath) resolved.set(uri, { uri: pathToFileURL(filePath).href, filePath, sandboxName: origin.sandbox.name })
        return
      }
      let filePath = workspace?.filePath
      if (!filePath) {
        if (!fromServer && !issued) return
        const rawPath = leanFilePath(uri)
        if (!rawPath) return
        filePath = await realpath(rawPath).catch(() => undefined)
        if (!filePath || path.extname(filePath) !== '.lean' || (!fromServer && filePath !== issued?.filePath)) return
      }
      resolved.set(uri, { uri: pathToFileURL(filePath).href, filePath, workspace })
    }))
    // No grants from an in-flight lookup may survive a rebind, even to the same URI.
    if (this.bindings.get(panelId) !== origin) return []
    return locations.map((raw) => {
      const file = resolved.get(raw.uri)
      const metadata = targetMetadata(raw.uri, file)
      if (file && (peekOnly || metadata.targetKind !== 'workspace' || isPairedTarget(file.workspace) ||
        file.workspace?.sandbox?.hostMount !== origin.sandbox?.hostMount)) {
        this.allowPeek(panelId, raw.uri, file)
      }
      return { file, location: { ...raw, ...metadata, uri: file?.uri ?? raw.uri } }
    })
  }

  private targetBuffer(file: WorkspaceFile): Document | undefined {
    const root = findLeanProjectRoot(file.filePath, file.workspaceRoot)
    return this.workspaces.get(sessionKey(root, file.sandbox))?.documents.get(file.uri)
  }

  private async readTarget(
    origin: LeanDocumentIdentity, file: TargetFile, uri: string, line: number, contextLines: number
  ): Promise<LeanExternalPeekResult | null> {
    if (this.bindings.get(origin.panelId) !== origin) return null
    if (file.sandboxName) {
      if (file.sandboxName !== origin.sandbox?.name) return null
      const peek = await this.identity.sandboxResolver.readSandboxFile(
        file.sandboxName,
        file.filePath,
        line,
        contextLines,
        file.canonicalPath
      )
      if (!peek || this.bindings.get(origin.panelId) !== origin) return null
      // Pin the resolved canonical container path so a retargeted symlink cannot swap files on
      // subsequent reads against the same panel-scoped grant.
      if (!file.canonicalPath) file.canonicalPath = peek.filePath
      return { ...peek, uri: file.uri, targetKind: 'external', relativePath: path.posix.basename(file.filePath), canOpenInEditor: false }
    }
    const hostUri = uri === file.uri ? uri : fromServerUri(file.workspace ?? origin, uri)
    const buffer = file.workspace && this.targetBuffer(file.workspace)
    let peek: LeanExternalPeekResult | null
    if (buffer) {
      // An issued alias may have been retargeted since the lookup.
      if (hostUri !== file.uri) {
        const rawPath = leanFilePath(hostUri)
        if (!rawPath || await realpath(rawPath).catch(() => null) !== file.filePath) return null
      }
      peek = peekLines(file.filePath, buffer.text.split(/\r?\n/), line, contextLines)
    } else {
      peek = await readExternalFile(hostUri, line, contextLines, file.filePath)
    }
    if (!peek || this.bindings.get(origin.panelId) !== origin) return null
    const { targetKind, workspaceId, relativePath } = targetMetadata(uri, file)
    return { ...peek, targetKind, workspaceId, relativePath, ...(isPairedTarget(file.workspace) ? { canOpenInEditor: false } : {}) }
  }

  async readExternalFileForPanel(panelId: string, uri: string, line = 0, contextLines = 12): Promise<LeanExternalPeekResult | null> {
    const origin = this.bindings.get(panelId)
    const file = this.allowedExternalTargets.get(panelId)?.get(uri)
    return origin && file ? this.readTarget(origin, file, uri, line, contextLines) : null
  }

  async hover(panelId: string, position: LspPosition): Promise<LeanHoverResult | null> {
    const hover = await this.request<Hover>(panelId, 'textDocument/hover', { position })
    if (!hover?.contents) return null
    const contents = Array.isArray(hover.contents) ? hover.contents : [hover.contents]
    return { markdown: contents.map(markup).join('\n\n'), range: hover.range }
  }

  private async lookup(
    origin: LeanDocumentIdentity, method: 'definition' | 'declaration' | 'typeDefinition',
    position: LspPosition, peekOnly: boolean
  ): Promise<NavigationTarget[]> {
    const raw = await this.request<Location | LocationLink | (Location | LocationLink)[]>(origin.panelId,
      `textDocument/${method}`, { position })
    if (!raw || this.bindings.get(origin.panelId) !== origin) return []
    const locations = (Array.isArray(raw) ? raw : [raw]).map(normalizeLocation)
    const targets = await this.resolveTargets(origin, locations, true, peekOnly)
    const distinct = new Map<string, NavigationTarget>()
    for (const target of targets) {
      const { uri, range: { start, end } } = target.location
      const key = JSON.stringify([uri, start.line, start.character, end.line, end.character])
      const prior = distinct.get(key)
      if (prior) {
        prior.location.targetRange ??= target.location.targetRange
        prior.location.originSelectionRange ??= target.location.originSelectionRange
      } else {
        distinct.set(key, target)
      }
    }
    return [...distinct.values()]
  }

  async navigate(
    panelId: string, position: LspPosition, source: LeanNavigationSource, options: NavigationOptions = {}
  ): Promise<LeanDefinitionResult> {
    const origin = this.bindings.get(panelId)
    if (!origin) return { kind: 'none', source, message: 'No Lean document is bound to this editor.' }
    const generation = this.nextNavigation(panelId)
    const peekOnly = source === 'peekDefinition' || options.peekOnly === true
    const method = source === 'peekDefinition' ? 'definition' : source
    let targets = await this.lookup(origin, method, position, peekOnly)
    if (!this.isLatestNavigation(origin, generation)) return { kind: 'none', source }
    const single = targets.length === 1 ? targets[0].location : undefined
    const atDefinition = single?.uri === origin.uri && (
      contains(single.range, position) ||
      (single.targetRange !== undefined && contains(single.targetRange, position)) ||
      (single.originSelectionRange !== undefined && sameRange(single.originSelectionRange, single.range))
    )
    if (method === 'definition' && (!targets.length || atDefinition)) {
      targets = await this.lookup(origin, 'typeDefinition', position, peekOnly)
      if (!this.isLatestNavigation(origin, generation)) return { kind: 'none', source }
      if (!targets.length) return { kind: 'none', source, message: atDefinition ? 'Already at definition' : 'No definition found' }
      if (source !== 'peekDefinition') source = 'typeDefinition'
    }
    if (!targets.length) {
      return { kind: 'none', source, message: method === 'declaration' ? 'No declaration found' : 'No type definition found' }
    }
    if (targets.length === 1) return this.openTarget(origin, generation, targets[0], source, { ...options, peekOnly })
    const locations = await Promise.all(targets.map(async ({ file, location }) => {
      const preview = file && await this.readTarget(origin, file, location.uri, location.range.start.line, 0)
      return { ...location, preview: preview?.lines[0]?.trim() ?? '' }
    }))
    return this.isLatestNavigation(origin, generation) ? { kind: 'multiple', locations, source } : { kind: 'none', source }
  }

  async openLocation(
    panelId: string,
    uri: string,
    range: LspRange,
    peekOnly = false,
    openInEditor = false
  ): Promise<LeanDefinitionResult> {
    const origin = this.bindings.get(panelId)
    const source = peekOnly ? 'peekDefinition' : 'definition'
    if (!origin) return { kind: 'none', source, message: 'No Lean document is bound to this editor.' }
    const generation = this.nextNavigation(panelId)
    const [target] = await this.resolveTargets(origin, [{ uri, range }], false, peekOnly)
    if (!target || !this.isLatestNavigation(origin, generation)) return { kind: 'none', source }
    return this.openTarget(origin, generation, target, source, { peekOnly, openInEditor })
  }

  private async openTarget(
    origin: LeanDocumentIdentity, generation: number, { file, location }: NavigationTarget,
    source: LeanNavigationSource, options: NavigationOptions
  ): Promise<LeanDefinitionResult> {
    if (!this.isLatestNavigation(origin, generation)) return { kind: 'none', source }
    if (!file) {
      const message = leanFilePath(location.uri) ? 'External Lean file was not returned by the active Lean language server.' :
        'Lean returned a location that is not a local .lean file.'
      return { kind: 'none', source, message }
    }
    const { line, character } = location.range.start
    const showPeek = async (message?: string, canOpenInEditor?: boolean): Promise<LeanDefinitionResult> => {
      const peek = await this.readTarget(origin, file, location.uri, line, 40)
      if (!this.isLatestNavigation(origin, generation)) return { kind: 'none', source }
      return { kind: 'external-file', location, source, ...(message && { message }),
        ...(peek && { peek: { ...peek, character, ...(canOpenInEditor !== undefined && { canOpenInEditor }) } }) }
    }
    const pairedTarget = isPairedTarget(file.workspace)
    if (options.peekOnly || !file.workspace) {
      return showPeek(undefined, file.sandboxName || pairedTarget ? false : undefined)
    }
    if (file.uri === origin.uri) return { kind: 'same-file', location, source }
    const workspace = file.workspace
    if (location.targetKind === 'dependency' && !options.openInEditor) {
      return showPeek(undefined, pairedTarget ? false : undefined)
    }
    if (pairedTarget && options.openIfCrossFile !== false) {
      this.allowPeek(origin.panelId, location.uri, file)
      return showPeek('Opened sandbox file in read-only peek', false)
    }
    if (options.openIfCrossFile === false) return { kind: 'none', location, source }
    const bound = this.targetBuffer(workspace)
    const text = bound?.text ?? await readFile(file.filePath, 'utf8').catch(() => null)
    if (!this.isLatestNavigation(origin, generation)) return { kind: 'none', source }
    const jump = { uri: file.uri, line, character, endLine: location.range.end.line, endCharacter: location.range.end.character }
    const pending = text === null ? null : this.identity.queueJump(workspace, text, jump, origin.uri)
    if (pending) this.trackPendingJump(origin, pending)
    try {
      await this.orca.host.call('editor.open', { workspaceId: workspace.workspaceId, path: workspace.relativePath })
    } catch (error) {
      if (pending) this.untrackPendingJump(origin, pending, true, true)
      if (!this.isLatestNavigation(origin, generation)) return { kind: 'none', source }
      if (workspace.sandbox) {
        this.allowPeek(origin.panelId, location.uri, file)
        return showPeek('Opened sandbox file in read-only peek', false)
      }
      if (location.targetKind === 'dependency') return showPeek('Opened dependency in read-only peek')
      throw error
    }
    if (!this.isLatestNavigation(origin, generation)) {
      if (pending) this.untrackPendingJump(origin, pending, true)
      return { kind: 'none', source }
    }
    if (bound?.panelIds.size) {
      if (pending) this.untrackPendingJump(origin, pending, false)
      for (const panel of bound.panelIds) this.orca.panels.post('lean.jumpTo', jump, { panel })
    } else if (pending) {
      this.untrackPendingJump(origin, pending, false)
    }
    return { kind: 'opened-workspace-file', location, source }
  }

  async references(panelId: string, position: LspPosition, includeDeclaration = true): Promise<LeanReferenceItem[]> {
    const origin = this.bindings.get(panelId)
    if (!origin) return []
    const generation = this.nextNavigation(panelId)
    const result = await this.request<Location[]>(panelId, 'textDocument/references', { position, context: { includeDeclaration } }) ?? []
    if (!this.isLatestNavigation(origin, generation)) return []
    const targets = await this.resolveTargets(origin, result, true)
    const items = await Promise.all(targets.map(async ({ file, location }) => {
      const { uri, range, relativePath, isExternal } = location
      const peek = file && await this.readTarget(origin, file, uri, range.start.line, 0)
      return { uri, range, relativePath, isExternal, preview: peek?.lines[0] ?? '' }
    }))
    return this.isLatestNavigation(origin, generation) ? items : []
  }

  async documentSymbols(panelId: string): Promise<LeanSymbolItem[]> {
    const result = await this.request<RawSymbol[]>(panelId, 'textDocument/documentSymbol')
    return (result ?? []).map(symbol)
  }

  async completion(panelId: string, position: LspPosition): Promise<LeanCompletionItem[]> {
    const result = await this.request<RawCompletion[] | { items: RawCompletion[] }>(panelId, 'textDocument/completion', { position })
    return (Array.isArray(result) ? result : result?.items ?? []).map(({ label, detail, documentation, kind, insertText, textEdit }) =>
      ({ label, detail, documentation: documentation === undefined ? undefined : markup(documentation), kind,
        insertText: textEdit?.newText ?? insertText }))
  }

  plainGoal(panelId: string, position: LspPosition): Promise<LeanPlainGoalResult | null> {
    return this.request<LeanPlainGoalResult>(panelId, '$/lean/plainGoal', { position })
  }

  plainTermGoal(panelId: string, position: LspPosition): Promise<LeanPlainTermGoalResult | null> {
    return this.request<LeanPlainTermGoalResult>(panelId, '$/lean/plainTermGoal', { position })
  }

  async rpcInfo(panelId: string, position: LspPosition): Promise<LeanRpcInfoResult | null> {
    const binding = this.getDocument(panelId)
    if (!binding) return null
    const { workspace, identity, document } = binding
    const client = await this.ensureClient(workspace)
    if (this.getDocument(panelId)?.document !== document || workspace.session?.client !== client) return null
    const diagnostics = document.diagnostics?.diagnostics ?? []
    const info = await this.rpc.getRpcInfo(client, toServerUri(workspace, identity.uri), position, diagnostics, null, null)
    if (info.connected) return info
    const [goal, term] = await Promise.allSettled([
      this.plainGoal(panelId, position),
      this.plainTermGoal(panelId, position)
    ])
    return {
      ...info,
      fallbackPlainGoal: goal.status === 'fulfilled' ? goal.value : null,
      fallbackTermGoal: term.status === 'fulfilled' ? term.value : null
    }
  }
}
