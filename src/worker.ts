import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { BeamManager } from './beam-client'
import { FileIdentity } from './file-identity'
import { findLeanProjectRoot } from './sandbox'
import { LspManager } from './lsp-manager'
import type { LeanDocumentIdentity, LeanEditorSettings, LspPosition } from './protocol'

let activeManager: LspManager | undefined
let activeBeam: BeamManager | undefined

function documentInput(input: { text: string; version: number }): void {
  if (!input || typeof input.text !== 'string' || !Number.isSafeInteger(input.version) || input.version < 0) {
    throw Object.assign(new Error('Expected Lean document text and a nonnegative integer version'), { code: 'invalid_params' })
  }
}

function locationInput(position: LspPosition): void {
  if (!position || !Number.isSafeInteger(position.line) || position.line < 0 ||
      !Number.isSafeInteger(position.character) || position.character < 0) {
    throw Object.assign(new Error('Expected a nonnegative Lean line and character'), { code: 'invalid_params' })
  }
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => stripUndefined(item)) as unknown as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = stripUndefined(item)
    }
    return out as T
  }
  return value
}

function sanitizeWorkerApi(rawOrca: OrcaWorkerApi): OrcaWorkerApi {
  const post = ((channel: string, payload?: unknown, target?: { panel?: string }) =>
    (rawOrca.panels.post as (event: string, payload?: unknown, options?: { panel?: string }) => void)(
      channel,
      stripUndefined(payload),
      target
    )) as OrcaWorkerApi['panels']['post']
  const handle = ((name: string, handler: (input: unknown, ctx: unknown) => unknown) =>
    (rawOrca.panels.handle as (
      name: string,
      handler: (input: unknown, ctx: unknown) => Promise<unknown>
    ) => ReturnType<OrcaWorkerApi['panels']['handle']>)(name, async (input, ctx) =>
      stripUndefined(await handler(input, ctx))
    )) as OrcaWorkerApi['panels']['handle']
  return { ...rawOrca, panels: { ...rawOrca.panels, post, handle } }
}

export default function activate(rawOrca: OrcaWorkerApi): void {
  const orca = sanitizeWorkerApi(rawOrca)
  const identity = new FileIdentity(orca)
  const lsp = new LspManager(orca, identity)
  const beam = new BeamManager(undefined, identity.sandboxResolver)
  activeManager = lsp
  activeBeam = beam
  let lastPanel: string | undefined
  const workspaceMeta = new Map<string, { root: string; sandboxName?: string }>()
  const rememberWorkspace = (binding?: LeanDocumentIdentity | null) => {
    if (!binding) return
    workspaceMeta.set(binding.workspaceId, { root: binding.workspaceRoot, sandboxName: binding.sandbox?.name })
  }

  const touch = (panelId: string): string => {
    if (identity.panels.has(panelId)) lastPanel = panelId
    return panelId
  }
  const commandPanel = (args: unknown): string | undefined => {
    if (args && typeof args === 'object' && 'panelId' in args && typeof args.panelId === 'string') {
      return identity.panels.has(args.panelId) ? args.panelId : undefined
    }
    const focused = identity.focusedWorkspaceId
    const available = [...identity.panels].filter(([, panel]) =>
      !focused || (panel.identity?.workspaceId ?? panel.workspaceId) === focused)
    if (available.some(([id]) => id === lastPanel)) return lastPanel
    return available.at(-1)?.[0]
  }
  const restartServer = (panelId?: string) => {
    const root = panelId ? identity.panels.get(panelId)?.identity?.workspaceRoot : undefined
    return panelId && !root ? false : lsp.restartServer(root)
  }

  // Registration can match identical text in another workspace. A blocked origin must
  // stay unresolved even when a local checkout contains a copy of the same file.
  const sandboxBlock = async (bound: LeanDocumentIdentity | null | undefined, workspaceId?: string) => {
    if (bound && (!workspaceId || bound.workspaceId === workspaceId)) return null
    const preferred = await identity.resolvePreferredWorkspace(workspaceId)
    return preferred ? identity.checkWorkspaceSandboxBlocked(preferred) : null
  }

  const blockFallback = async (
    panelId: string, bound: LeanDocumentIdentity | null, requestedWorkspace: string | undefined, signal: AbortSignal
  ) => {
    const current = identity.panels.get(panelId)
    const workspaceId = requestedWorkspace ?? current?.workspaceId
    const message = await sandboxBlock(bound, workspaceId)
    if (!message || signal.aborted || !current || identity.panels.get(panelId) !== current || current.identity !== bound) return false
    current.identity = null
    lsp.close(panelId)
    orca.panels.post('lean.serverStatus', { state: 'error', message, workspaceId }, { panel: panelId })
    return true
  }

  orca.panels.handle('lean.registerDocument', async (input, { panel, signal }) => {
    documentInput(input)
    const result = await identity.register(panel.id, input, signal)
    const blocked = !result.stale && await blockFallback(panel.id, result.identity, input.workspaceId, signal)
    const current = identity.panels.get(panel.id)
    if (result.stale || signal.aborted) {
      if (signal.aborted && !current) lsp.close(panel.id)
    } else if (!blocked && current?.identity === result.identity) {
      if (result.identity) {
        rememberWorkspace(result.identity)
        lsp.bind(result.identity, current.text, current.version)
      }
      else lsp.close(panel.id)
      touch(panel.id)
    }
    const values = await orca.settings.get()
    const settings: LeanEditorSettings = {
      serverCommand: typeof values.serverCommand === 'string' ? values.serverCommand : '',
      enableBeam: values.enableBeam !== false,
      unicodeInput: values.unicodeInput !== false,
      infoViewDefaultOpen: values.infoViewDefaultOpen !== false
    }
    if (blocked) {
      return { status: 'unresolved' as const, identity: null, candidates: [], pendingJump: null, settings, beamAvailable: false }
    }
    const { stale: _, ...publicResult } = result
    return { ...publicResult, settings, beamAvailable: await beam.isAvailableFor(result.identity?.sandbox) }
  })

  orca.panels.handle('lean.bindDocument', async (input, { panel }) => {
    documentInput(input)
    if (typeof input.workspaceId !== 'string' || typeof input.relativePath !== 'string') {
      throw Object.assign(new Error('Choose a Lean file inside a local workspace'), { code: 'invalid_params' })
    }
    const result = await identity.bindManually(panel.id, input)
    const current = identity.panels.get(panel.id)
    if (current?.identity === result.identity) {
      rememberWorkspace(result.identity)
      lsp.bind(result.identity, current.text, current.version)
    }
    touch(panel.id)
    return { ...result, beamAvailable: await beam.isAvailableFor(result.identity.sandbox) }
  })

  orca.panels.handle('lean.syncReplacedDocument', async (input, { panel, signal }) => {
    documentInput(input)
    if (input.expectedUri !== undefined && typeof input.expectedUri !== 'string') {
      throw Object.assign(new Error('Expected a string expectedUri'), { code: 'invalid_params' })
    }
    if (input.previousText !== undefined && typeof input.previousText !== 'string') {
      throw Object.assign(new Error('Expected a string previousText'), { code: 'invalid_params' })
    }
    if (input.previousUri !== undefined && typeof input.previousUri !== 'string') {
      throw Object.assign(new Error('Expected a string previousUri'), { code: 'invalid_params' })
    }
    if (input.previousDrafts !== undefined) {
      if (
        !Array.isArray(input.previousDrafts) ||
        input.previousDrafts.some(
          (item) =>
            !item ||
            typeof item !== 'object' ||
            typeof (item as { base?: unknown }).base !== 'string' ||
            typeof (item as { text?: unknown }).text !== 'string'
        )
      ) {
        throw Object.assign(new Error('Expected previousDrafts to be an array of { base, text } strings'), { code: 'invalid_params' })
      }
    }
    if (signal.aborted || identity.isObsoleteSync(panel.id, input)) {
      const current = identity.panels.get(panel.id)
      return {
        action: 'kept' as const,
        status: current?.identity ? 'resolved' as const : 'unresolved' as const,
        identity: current?.identity ?? null,
        candidates: [],
        pendingJump: null,
        version: current?.version ?? input.version,
        ignored: true,
        beamAvailable: await beam.isAvailableFor(current?.identity?.sandbox)
      }
    }
    // Bump navigation generation so an old lookup cannot start editor.open while scanning,
    // while protecting this panel's queued jumps (in-flight or completed) until the check finishes.
    const replacement = lsp.prepareForReplacement(panel.id)
    let result
    try {
      result = await identity.syncReplaced(panel.id, input, () => lsp.openDocuments(), signal, replacement.jumps)
    } finally {
      replacement.release()
    }
    const blocked = !result.stale && await blockFallback(panel.id, result.identity, input.workspaceId, signal)
    const current = identity.panels.get(panel.id)
    if (signal.aborted || result.stale) {
      return {
        action: 'kept' as const,
        status: current?.identity ? 'resolved' as const : 'unresolved' as const,
        identity: current?.identity ?? null,
        candidates: [],
        pendingJump: null,
        version: current?.version ?? input.version,
        ignored: true,
        beamAvailable: await beam.isAvailableFor(result.identity?.sandbox ?? current?.identity?.sandbox)
      }
    }
    let reportedVersion = current?.version ?? input.version
    if (blocked) {
      return { action: 'unresolved' as const, status: 'unresolved' as const, identity: null, candidates: [], pendingJump: null,
        version: reportedVersion, beamAvailable: false }
    }
    if (result.action === 'rebound' && result.identity && current?.identity === result.identity) {
      rememberWorkspace(result.identity)
      lsp.bind(result.identity, current.text, current.version)
      touch(panel.id)
    } else if (result.action === 'kept' && result.identity && current?.identity === result.identity) {
      const nextVersion = lsp.change(panel.id, current.text, current.version)
      if (nextVersion !== undefined) reportedVersion = Math.max(reportedVersion, nextVersion)
      touch(panel.id)
    } else if (result.action === 'unresolved' && current && !current.identity) {
      lsp.close(panel.id)
    }
    return {
      action: result.action,
      status: result.status,
      identity: result.identity,
      candidates: result.candidates,
      pendingJump: result.pendingJump,
      version: reportedVersion,
      beamAvailable: await beam.isAvailableFor(result.identity?.sandbox ?? current?.identity?.sandbox)
    }
  })

  orca.panels.handle('lean.listWorkspaceFiles', async ({ workspaceId, query }, { panel }) => {
    touch(panel.id)
    return { files: await identity.listFiles(workspaceId, query) }
  })

  orca.panels.handle('lean.didChange', (input, { panel }) => {
    documentInput(input)
    const { text, version, expectedUri } = input
    if (expectedUri !== undefined && expectedUri !== null && typeof expectedUri !== 'string') {
      throw Object.assign(new Error('Expected a string or null expectedUri'), { code: 'invalid_params' })
    }
    const document = identity.panels.get(touch(panel.id))
    if (!document) return { ok: false, version }
    if (expectedUri === null) {
      if (document.identity !== null) return { ok: false, version: document.version }
    } else if (expectedUri !== undefined && document.identity?.uri !== expectedUri) {
      return { ok: false, version: document.version }
    }
    if (version <= document.version) return { ok: true, version: document.version }
    document.text = text
    document.version = version
    if (!document.identity) return { ok: true, version }
    return { ok: true, version: lsp.change(panel.id, text, version) ?? version }
  })
  orca.panels.handle('lean.didClose', (_, { panel }) => {
    identity.panels.delete(panel.id)
    lsp.close(panel.id)
    if (lastPanel === panel.id) lastPanel = undefined
    return { ok: true }
  })
  orca.panels.handle('lean.hover', (position, { panel }) => lsp.hover(touch(panel.id), position))
  for (const method of ['definition', 'typeDefinition', 'declaration'] as const) {
    orca.panels.handle(`lean.${method}`, (input, { panel }) => {
      locationInput(input)
      const { line, character, peekOnly, openIfCrossFile } = input
      return lsp.navigate(touch(panel.id), { line, character }, method, { peekOnly, openIfCrossFile })
    })
  }
  orca.panels.handle('lean.peekDefinition', (position, { panel }) => {
    locationInput(position)
    return lsp.navigate(touch(panel.id), position, 'peekDefinition')
  })
  orca.panels.handle('lean.references', async ({ includeDeclaration, ...position }, { panel }) =>
    ({ items: await lsp.references(touch(panel.id), position, includeDeclaration) }))
  orca.panels.handle('lean.documentSymbols', async (_, { panel }) =>
    ({ symbols: await lsp.documentSymbols(touch(panel.id)) }))
  orca.panels.handle('lean.completion', async (position, { panel }) =>
    ({ items: await lsp.completion(touch(panel.id), position) }))
  orca.panels.handle('lean.plainGoal', (position, { panel }) => lsp.plainGoal(touch(panel.id), position))
  orca.panels.handle('lean.plainTermGoal', (position, { panel }) => lsp.plainTermGoal(touch(panel.id), position))
  orca.panels.handle('lean.rpcInfo', (position, { panel }) => {
    locationInput(position)
    return lsp.rpcInfo(touch(panel.id), position)
  })
  orca.panels.handle('lean.openLocation', ({ uri, line, character, endLine, endCharacter, peekOnly, openInEditor }, { panel }) => {
    const start = { line, character }
    locationInput(start)
    const end = { line: endLine ?? line, character: endCharacter ?? character }
    locationInput(end)
    return lsp.openLocation(touch(panel.id), uri, { start, end }, peekOnly, openInEditor)
  })
  orca.panels.handle('lean.readExternalFile', ({ uri, line, contextLines }, { panel }) => {
    return lsp.readExternalFileForPanel(touch(panel.id), uri, line, contextLines)
  })
  orca.panels.handle('lean.restartFile', async (_, { panel }) => ({ ok: await lsp.restartFile(touch(panel.id)) }))
  orca.panels.handle('lean.restartServer', async (_, { panel }) => ({ ok: await restartServer(touch(panel.id)) }))
  orca.panels.handle('lean.beamProbe', async (input, { panel }) => {
    const panelId = touch(panel.id)
    const { action } = input
    const current = identity.panels.get(panelId)
    const bound = current?.identity
    const blocked = await sandboxBlock(bound, current?.workspaceId)
    if (blocked) return { ok: false, available: false, action, summary: blocked, error: blocked }
    const enabled = (await orca.settings.get('enableBeam')) !== false
    const available = await beam.isAvailableFor(bound?.sandbox)
    if (!enabled) {
      return { ok: false, available, action, summary: 'lean-beam fast path is disabled in plugin settings.' }
    }
    if (!bound || identity.panels.get(panelId)?.identity !== bound) {
      return { ok: false, available, action, summary: 'Bind a workspace .lean file before probing with lean-beam.' }
    }
    if (input.line !== undefined || input.character !== undefined) {
      locationInput({ line: input.line ?? 0, character: input.character ?? 0 })
    }
    const projectRoot = findLeanProjectRoot(bound.filePath, bound.workspaceRoot)
    return beam.probe(projectRoot, path.relative(projectRoot, bound.filePath), input, bound.filePath, bound.sandbox, bound.hostId)
  })

  orca.commands.register('lean4.restartServer', async (args) =>
    await restartServer(commandPanel(args)) ? 'Lean 4 language server restarted.' : 'No Lean 4 language server restarted.')
  orca.commands.register('lean4.restartFile', async (args) => {
    const panel = commandPanel(args)
    return panel && await lsp.restartFile(panel) ? 'Lean 4 file restarted.' : 'No bound Lean 4 file to restart.'
  })
  orca.commands.register('lean4.toggleInfoView', (args) => {
    const panel = commandPanel(args)
    if (panel) orca.panels.post('lean.toggleInfoView', {}, { panel })
  })
  orca.commands.register('lean4.probeWithBeam', (args) => {
    const panel = commandPanel(args)
    if (panel) orca.panels.post('lean.triggerBeamProbe', {}, { panel })
  })

  orca.events.on('workspace.changed', ({ context }) => {
    identity.focusedWorkspaceId = context?.workspaceId
    lsp.updateStatusBar()
  })
  orca.events.on('workspace.removed', async ({ workspaceId, workspaceListId, path: workspacePath }) => {
    const id = workspaceListId ?? workspaceId
    const boundIdentity = [...identity.panels.values()].find((panel) => panel.identity?.workspaceId === id)?.identity
    const remembered = workspaceMeta.get(id)
    workspaceMeta.delete(id)
    const boundRoot = boundIdentity?.workspaceRoot ?? remembered?.root
    const boundSandboxName = boundIdentity ? boundIdentity.sandbox?.name : remembered?.sandboxName
    identity.removeWorkspace(id)
    const root = boundRoot ?? await realpath(workspacePath).catch(() => path.resolve(workspacePath))
    await Promise.allSettled([
      lsp.removeWorkspace(root, boundSandboxName),
      beam.disposeWorkspace(root, boundSandboxName)
    ])
  })
  orca.events.on('editor.typography.changed', ({ minimap: _, ...typography }) => {
    for (const panel of identity.panels.keys()) orca.panels.post('lean.typographyChanged', typography, { panel })
  })
  orca.hooks.on('editor.save.before', (event) => {
    // Observe-only: return synchronously so Orca never waits on filesystem/host I/O before saving.
    void identity.observeSave(event, (binding, panel, pendingJump) => {
      rememberWorkspace(binding)
      lsp.bind(binding, panel.text, panel.version)
      void beam.isAvailableFor(binding.sandbox).then((beamAvailable) => {
        if (identity.panels.get(binding.panelId)?.identity === binding) {
          orca.panels.post('lean.identityUpdated', { identity: binding, pendingJump, beamAvailable }, { panel: binding.panelId })
        }
      }).catch(() => {
        if (identity.panels.get(binding.panelId)?.identity === binding) {
          orca.panels.post('lean.identityUpdated', { identity: binding, pendingJump }, { panel: binding.panelId })
        }
      })
    }).catch((error: unknown) => {
      orca.log(`Lean 4 could not observe save: ${String(error)}`)
    })
  })
}

export async function deactivate(): Promise<void> {
  const manager = activeManager
  const beam = activeBeam
  activeManager = undefined
  activeBeam = undefined
  await Promise.allSettled([manager?.disposeAll(), beam?.disposeAll()])
}
