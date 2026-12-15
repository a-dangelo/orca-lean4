// Shared typed contract between the trusted worker (`src/worker.ts`) and the isolated
// custom editor frame (`editor/main.ts`). Both sides import this file so `orca.plugin.request`,
// `orca.plugin.on`, `orca.panels.handle`, and `orca.panels.post` are checked end to end.

export interface LspPosition {
  line: number
  character: number
}

export interface LspRange {
  start: LspPosition
  end: LspPosition
}

export type LeanTargetKind = 'workspace' | 'dependency' | 'external'

export interface LeanLocation {
  uri: string
  range: LspRange
  targetRange?: LspRange
  originSelectionRange?: LspRange
  relativePath?: string
  workspaceId?: string
  isExternal?: boolean
  targetKind?: LeanTargetKind
  preview?: string
}

export type LeanDiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint'

export interface LeanDiagnostic {
  range: LspRange
  severity: LeanDiagnosticSeverity
  message: string
  source?: string
  code?: string | number
}

export interface LeanFileProgress {
  range: LspRange
  kind?: number
}

export interface LeanHoverResult {
  markdown: string
  range?: LspRange
}

export interface LeanExternalPeekResult {
  uri: string
  filePath: string
  displayName: string
  line: number
  character: number
  startLine: number
  endLine: number
  lines: string[]
  truncated: boolean
  targetKind?: LeanTargetKind
  relativePath?: string
  workspaceId?: string
  canOpenInEditor?: boolean
}

export type LeanNavigationSource = 'definition' | 'typeDefinition' | 'declaration' | 'peekDefinition'

export interface LeanDefinitionResult {
  kind: 'none' | 'same-file' | 'opened-workspace-file' | 'external-file' | 'multiple'
  location?: LeanLocation
  locations?: LeanLocation[]
  peek?: LeanExternalPeekResult
  source?: LeanNavigationSource
  message?: string
}

export interface LeanReferenceItem {
  uri: string
  relativePath: string
  range: LspRange
  preview: string
  isExternal: boolean
}

export interface LeanSymbolItem {
  name: string
  detail?: string
  kind: number
  range: LspRange
  selectionRange: LspRange
  children?: LeanSymbolItem[]
}

export interface LeanCompletionItem {
  label: string
  detail?: string
  documentation?: string
  kind?: number
  insertText?: string
}

export interface LeanPlainGoalResult {
  rendered: string
  goals: string[]
}

export interface LeanPlainTermGoalResult {
  goal: string
  range?: LspRange
}

export interface LeanRpcHypothesis {
  names: string[]
  type: string
  value?: string
  isInstance?: boolean
  isInaccessible?: boolean
}

export interface LeanRpcGoal {
  userName?: string
  goalPrefix: string
  hyps: LeanRpcHypothesis[]
  type: string
}

export interface LeanRpcMessage {
  severity: LeanDiagnosticSeverity
  text: string
  pos?: LspPosition
}

export interface LeanRpcWidget {
  id: string
  name: string
  html?: string
  text?: string
}

export interface LeanRpcInfoResult {
  connected: boolean
  sessionId?: string
  goals: LeanRpcGoal[]
  termGoal?: string
  messages: LeanRpcMessage[]
  widgets: LeanRpcWidget[]
  fallbackPlainGoal?: LeanPlainGoalResult | null
  fallbackTermGoal?: LeanPlainTermGoalResult | null
}

/** A running `sbx` sandbox whose writable mount holds a workspace. Paths are POSIX. */
export interface LeanSandboxInfo {
  name: string
  hostMount: string
  containerMount: string
  containerRoot: string
}

export interface LeanDocumentIdentity {
  panelId: string
  workspaceId: string
  workspaceRoot: string
  relativePath: string
  filePath: string
  uri: string
  resolutionTier: 'pending-open' | 'content-hash' | 'fuzzy-header' | 'save-hook' | 'manual'
  hostId?: string | null
  sandbox?: LeanSandboxInfo
  sandboxName?: string
}

export interface LeanFileCandidate {
  workspaceId: string
  workspaceName?: string
  workspaceRoot: string
  relativePath: string
  filePath: string
  uri: string
  mtimeMs: number
  hostId?: string | null
  sandbox?: LeanSandboxInfo
}

export interface LeanPendingJump {
  uri: string
  line: number
  character: number
  endLine?: number
  endCharacter?: number
}

export interface LeanEditorSettings {
  serverCommand: string
  enableBeam: boolean
  unicodeInput: boolean
  infoViewDefaultOpen: boolean
}

export interface LeanTypography {
  fontFamily: string
  cssFontFamily: string
  fontSize: number
  fontWeight: string
  lineHeight: number
  fontLigatures: boolean
  wordWrap: 'on' | 'off'
}

export type LeanBeamAction = 'goals' | 'hover' | 'run-at' | 'sync' | 'save'

export interface LeanBeamProbeResult {
  ok: boolean
  available: boolean
  action: LeanBeamAction
  version?: number
  summary: string
  raw?: string
  diagnostics?: LeanDiagnostic[]
  goals?: string[]
  saveReady?: boolean
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'lean.registerDocument': {
      input: {
        text: string
        workspaceId?: string
        knownPath?: string
        version: number
      }
      output: {
        status: 'resolved' | 'ambiguous' | 'unresolved'
        identity: LeanDocumentIdentity | null
        candidates: LeanFileCandidate[]
        pendingJump: LeanPendingJump | null
        settings: LeanEditorSettings
        beamAvailable: boolean
      }
    }
    'lean.bindDocument': {
      input: {
        workspaceId: string
        relativePath: string
        text: string
        version: number
      }
      output: {
        identity: LeanDocumentIdentity
        pendingJump: LeanPendingJump | null
        beamAvailable?: boolean
      }
    }
    'lean.listWorkspaceFiles': {
      input: {
        workspaceId?: string
        query?: string
      }
      output: {
        files: LeanFileCandidate[]
      }
    }
    'lean.syncReplacedDocument': {
      input: {
        text: string
        version: number
        expectedUri?: string
        previousText?: string
        previousUri?: string
        previousDrafts?: Array<{ base: string; text: string }>
        workspaceId?: string
      }
      output: {
        action: 'kept' | 'rebound' | 'unresolved'
        status: 'resolved' | 'ambiguous' | 'unresolved'
        identity: LeanDocumentIdentity | null
        candidates: LeanFileCandidate[]
        pendingJump: LeanPendingJump | null
        version: number
        ignored?: boolean
        beamAvailable?: boolean
      }
    }
    'lean.didChange': {
      input: {
        text: string
        version: number
        expectedUri?: string | null
      }
      output: {
        ok: boolean
        version: number
      }
    }
    'lean.didClose': {
      input: Record<string, never>
      output: {
        ok: boolean
      }
    }
    'lean.hover': {
      input: LspPosition
      output: LeanHoverResult | null
    }
    'lean.definition': {
      input: LspPosition & { openIfCrossFile?: boolean; peekOnly?: boolean }
      output: LeanDefinitionResult
    }
    'lean.typeDefinition': {
      input: LspPosition & { openIfCrossFile?: boolean; peekOnly?: boolean }
      output: LeanDefinitionResult
    }
    'lean.declaration': {
      input: LspPosition & { openIfCrossFile?: boolean; peekOnly?: boolean }
      output: LeanDefinitionResult
    }
    'lean.peekDefinition': {
      input: LspPosition
      output: LeanDefinitionResult
    }
    'lean.references': {
      input: LspPosition & { includeDeclaration?: boolean }
      output: {
        items: LeanReferenceItem[]
      }
    }
    'lean.documentSymbols': {
      input: Record<string, never>
      output: {
        symbols: LeanSymbolItem[]
      }
    }
    'lean.completion': {
      input: LspPosition
      output: {
        items: LeanCompletionItem[]
      }
    }
    'lean.plainGoal': {
      input: LspPosition
      output: LeanPlainGoalResult | null
    }
    'lean.plainTermGoal': {
      input: LspPosition
      output: LeanPlainTermGoalResult | null
    }
    'lean.rpcInfo': {
      input: LspPosition
      output: LeanRpcInfoResult | null
    }
    'lean.openLocation': {
      input: {
        uri: string
        line: number
        character: number
        endLine?: number
        endCharacter?: number
        peekOnly?: boolean
        openInEditor?: boolean
      }
      output: LeanDefinitionResult
    }
    'lean.readExternalFile': {
      input: {
        uri: string
        line?: number
        contextLines?: number
      }
      output: LeanExternalPeekResult | null
    }
    'lean.restartFile': {
      input: Record<string, never>
      output: {
        ok: boolean
      }
    }
    'lean.restartServer': {
      input: Record<string, never>
      output: {
        ok: boolean
      }
    }
    'lean.beamProbe': {
      input: {
        action: LeanBeamAction
        line?: number
        character?: number
        tactic?: string
        position?: 'before' | 'after'
      }
      output: LeanBeamProbeResult
    }
  }

  interface PluginPanelEvents {
    'lean.diagnostics': {
      uri: string
      version?: number
      diagnostics: LeanDiagnostic[]
    }
    'lean.fileProgress': {
      uri: string
      processing: LeanFileProgress[]
      done: boolean
    }
    'lean.identityUpdated': {
      identity: LeanDocumentIdentity
      pendingJump?: LeanPendingJump | null
      beamAvailable?: boolean
    }
    'lean.jumpTo': LeanPendingJump
    'lean.serverStatus': {
      state: 'idle' | 'starting' | 'ready' | 'processing' | 'error'
      message?: string
      workspaceId?: string
    }
    'lean.toggleInfoView': {
      force?: boolean
    }
    'lean.triggerBeamProbe': Record<string, never>
    'lean.typographyChanged': LeanTypography
  }
}
