import {
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  type Completion,
  type CompletionContext,
  type CompletionResult
} from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { foldGutter, foldKeymap } from '@codemirror/language'
import { lintGutter, lintKeymap, linter, setDiagnostics, type Diagnostic } from '@codemirror/lint'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, Transaction, type Text } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  hoverTooltip,
  keymap,
  lineNumbers,
  type Tooltip
} from '@codemirror/view'
import type {
  LeanCompletionItem,
  LeanDefinitionResult,
  LeanDiagnostic,
  LeanDocumentIdentity,
  LeanEditorSettings,
  LeanFileCandidate,
  LeanLocation,
  LeanNavigationSource,
  LeanPendingJump,
  LeanSymbolItem,
  LeanTypography,
  LspPosition,
  LspRange
} from '../src/protocol'
import { createEditorContextMenu } from './context-menu'
import { createExternalPeekDrawer } from './external-peek'
import { createInfoView } from './infoview'
import { leanLanguage } from './lean-language'
import { createJumpFlashExtension, createModClickNavigationExtension, flashJumpRange } from './navigation'
import { start } from './sync'
import {
  createLeanAutocompletion,
  createUnicodeInputExtension,
  findBackslashPrefix
} from './unicode-input'

type Disposable = { dispose(): void }

const DEFAULT_SETTINGS: LeanEditorSettings = {
  serverCommand: '',
  enableBeam: true,
  unicodeInput: true,
  infoViewDefaultOpen: true
}

const LSP_COMPLETION_KIND_MAP: Record<number, string> = {
  1: 'text',
  2: 'method',
  3: 'function',
  4: 'constructor',
  5: 'property',
  6: 'variable',
  7: 'class',
  8: 'interface',
  9: 'namespace',
  10: 'property',
  12: 'constant',
  13: 'enum',
  14: 'keyword',
  15: 'text',
  21: 'constant',
  22: 'class',
  25: 'type'
}

const LSP_SYMBOL_KIND_LABELS: Record<number, string> = {
  1: 'file',
  2: 'mod',
  3: 'ns',
  4: 'pkg',
  5: 'cls',
  6: 'def',
  7: 'fld',
  8: 'ctor',
  9: 'cls',
  10: 'enum',
  11: 'iface',
  12: 'fn',
  13: 'var',
  14: 'thm',
  23: 'str',
  25: 'op',
  26: 'type'
}

// ---------------------------------------------------------------------------
// Safe DOM & LSP position utilities (createElement + textContent only)
// ---------------------------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function offsetToLspPosition(doc: Text, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, doc.length))
  const line = doc.lineAt(clamped)
  return {
    line: line.number - 1,
    character: clamped - line.from
  }
}

function lspPositionToOffset(doc: Text, pos: LspPosition): number {
  const lineNumber = Math.max(1, Math.min(pos.line + 1, doc.lines))
  const line = doc.line(lineNumber)
  const col = Math.max(0, Math.min(pos.character, line.length))
  return line.from + col
}

function renderInlineMarkdown(container: HTMLElement, text: string): void {
  const parts = text.split(/(`[^`]+`)/g)
  for (const part of parts) {
    if (!part) continue
    if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
      container.append(el('code', 'lean4-md-inline-code', part.slice(1, -1)))
    } else {
      container.append(document.createTextNode(part))
    }
  }
}

function renderSafeMarkdown(markdown: string): HTMLElement {
  const container = el('div', 'lean4-hover-card')
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.trimStart().startsWith('```')) {
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const pre = el('pre', 'lean4-md-code')
      pre.append(el('code', undefined, codeLines.join('\n')))
      container.append(pre)
      continue
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      container.append(el('hr', 'lean4-md-hr'))
      i++
      continue
    }

    if (line.trim() === '') {
      i++
      continue
    }

    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trimStart().startsWith('```') &&
      !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i])
      i++
    }
    const p = el('p', 'lean4-md-p')
    renderInlineMarkdown(p, paraLines.join('\n'))
    container.append(p)
  }

  return container
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) {
        out[key] = stripUndefined(entry)
      }
    }
    return out as T
  }
  return value
}

// ---------------------------------------------------------------------------
// Main Editor Mounting
// ---------------------------------------------------------------------------

export async function mountEditor(): Promise<void> {
  const pluginRequest = ((name: string, input?: unknown, options?: unknown) => {
    const sanitized = input === undefined ? undefined : stripUndefined(input)
    return (orca.plugin.request as (n: string, i?: unknown, o?: unknown) => Promise<unknown>)(
      name,
      sanitized,
      options
    )
  }) as typeof orca.plugin.request

  const root = document.getElementById('root') ?? document.body
  const disposables: Disposable[] = []

  // Build application shell safely (createElement + textContent only)
  const app = el('div', 'lean4-app')

  // Header bar
  const header = el('header', 'lean4-header')
  const headerLeft = el('div', 'lean4-header-left')

  const pickerAnchor = el('div', 'lean4-file-picker-anchor')
  const filePill = el('button', 'lean4-file-pill', 'Connecting to Lean 4…')
  filePill.type = 'button'
  filePill.title = 'Click to select or rebind .lean file'

  const pickerPopover = el('div', 'lean4-file-picker-popover')
  pickerPopover.hidden = true
  const pickerHeader = el('div', 'lean4-picker-header')
  const pickerHint = el('div', 'lean4-picker-hint', 'Select the workspace .lean file for this buffer:')
  const pickerSearch = el('input', 'lean4-picker-search')
  pickerSearch.type = 'search'
  pickerSearch.placeholder = 'Filter workspace .lean files…'
  pickerHeader.append(pickerHint, pickerSearch)
  const pickerList = el('div', 'lean4-picker-list')
  pickerPopover.append(pickerHeader, pickerList)
  pickerAnchor.append(filePill, pickerPopover)

  const statusBadge = el('span', 'lean4-status-badge')
  statusBadge.dataset.state = 'idle'
  const statusDot = el('span', 'lean4-status-dot')
  const statusLabel = el('span', undefined, 'Idle')
  statusBadge.append(statusDot, statusLabel)

  const diagCountsBtn = el('button', 'lean4-diag-counts')
  diagCountsBtn.type = 'button'
  diagCountsBtn.title = 'Jump to next diagnostic'
  const errCountSpan = el('span', 'lean4-diag-err', '0E')
  const warnCountSpan = el('span', 'lean4-diag-warn', '0W')
  diagCountsBtn.append(errCountSpan, warnCountSpan)

  headerLeft.append(pickerAnchor, statusBadge, diagCountsBtn)

  const headerActions = el('div', 'lean4-header-actions')
  const outlineBtn = el('button', 'lean4-btn', 'Outline')
  outlineBtn.type = 'button'
  outlineBtn.title = 'Document Symbols (Cmd/Ctrl+Shift+O)'

  const refsBtn = el('button', 'lean4-btn', 'Refs')
  refsBtn.type = 'button'
  refsBtn.title = 'Find References (Shift+F12)'

  const restartBtn = el('button', 'lean4-btn', 'Restart File')
  restartBtn.type = 'button'
  restartBtn.title = 'Restart Lean elaboration for this file'

  const infoViewBtn = el('button', 'lean4-btn', 'InfoView')
  infoViewBtn.type = 'button'
  infoViewBtn.title = 'Toggle Lean InfoView (Cmd/Ctrl+Shift+I)'
  infoViewBtn.setAttribute('aria-pressed', 'true')

  headerActions.append(outlineBtn, refsBtn, restartBtn, infoViewBtn)
  header.append(headerLeft, headerActions)

  // Workspace split: Editor column + bottom drawers | splitter | InfoView pane
  const workspace = el('div', 'lean4-workspace')
  const editorColumn = el('div', 'lean4-editor-column')
  const editorHost = el('div', 'lean4-editor-host')

  const bottomDrawer = el('section', 'lean4-bottom-drawer')
  bottomDrawer.hidden = true
  const drawerHeader = el('div', 'lean4-drawer-header')
  const drawerTitleGroup = el('div', 'lean4-drawer-title-group')
  const drawerTitle = el('span', 'lean4-drawer-title')
  const drawerSubtitle = el('span', 'lean4-drawer-subtitle')
  drawerTitleGroup.append(drawerTitle, drawerSubtitle)
  const drawerCloseBtn = el('button', 'lean4-btn lean4-btn-ghost', 'Close')
  drawerCloseBtn.type = 'button'
  drawerHeader.append(drawerTitleGroup, drawerCloseBtn)
  const drawerBody = el('div', 'lean4-drawer-body')
  bottomDrawer.append(drawerHeader, drawerBody)

  const splitter = el('div', 'lean4-splitter')
  splitter.title = 'Drag to resize InfoView'

  // Outline modal
  const outlineModal = el('div', 'lean4-outline-modal')
  outlineModal.hidden = true
  const outlinePanel = el('div', 'lean4-outline-panel')
  const outlineHeader = el('div', 'lean4-outline-header')
  const outlineSearch = el('input', 'lean4-outline-search')
  outlineSearch.type = 'search'
  outlineSearch.placeholder = 'Go to symbol in file…'
  const outlineCloseBtn = el('button', 'lean4-btn lean4-btn-ghost', 'Esc')
  outlineCloseBtn.type = 'button'
  outlineHeader.append(outlineSearch, outlineCloseBtn)
  const outlineList = el('div', 'lean4-outline-list')
  outlinePanel.append(outlineHeader, outlineList)
  outlineModal.append(outlinePanel)

  // Toast
  const toastEl = el('div', 'lean4-toast')
  toastEl.hidden = true

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------
  let settings: LeanEditorSettings = { ...DEFAULT_SETTINGS }
  let beamAvailable = false
  let identity: LeanDocumentIdentity | null = null
  let resolutionStatus: 'resolved' | 'ambiguous' | 'unresolved' = 'unresolved'
  let candidates: LeanFileCandidate[] = []
  let activeWorkspaceId: string | undefined
  let docVersion = 1
  let applyingRemote = false
  let serverState: 'idle' | 'starting' | 'ready' | 'processing' | 'error' = 'idle'
  let serverMessage: string | undefined
  let isElaborating = false
  let diagnostics: LeanDiagnostic[] = []
  const latestDiagnosticsByUri = new Map<string, LeanDiagnostic[]>()
  let diagCycleIndex = 0
  let toastTimer: number | null = null
  let didChangeTimer: number | null = null
  let pickerSearchTimer: number | null = null
  let outlineSymbols: LeanSymbolItem[] = []
  let outlineSelectedIdx = 0
  let editorViewRef: EditorView | null = null
  let disposed = false

  const wordWrapCompartment = new Compartment()
  const readOnlyCompartment = new Compartment()
  const historyCompartment = new Compartment()

  function showToast(message: string, durationMs = 2600): void {
    toastEl.textContent = message
    toastEl.hidden = false
    if (toastTimer !== null) window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => {
      toastEl.hidden = true
      toastTimer = null
    }, durationMs)
  }

  function updateStatusBadge(): void {
    const effectiveState =
      serverState === 'error'
        ? 'error'
        : isElaborating
          ? 'processing'
          : serverState
    statusBadge.dataset.state = effectiveState

    const labels: Record<typeof effectiveState, string> = {
      idle: 'Idle',
      starting: 'Starting…',
      ready: 'Ready',
      processing: 'Checking…',
      error: serverMessage ? `Error: ${serverMessage}` : 'Error'
    }
    statusLabel.textContent = labels[effectiveState]
    statusBadge.title = serverMessage ?? labels[effectiveState]
  }

  function updateDiagnosticCounts(): void {
    let errors = 0
    let warnings = 0
    for (const d of diagnostics) {
      if (d.severity === 'error') errors++
      else if (d.severity === 'warning') warnings++
    }
    errCountSpan.textContent = `${errors}E`
    warnCountSpan.textContent = `${warnings}W`
  }

  function updateFilePill(): void {
    if (identity?.sandboxName) {
      filePill.replaceChildren(
        el('span', 'lean4-file-pill-path', identity.relativePath),
        el('span', 'lean4-sbx-badge', `[sbx: ${identity.sandboxName}]`)
      )
      filePill.dataset.unresolved = 'false'
      filePill.title = `${identity.filePath} [sbx: ${identity.sandboxName}] (click to rebind)`
    } else if (identity) {
      filePill.textContent = identity.relativePath
      filePill.dataset.unresolved = 'false'
      filePill.title = `${identity.filePath} (click to rebind)`
    } else if (resolutionStatus === 'ambiguous') {
      filePill.textContent = `Ambiguous file (${candidates.length}) — select…`
      filePill.dataset.unresolved = 'true'
      filePill.title = 'Multiple matching .lean files found; click to choose'
    } else {
      filePill.textContent = 'Unbound .lean buffer — select file…'
      filePill.dataset.unresolved = 'true'
      filePill.title = 'Click to bind this buffer to a workspace .lean file'
    }
  }

  const externalPeek = createExternalPeekDrawer({
    onOpenFile: ({ uri, line, character }) =>
      openLocation({ uri, line, character }, false, 'definition', true),
    readExternalFile: (input) => pluginRequest('lean.readExternalFile', input),
    onNotify: (msg) => showToast(msg),
    onClose: () => {
      editorViewRef?.focus()
    }
  })

  const infoView = createInfoView({
    getCursorPos: () => {
      if (!editorViewRef) return { line: 0, character: 0 }
      return offsetToLspPosition(editorViewRef.state.doc, editorViewRef.state.selection.main.head)
    },
    isBound: () => identity !== null,
    requestRpcInfo: (pos) => pluginRequest('lean.rpcInfo', pos),
    requestBeamProbe: (input) => pluginRequest('lean.beamProbe', input),
    onJump: (pos) => jumpToLspPosition(pos),
    onClose: () => setInfoViewOpen(false),
    onNotify: (msg) => showToast(msg)
  })

  function setInfoViewOpen(next: boolean): void {
    infoView.setOpen(next)
    splitter.hidden = !next
    infoViewBtn.setAttribute('aria-pressed', String(next))
  }

  editorColumn.append(editorHost, bottomDrawer, externalPeek.element)
  workspace.append(editorColumn, splitter, infoView.element)
  app.append(header, workspace, outlineModal, toastEl)
  root.replaceChildren(app)

  // -------------------------------------------------------------------------
  // Start Orca Document Session (with 3-way merge)
  // -------------------------------------------------------------------------
  const session = await start()

  // Apply initial theme & subscribe to theme updates
  disposables.push(
    orca.on('theme', ({ colorScheme }) => {
      document.documentElement.classList.toggle('dark', colorScheme === 'dark')
      document.documentElement.classList.toggle('light', colorScheme === 'light')
    })
  )

  function applyTypography(typography: LeanTypography): void {
    const docStyle = document.documentElement.style
    if (typography.cssFontFamily || typography.fontFamily) {
      docStyle.setProperty(
        '--lean-editor-font-family',
        typography.cssFontFamily || typography.fontFamily
      )
    }
    if (typeof typography.fontSize === 'number' && typography.fontSize > 0) {
      docStyle.setProperty('--lean-editor-font-size', `${typography.fontSize}px`)
    }
    if (typography.fontWeight) {
      docStyle.setProperty('--lean-editor-font-weight', typography.fontWeight)
    }
    if (typeof typography.lineHeight === 'number' && typography.lineHeight > 0) {
      docStyle.setProperty('--lean-editor-line-height', String(typography.lineHeight))
    }
    docStyle.setProperty(
      '--lean-editor-ligatures',
      typography.fontLigatures ? 'normal' : 'none'
    )
    view.dispatch({
      effects: wordWrapCompartment.reconfigure(
        typography.wordWrap === 'on' ? EditorView.lineWrapping : []
      )
    })
  }

  // -------------------------------------------------------------------------
  // LSP Completion Source (merged with Unicode completion)
  // -------------------------------------------------------------------------
  async function lspCompletionSource(context: CompletionContext): Promise<CompletionResult | null> {
    if (!identity) return null

    const line = context.state.doc.lineAt(context.pos)
    const offsetInLine = context.pos - line.from

    // Yield to Unicode backslash completion while typing `\...`
    if (settings.unicodeInput && findBackslashPrefix(line.text, offsetInLine)) {
      return null
    }

    const wordMatch = context.matchBefore(/[A-Za-z0-9_'₀₁₂₃₄₅₆₇₈₉\p{L}]+/u)
    const prevChar = offsetInLine > 0 ? line.text[offsetInLine - 1] : ''
    if (!context.explicit && !wordMatch && prevChar !== '.') {
      return null
    }

    const pos = offsetToLspPosition(context.state.doc, context.pos)
    let items: LeanCompletionItem[] = []
    try {
      const response = await pluginRequest('lean.completion', pos)
      items = response.items
    } catch {
      return null
    }

    if (items.length === 0) return null

    const options: Completion[] = items.map((item) => {
      const completion: Completion = {
        label: item.label,
        detail: item.detail,
        type: item.kind !== undefined ? LSP_COMPLETION_KIND_MAP[item.kind] : undefined,
        apply: item.insertText ?? item.label
      }
      if (item.documentation) {
        const docText = item.documentation
        completion.info = () => renderSafeMarkdown(docText)
      }
      return completion
    })

    return {
      from: wordMatch ? wordMatch.from : context.pos,
      options
    }
  }

  // -------------------------------------------------------------------------
  // Hover Tooltip (lean.hover)
  // -------------------------------------------------------------------------
  const leanHoverExtension = hoverTooltip(
    async (editorView, pos): Promise<Tooltip | null> => {
      if (!identity) return null
      const lspPos = offsetToLspPosition(editorView.state.doc, pos)
      let result
      try {
        result = await pluginRequest('lean.hover', lspPos)
      } catch {
        return null
      }
      if (!result || !result.markdown.trim()) {
        return null
      }

      let from = pos
      let end: number | undefined
      if (result.range) {
        from = lspPositionToOffset(editorView.state.doc, result.range.start)
        const computedEnd = lspPositionToOffset(editorView.state.doc, result.range.end)
        if (computedEnd > from) {
          end = computedEnd
        }
      }

      const markdown = result.markdown
      return {
        pos: from,
        end,
        above: true,
        create() {
          return { dom: renderSafeMarkdown(markdown) }
        }
      }
    },
    { hoverTime: 260 }
  )

  // -------------------------------------------------------------------------
  // Navigation, Drawers, Outline, and InfoView
  // -------------------------------------------------------------------------
  function jumpToLspPosition(pos: LspPosition, range?: LspRange): void {
    const from = lspPositionToOffset(view.state.doc, range?.start ?? pos)
    const to = range ? lspPositionToOffset(view.state.doc, range.end) : from
    view.dispatch({
      selection: { anchor: from },
      effects: EditorView.scrollIntoView(from, { y: 'center' })
    })
    flashJumpRange(view, from, to)
    view.focus()
    infoView.scheduleRefresh(0)
  }

  function applyPendingJump(jump: LeanPendingJump): void {
    navSeq++
    const end = { line: jump.endLine ?? jump.line, character: jump.endCharacter ?? jump.character }
    jumpToLspPosition(jump, { start: jump, end })
  }

  function closeBottomDrawer(): void {
    if (bottomDrawer.contains(document.activeElement)) view.focus()
    bottomDrawer.hidden = true
    drawerBody.replaceChildren()
  }

  let navSeq = 0
  let outlineSeq = 0
  let pickerSeq = 0
  const pickerTitles = {
    definition: 'Definitions',
    typeDefinition: 'Type Definitions',
    declaration: 'Declarations',
    peekDefinition: 'Peek Definitions'
  }
  const emptyResults = {
    definition: 'No definition found',
    typeDefinition: 'No type definition found',
    declaration: 'No declaration found',
    peekDefinition: 'No definition found'
  }

  function showLocationDrawer(
    locations: readonly LeanLocation[],
    mode: LeanNavigationSource | 'references',
    peekOnly: boolean,
    subtitle = ''
  ): void {
    externalPeek.close()
    const title = mode === 'references' ? 'References' : pickerTitles[mode]
    drawerTitle.textContent = `${title} (${locations.length})`
    drawerSubtitle.textContent = subtitle
    drawerBody.replaceChildren()
    for (const location of locations) {
      const row = el('button', 'lean4-ref-item')
      row.type = 'button'
      const { targetKind, uri, range: { start, end } } = location
      const path = location.relativePath ?? uri.replace(/^file:\/\//, '')
      let prefix = ''
      if (targetKind === 'dependency') {
        prefix = '[dep] '
      } else if (targetKind === 'external' || location.isExternal) {
        prefix = mode === 'references' ? '[ext] ' : '[core] '
      }
      row.append(
        el('span', 'lean4-ref-path', prefix + path),
        el('span', 'lean4-ref-loc', `${start.line + 1}:${start.character + 1}`),
        el('span', 'lean4-ref-preview', location.preview?.trim() ?? '')
      )
      row.title = prefix + path
      row.addEventListener('click', () => {
        if (mode !== 'references') closeBottomDrawer()
        void openLocation({
          uri, ...start, endLine: end.line, endCharacter: end.character
        }, peekOnly, mode === 'references' ? 'definition' : mode)
      })
      drawerBody.append(row)
    }
    if (!locations.length) {
      drawerBody.append(el('div', 'lean4-picker-empty', `No ${title.toLowerCase()} found.`))
    }
    bottomDrawer.hidden = false
    if (mode !== 'references') drawerBody.querySelector('button')?.focus()
  }

  async function handleDefinitionResult(
    result: LeanDefinitionResult & { source: LeanNavigationSource },
    seq: number,
    reqUri: string,
    reqDoc: typeof view.state.doc,
    peekOnly: boolean
  ): Promise<void> {
    if (seq !== navSeq || identity?.uri !== reqUri || view.state.doc !== reqDoc) return
    const { source, location: loc } = result
    switch (result.kind) {
      case 'same-file':
        if (loc) {
          externalPeek.close()
          jumpToLspPosition(loc.range.start, loc.range)
          return
        }
        break
      case 'opened-workspace-file': {
        externalPeek.close()
        const target = loc?.relativePath ?? loc?.uri ?? 'workspace file'
        showToast(loc?.targetKind === 'dependency' ? `Opened dependency: ${target}` : `Opened ${target}`)
        return
      }
      case 'multiple':
        showLocationDrawer(result.locations ?? [], source, peekOnly)
        return
      case 'external-file': {
        let peek = result.peek
        if (!peek && loc) {
          const loaded = await pluginRequest('lean.readExternalFile', {
            uri: loc.uri, line: loc.range.start.line, contextLines: 80
          })
          if (seq !== navSeq || identity?.uri !== reqUri || view.state.doc !== reqDoc) return
          if (loaded) peek = { ...loaded, character: loc.range.start.character }
        }
        if (peek) {
          closeBottomDrawer()
          externalPeek.open({ ...peek, targetKind: loc?.targetKind ?? peek.targetKind })
          if (result.message) showToast(result.message)
        } else {
          showToast(result.message ?? 'Could not read external file')
        }
        return
      }
    }
    showToast(result.message || emptyResults[source])
  }

  async function runNavigation(
    mode: LeanNavigationSource,
    peekOnly: boolean,
    request: () => Promise<LeanDefinitionResult>
  ): Promise<void> {
    const seq = ++navSeq
    if (!identity) {
      showToast('Bind this file to a workspace .lean file first')
      return
    }
    const reqUri = identity.uri
    const reqDoc = view.state.doc
    try {
      await flushDidChange()
      if (seq !== navSeq || identity?.uri !== reqUri || view.state.doc !== reqDoc) return
      const result = await request()
      await handleDefinitionResult({ ...result, source: result.source ?? mode }, seq, reqUri, reqDoc, peekOnly)
    } catch (err) {
      if (seq === navSeq && identity?.uri === reqUri && view.state.doc === reqDoc) {
        showToast(`Navigation failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  function triggerNavigationAt(offset: number, mode: LeanNavigationSource): Promise<void> {
    const pos = offsetToLspPosition(view.state.doc, offset)
    const peekOnly = mode === 'peekDefinition'
    return runNavigation(mode, peekOnly, () => {
      if (peekOnly) return pluginRequest('lean.peekDefinition', pos)
      return pluginRequest(`lean.${mode}`, { ...pos, openIfCrossFile: true })
    })
  }

  function triggerPeekDefinitionAt(offset: number): Promise<void> {
    return triggerNavigationAt(offset, 'peekDefinition')
  }

  function openLocation(
    jump: LeanPendingJump,
    peekOnly: boolean,
    source: LeanNavigationSource,
    openInEditor = false
  ): Promise<void> {
    return runNavigation(source, peekOnly, () =>
      pluginRequest('lean.openLocation', {
        ...jump,
        peekOnly,
        ...(openInEditor ? { openInEditor: true } : {})
      })
    )
  }

  async function triggerReferencesAt(offset: number): Promise<void> {
    if (!identity) {
      showToast('Bind this file to a workspace .lean file first')
      return
    }
    const seq = ++navSeq
    const reqUri = identity.uri
    const reqDoc = view.state.doc
    const pos = offsetToLspPosition(reqDoc, offset)
    try {
      await flushDidChange()
      if (seq !== navSeq || identity?.uri !== reqUri || view.state.doc !== reqDoc) return
      const response = await pluginRequest('lean.references', {
        ...pos,
        includeDeclaration: true
      })
      if (seq !== navSeq || identity?.uri !== reqUri || view.state.doc !== reqDoc) return
      showLocationDrawer(response.items, 'references', false, `from Ln ${pos.line + 1}, Col ${pos.character + 1}`)
    } catch (err) {
      if (seq !== navSeq || identity?.uri !== reqUri || view.state.doc !== reqDoc) return
      showToast(`References failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Document Symbols Outline
  interface FlattenedSymbol {
    symbol: LeanSymbolItem
    depth: number
  }

  function flattenSymbols(
    items: readonly LeanSymbolItem[],
    query: string,
    depth = 0,
    out: FlattenedSymbol[] = []
  ): FlattenedSymbol[] {
    const lower = query.trim().toLowerCase()
    for (const item of items) {
      const matchesSelf =
        lower.length === 0 ||
        item.name.toLowerCase().includes(lower) ||
        (item.detail?.toLowerCase().includes(lower) ?? false)
      const childMatches: FlattenedSymbol[] = []
      if (item.children && item.children.length > 0) {
        flattenSymbols(item.children, query, depth + 1, childMatches)
      }
      if (matchesSelf || childMatches.length > 0) {
        out.push({ symbol: item, depth })
        out.push(...childMatches)
      }
    }
    return out
  }

  function renderOutlineList(): FlattenedSymbol[] {
    const visible = flattenSymbols(outlineSymbols, outlineSearch.value)
    outlineList.replaceChildren()

    if (visible.length === 0) {
      outlineList.append(el('div', 'lean4-picker-empty', 'No matching symbols.'))
      outlineSelectedIdx = 0
      return visible
    }

    outlineSelectedIdx = Math.max(0, Math.min(outlineSelectedIdx, visible.length - 1))

    visible.forEach(({ symbol, depth }, idx) => {
      const row = el('button', 'lean4-outline-item')
      row.type = 'button'
      row.style.paddingLeft = `${8 + depth * 16}px`
      if (idx === outlineSelectedIdx) {
        row.dataset.selected = 'true'
      }

      const left = el('span', 'lean4-outline-item-left')
      const kindLabel = LSP_SYMBOL_KIND_LABELS[symbol.kind] ?? 'sym'
      left.append(el('span', 'lean4-sym-kind', kindLabel))
      left.append(
        el(
          'span',
          'lean4-sym-name',
          symbol.detail ? `${symbol.name} — ${symbol.detail}` : symbol.name
        )
      )
      row.append(left)
      row.append(el('span', 'lean4-sym-line', `Ln ${symbol.selectionRange.start.line + 1}`))

      row.addEventListener('click', () => {
        closeOutline()
        jumpToLspPosition(symbol.selectionRange.start)
      })
      outlineList.append(row)
    })

    return visible
  }

  function closeOutline(): void {
    outlineModal.hidden = true
    view.focus()
  }

  async function openOutline(): Promise<void> {
    if (!identity) {
      showToast('Bind this file to a workspace .lean file first')
      return
    }
    const seq = ++outlineSeq
    const reqUri = identity.uri
    outlineModal.hidden = false
    outlineSearch.value = ''
    outlineSelectedIdx = 0
    outlineList.replaceChildren(el('div', 'lean4-picker-empty', 'Loading symbols…'))
    outlineSearch.focus()

    try {
      const response = await pluginRequest('lean.documentSymbols', {})
      if (seq !== outlineSeq || identity?.uri !== reqUri) return
      outlineSymbols = response.symbols
      renderOutlineList()
    } catch (err) {
      if (seq !== outlineSeq || identity?.uri !== reqUri) return
      outlineList.replaceChildren(
        el(
          'div',
          'lean4-picker-empty',
          `Failed to load symbols: ${err instanceof Error ? err.message : String(err)}`
        )
      )
    }
  }

  // File Picker Popover (for ambiguous/unresolved or manual rebinding)
  function renderPickerCandidates(files: readonly LeanFileCandidate[]): void {
    pickerList.replaceChildren()
    if (files.length === 0) {
      pickerList.append(el('div', 'lean4-picker-empty', 'No .lean files found.'))
      return
    }
    for (const file of files) {
      const btn = el('button', 'lean4-picker-item')
      btn.type = 'button'
      btn.append(el('span', undefined, file.relativePath))
      if (file.sandbox) {
        const label = file.workspaceName?.startsWith(`${file.sandbox.name}/`)
          ? file.workspaceName
          : file.sandbox.name
        btn.append(el('span', 'lean4-sbx-badge', `[sbx: ${label}]`))
      }
      btn.title = file.workspaceName ? `${file.workspaceName}\n${file.filePath}` : file.filePath
      btn.addEventListener('click', () => {
        void bindToFile(file)
      })
      pickerList.append(btn)
    }
  }

  function applyDiagnostics(next: LeanDiagnostic[]): void {
    diagnostics = next
    diagCycleIndex = 0

    const cmDiagnostics: Diagnostic[] = diagnostics.map((d) => {
      const from = lspPositionToOffset(view.state.doc, d.range.start)
      let to = lspPositionToOffset(view.state.doc, d.range.end)
      if (to <= from && from < view.state.doc.length) {
        to = Math.min(view.state.doc.length, from + 1)
      }
      return {
        from,
        to,
        severity: d.severity,
        message: d.message,
        source: d.source ?? 'lean4'
      }
    })

    view.dispatch(setDiagnostics(view.state, cmDiagnostics))
    updateDiagnosticCounts()
    infoView.setDiagnostics(diagnostics)
  }

  function resetEditorHistory(): void {
    if (!editorViewRef) return
    applyingRemote = true
    try {
      // Remove and re-add history() in two dispatches so CodeMirror drops the singleton historyField state.
      editorViewRef.dispatch({ effects: historyCompartment.reconfigure([]) })
      editorViewRef.dispatch({ effects: historyCompartment.reconfigure(history()) })
    } finally {
      applyingRemote = false
    }
  }

  function applyBoundIdentity(
    nextIdentity: LeanDocumentIdentity,
    pendingJump?: LeanPendingJump | null
  ): void {
    const prevUri = identity?.uri
    const uriChanged = prevUri !== nextIdentity.uri
    if (uriChanged) {
      cancelPendingDidChange()
      navSeq++
    }
    identity = nextIdentity
    unboundTracked = false
    activeWorkspaceId = nextIdentity.workspaceId
    resolutionStatus = 'resolved'
    candidates = []
    pickerPopover.hidden = true
    updateFilePill()
    if (prevUri && prevUri !== nextIdentity.uri) {
      resetEditorHistory()
    }
    if (uriChanged) {
      isElaborating = false
      updateStatusBadge()
      applyDiagnostics(latestDiagnosticsByUri.get(nextIdentity.uri) ?? [])
      externalPeek.close()
      closeBottomDrawer()
      if (!outlineModal.hidden) closeOutline()
    }
    if (pendingJump) {
      applyPendingJump(pendingJump)
    } else {
      infoView.scheduleRefresh(0)
    }
  }

  let bindSeq = 0

  async function bindToFile(file: LeanFileCandidate): Promise<void> {
    pickerPopover.hidden = true
    const seq = ++bindSeq
    const startReplaceSeq = replaceSeq
    const sentText = view.state.doc.toString()
    try {
      const response = await pluginRequest('lean.bindDocument', {
        workspaceId: file.workspaceId,
        relativePath: file.relativePath,
        text: sentText,
        version: docVersion
      })
      if (disposed || seq !== bindSeq || replaceSeq !== startReplaceSeq) return
      if (typeof response.beamAvailable === 'boolean') {
        beamAvailable = response.beamAvailable
        infoView.setBeamConfig({ available: beamAvailable, enabled: settings.enableBeam })
      }
      applyBoundIdentity(response.identity, response.pendingJump)
      showToast(`Bound to ${response.identity.relativePath}`)
      const currentText = view.state.doc.toString()
      if (currentText !== sentText) {
        scheduleDidChange(currentText, 0)
      }
    } catch (err) {
      if (disposed || seq !== bindSeq || replaceSeq !== startReplaceSeq) return
      showToast(`Bind failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async function queryWorkspaceFiles(query: string): Promise<void> {
    const seq = ++pickerSeq
    try {
      const response = await pluginRequest('lean.listWorkspaceFiles', {
        workspaceId: activeWorkspaceId,
        query: query.trim() || undefined
      })
      if (seq !== pickerSeq) return
      renderPickerCandidates(response.files)
    } catch {
      if (seq !== pickerSeq) return
      renderPickerCandidates(candidates)
    }
  }

  function openFilePicker(): void {
    pickerPopover.hidden = false
    pickerSearch.value = ''
    if (candidates.length > 0) {
      renderPickerCandidates(candidates)
    } else {
      pickerList.replaceChildren(el('div', 'lean4-picker-empty', 'Searching workspace…'))
    }
    void queryWorkspaceFiles('')
    pickerSearch.focus()
  }

  // Debounced lean.didChange sender with explicit flush for navigation accuracy
  let pendingDidChange: { text: string; expectedUri: string | null } | null = null
  let unboundTracked = false
  let inFlightDidChange: Promise<void> | null = null
  let inFlightReplace: Promise<void> | null = null
  let replaceOrigin: { uri: string; text: string } | null = null
  let lastReplacedText: string | null = null
  let pendingDrafts: Array<{ base: string; text: string }> = []
  let replaceSeq = 0

  function cancelPendingDidChange(): void {
    if (didChangeTimer !== null) {
      window.clearTimeout(didChangeTimer)
      didChangeTimer = null
    }
    pendingDidChange = null
  }

  async function flushDidChange(): Promise<void> {
    if (inFlightReplace) {
      await inFlightReplace
    }
    if (didChangeTimer !== null) {
      window.clearTimeout(didChangeTimer)
      didChangeTimer = null
    }
    const matchesCurrentBinding =
      pendingDidChange !== null && (
        pendingDidChange.expectedUri === null
          ? !identity && unboundTracked
          : identity !== null && pendingDidChange.expectedUri === identity.uri
      )
    if (matchesCurrentBinding && pendingDidChange !== null) {
      const { text, expectedUri } = pendingDidChange
      pendingDidChange = null
      docVersion++
      const send = pluginRequest('lean.didChange', { text, version: docVersion, expectedUri })
        .then(() => {}, () => {})
      inFlightDidChange = send
      try {
        await send
      } finally {
        if (inFlightDidChange === send) {
          inFlightDidChange = null
          const queued = pendingDidChange as { text: string; expectedUri: string | null } | null
          if (queued !== null && queued.expectedUri === null && didChangeTimer === null && !identity && unboundTracked) {
            void flushDidChange()
          }
        }
      }
      return
    }
    pendingDidChange = null
    if (inFlightDidChange) {
      await inFlightDidChange
    }
  }

  function scheduleDidChange(text: string, delayMs = 120): void {
    if (!identity && !unboundTracked) return
    pendingDidChange = { text, expectedUri: identity ? identity.uri : null }
    if (didChangeTimer !== null) {
      window.clearTimeout(didChangeTimer)
      didChangeTimer = null
    }
    if (delayMs === 0 && !identity && unboundTracked) {
      void flushDidChange()
      return
    }
    didChangeTimer = window.setTimeout(() => {
      didChangeTimer = null
      void flushDidChange()
    }, delayMs)
  }

  // -------------------------------------------------------------------------
  // CodeMirror 6 EditorView
  // -------------------------------------------------------------------------
  const editorKeybindings = keymap.of([
    {
      key: 'F12',
      run(editorView) {
        void triggerNavigationAt(editorView.state.selection.main.head, 'definition')
        return true
      }
    },
    {
      key: 'Shift-F12',
      run(editorView) {
        void triggerReferencesAt(editorView.state.selection.main.head)
        return true
      }
    },
    {
      key: 'Alt-F12',
      run(editorView) {
        void triggerPeekDefinitionAt(editorView.state.selection.main.head)
        return true
      }
    },
    {
      key: 'Mod-Shift-r',
      run() {
        void restartFile()
        return true
      }
    },
    {
      key: 'Mod-Shift-o',
      run() {
        void openOutline()
        return true
      }
    },
    {
      key: 'Mod-Shift-i',
      run() {
        setInfoViewOpen(!infoView.isOpen())
        return true
      }
    },
    { key: 'Escape', run: closeEditorOverlay }
  ])

  const view = new EditorView({
    parent: editorHost,
    state: EditorState.create({
      doc: session.value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        historyCompartment.of(history()),
        foldGutter(),
        drawSelection(),
        dropCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        closeBrackets(),
        leanLanguage(),
        createUnicodeInputExtension(() => settings.unicodeInput),
        createLeanAutocompletion(() => settings.unicodeInput, lspCompletionSource),
        lintGutter(),
        linter(null),
        leanHoverExtension,
        createModClickNavigationExtension({ onNavigate: pos => void triggerNavigationAt(pos, 'definition') }),
        createJumpFlashExtension(),
        editorKeybindings,
        keymap.of([
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...completionKeymap,
          ...lintKeymap,
          indentWithTab
        ]),
        wordWrapCompartment.of([]),
        readOnlyCompartment.of(EditorState.readOnly.of(session.readOnly)),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !applyingRemote) {
            const nextText = update.state.doc.toString()
            session.change(nextText)
            if (!inFlightReplace) {
              scheduleDidChange(nextText, identity ? 120 : 0)
            }
          }
          if (update.selectionSet || update.docChanged) {
            infoView.scheduleRefresh(120)
          }
        })
      ]
    })
  })
  editorViewRef = view
  const contextMenu = createEditorContextMenu({
    view,
    onAction(action, offset) {
      switch (action) {
        case 'references': return void triggerReferencesAt(offset)
        case 'toggleInfoView': return setInfoViewOpen(!infoView.isOpen())
        case 'documentSymbols': return void openOutline()
        case 'restartFile': return void restartFile()
        default: return void triggerNavigationAt(offset, action)
      }
    }
  })

  // Apply external document replacements (outside edits, 3-way merges, or host tab reuse).
  // Ask the worker whether the replacement belongs to the current file or a different file before
  // any didChange can be sent under the previous URI.
  disposables.push(
    session.onReplace((next) => {
      const current = view.state.doc.toString()
      const normalizedNext = next.replace(/\r\n?/g, '\n')
      cancelPendingDidChange()
      navSeq++
      if (current !== normalizedNext) {
        const prevAnchor = view.state.selection.main.anchor
        const prevHead = view.state.selection.main.head
        applyingRemote = true
        try {
          view.dispatch({
            changes: { from: 0, to: current.length, insert: normalizedNext },
            selection: {
              anchor: Math.min(prevAnchor, normalizedNext.length),
              head: Math.min(prevHead, normalizedNext.length)
            },
            annotations: Transaction.addToHistory.of(false)
          })
        } finally {
          applyingRemote = false
        }
      }
      const seq = ++replaceSeq
      const unbindFailedSync = () => {
        cancelPendingDidChange()
        identity = null
        unboundTracked = false
        resolutionStatus = 'unresolved'
        candidates = []
        updateFilePill()
        resetEditorHistory()
        isElaborating = false
        updateStatusBadge()
        applyDiagnostics([])
        externalPeek.close()
        closeBottomDrawer()
        void pluginRequest('lean.didClose', {}).catch(() => {})
      }
      // Capture the confirmed pre-replace local buffer (including any unsent debounced edits)
      // before applying the replacement so the worker can recognize three-way merges even when
      // a local edit has not flushed yet. Across overlapping in-flight replacements, keep the
      // initial origin and record any local draft edits typed on top of the previous replacement.
      if (!inFlightReplace) {
        replaceOrigin = identity ? { uri: identity.uri, text: current } : null
        pendingDrafts = []
      } else if (lastReplacedText !== null && current !== lastReplacedText) {
        pendingDrafts.push({ base: lastReplacedText, text: current })
        if (pendingDrafts.length > 8) pendingDrafts.shift()
      }
      lastReplacedText = normalizedNext
      const origin = replaceOrigin
      const drafts = pendingDrafts.length > 0 ? [...pendingDrafts] : undefined
      // If a previous replacement is still in flight, our local identity may lag behind the worker;
      // omit expectedUri so this newer replacement supersedes cleanly instead of being rejected.
      let expectedUri = inFlightReplace ? undefined : identity?.uri
      const sync = (async () => {
        try {
          let response
          for (let attempt = 0; attempt < 2; attempt++) {
            docVersion++
            const sentVersion = docVersion
            response = await pluginRequest('lean.syncReplacedDocument', {
              text: normalizedNext,
              version: sentVersion,
              workspaceId: identity?.sandbox ? identity.workspaceId : undefined,
              expectedUri,
              previousText: origin?.text,
              previousUri: origin?.uri,
              previousDrafts: drafts
            })
            if (disposed || seq !== replaceSeq) return
            docVersion = Math.max(docVersion, response.version)
            if (typeof response.beamAvailable === 'boolean') {
              beamAvailable = response.beamAvailable
              infoView.setBeamConfig({ available: beamAvailable, enabled: settings.enableBeam })
            }
            const mismatchKept =
              response.ignored === true ||
              (response.action === 'kept' && expectedUri !== undefined && response.identity?.uri !== expectedUri)
            if (!mismatchKept) break
            if (attempt === 1) {
              unbindFailedSync()
              return
            }
            expectedUri = response.identity?.uri
          }
          if (!response || disposed || seq !== replaceSeq) return
          if (response.action === 'rebound' && response.identity) {
            applyBoundIdentity(response.identity, response.pendingJump)
          } else if (response.action === 'unresolved') {
            cancelPendingDidChange()
            identity = null
            unboundTracked = true
            resolutionStatus = response.status
            candidates = response.candidates
            updateFilePill()
            resetEditorHistory()
            isElaborating = false
            updateStatusBadge()
            applyDiagnostics([])
            externalPeek.close()
            closeBottomDrawer()
            renderPickerCandidates(candidates)
            pickerPopover.hidden = false
          } else if (response.identity && response.identity.uri !== identity?.uri) {
            applyBoundIdentity(response.identity, response.pendingJump)
          } else {
            infoView.scheduleRefresh(40)
          }
          const latestText = view.state.doc.toString()
          if (latestText !== normalizedNext && (identity || unboundTracked)) {
            scheduleDidChange(latestText, 0)
          }
        } catch {
          if (!disposed && seq === replaceSeq) {
            unbindFailedSync()
          }
          // Do not fall back to sending unverified text under the previous URI.
        }
      })()
      inFlightReplace = sync
      void sync.finally(() => {
        if (inFlightReplace === sync) {
          inFlightReplace = null
          replaceOrigin = null
          lastReplacedText = null
          pendingDrafts = []
        }
      })
    })
  )

  // -------------------------------------------------------------------------
  // Header, Drawer, Outline & Splitter Event Wiring
  // -------------------------------------------------------------------------
  filePill.addEventListener('click', () => {
    if (pickerPopover.hidden) {
      openFilePicker()
    } else {
      pickerPopover.hidden = true
    }
  })

  pickerSearch.addEventListener('input', () => {
    if (pickerSearchTimer !== null) window.clearTimeout(pickerSearchTimer)
    pickerSearchTimer = window.setTimeout(() => {
      pickerSearchTimer = null
      void queryWorkspaceFiles(pickerSearch.value)
    }, 100)
  })

  document.addEventListener('click', (event) => {
    if (!pickerPopover.hidden && !pickerAnchor.contains(event.target as Node)) {
      pickerPopover.hidden = true
    }
  })

  diagCountsBtn.addEventListener('click', () => {
    if (diagnostics.length === 0) return
    const target = diagnostics[diagCycleIndex % diagnostics.length]
    diagCycleIndex++
    jumpToLspPosition(target.range.start)
  })

  outlineBtn.addEventListener('click', () => {
    void openOutline()
  })

  refsBtn.addEventListener('click', () => {
    void triggerReferencesAt(view.state.selection.main.head)
  })

  async function restartFile(): Promise<void> {
    try {
      await pluginRequest('lean.restartFile', {})
      showToast('Restarting Lean file…')
    } catch (err) {
      showToast(`Restart failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  restartBtn.addEventListener('click', () => void restartFile())

  infoViewBtn.addEventListener('click', () => {
    setInfoViewOpen(!infoView.isOpen())
  })

  drawerCloseBtn.addEventListener('click', closeBottomDrawer)

  outlineCloseBtn.addEventListener('click', closeOutline)
  outlineModal.addEventListener('click', (event) => {
    if (event.target === outlineModal) closeOutline()
  })

  outlineSearch.addEventListener('input', () => {
    outlineSelectedIdx = 0
    renderOutlineList()
  })

  outlineSearch.addEventListener('keydown', (event) => {
    const visible = flattenSymbols(outlineSymbols, outlineSearch.value)
    if (event.key === 'Escape') {
      event.preventDefault()
      closeOutline()
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (visible.length > 0) {
        outlineSelectedIdx = (outlineSelectedIdx + 1) % visible.length
        renderOutlineList()
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (visible.length > 0) {
        outlineSelectedIdx = (outlineSelectedIdx - 1 + visible.length) % visible.length
        renderOutlineList()
      }
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const chosen = visible[outlineSelectedIdx]
      if (chosen) {
        closeOutline()
        jumpToLspPosition(chosen.symbol.selectionRange.start)
      }
    }
  })

  function closeEditorOverlay(): boolean {
    if (contextMenu.isOpen()) {
      contextMenu.close()
      view.focus()
    } else if (!outlineModal.hidden) {
      closeOutline()
    } else if (!pickerPopover.hidden) {
      pickerPopover.hidden = true
    } else if (externalPeek.isOpen()) {
      externalPeek.close()
    } else if (!bottomDrawer.hidden) {
      closeBottomDrawer()
    } else {
      return false
    }
    return true
  }

  const handleGlobalKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && !event.defaultPrevented && closeEditorOverlay()) {
      event.preventDefault()
    }
  }
  window.addEventListener('keydown', handleGlobalKeydown)

  // Resizable InfoView split handle
  let draggingSplit = false
  splitter.addEventListener('pointerdown', (event) => {
    draggingSplit = true
    splitter.dataset.dragging = 'true'
    splitter.setPointerCapture(event.pointerId)
  })
  splitter.addEventListener('pointermove', (event) => {
    if (!draggingSplit) return
    const rect = workspace.getBoundingClientRect()
    const desired = rect.right - event.clientX
    const minWidth = 240
    const maxWidth = Math.max(minWidth, Math.floor(rect.width * 0.62))
    const clamped = Math.max(minWidth, Math.min(desired, maxWidth))
    infoView.element.style.width = `${clamped}px`
  })
  const stopDragging = () => {
    if (!draggingSplit) return
    draggingSplit = false
    delete splitter.dataset.dragging
  }
  splitter.addEventListener('pointerup', stopDragging)
  splitter.addEventListener('pointercancel', stopDragging)

  // -------------------------------------------------------------------------
  // Worker Events (orca.plugin.on)
  // -------------------------------------------------------------------------
  disposables.push(
    orca.plugin.on('lean.diagnostics', (payload) => {
      if (payload.uri) {
        if (latestDiagnosticsByUri.has(payload.uri)) latestDiagnosticsByUri.delete(payload.uri)
        latestDiagnosticsByUri.set(payload.uri, payload.diagnostics)
        if (latestDiagnosticsByUri.size > 16) {
          const oldest = latestDiagnosticsByUri.keys().next().value
          if (oldest !== undefined) latestDiagnosticsByUri.delete(oldest)
        }
      }
      if (identity && payload.uri && payload.uri !== identity.uri) return
      applyDiagnostics(payload.diagnostics)
    })
  )

  disposables.push(
    orca.plugin.on('lean.fileProgress', (progress) => {
      if (identity && progress.uri && progress.uri !== identity.uri) return
      const wasElaborating = isElaborating
      isElaborating = !progress.done && progress.processing.length > 0
      updateStatusBadge()
      if (progress.done && wasElaborating && infoView.isOpen()) {
        infoView.scheduleRefresh(40)
      }
    })
  )

  disposables.push(
    orca.plugin.on('lean.serverStatus', (status) => {
      if (identity && status.workspaceId && status.workspaceId !== identity.workspaceId) return
      serverState = status.state
      serverMessage = status.message
      updateStatusBadge()
    })
  )

  disposables.push(
    orca.plugin.on('lean.identityUpdated', ({ identity: nextIdentity, pendingJump, beamAvailable: nextBeamAvailable }) => {
      if (inFlightReplace) return
      if (typeof nextBeamAvailable === 'boolean') {
        beamAvailable = nextBeamAvailable
        infoView.setBeamConfig({ available: beamAvailable, enabled: settings.enableBeam })
      }
      applyBoundIdentity(nextIdentity, pendingJump)
    })
  )

  disposables.push(
    orca.plugin.on('lean.jumpTo', (jump: LeanPendingJump) => {
      if (identity && jump.uri && jump.uri !== identity.uri) return
      applyPendingJump(jump)
    })
  )

  disposables.push(
    orca.plugin.on('lean.toggleInfoView', ({ force }) => {
      setInfoViewOpen(force ?? !infoView.isOpen())
    })
  )

  disposables.push(
    orca.plugin.on('lean.triggerBeamProbe', () => {
      setInfoViewOpen(true)
      infoView.focusBeamProbe()
    })
  )

  disposables.push(
    orca.plugin.on('lean.typographyChanged', (typography) => {
      applyTypography(typography)
    })
  )

  // Direct frame typography event if supported
  try {
    disposables.push(
      orca.on('editor.typography.changed', (typography) => {
        applyTypography(typography)
      })
    )
  } catch {
    // Worker also forwards typography updates via `lean.typographyChanged`
  }

  // Live plugin settings updates (e.g. toggling unicodeInput)
  try {
    disposables.push(
      orca.settings.onDidChange(async () => {
        try {
          const all = await orca.settings.get()
          if (typeof all.unicodeInput === 'boolean') {
            settings = { ...settings, unicodeInput: all.unicodeInput }
          }
          if (typeof all.infoViewDefaultOpen === 'boolean') {
            settings = { ...settings, infoViewDefaultOpen: all.infoViewDefaultOpen }
          }
          if (typeof all.enableBeam === 'boolean') {
            settings = { ...settings, enableBeam: all.enableBeam }
            infoView.setBeamConfig({ available: beamAvailable, enabled: settings.enableBeam })
          }
        } catch {
          // Ignore transient settings errors
        }
      })
    )
  } catch {
    // Ignore when settings listener is unavailable
  }

  // -------------------------------------------------------------------------
  // Initial Host Typography + Worker Registration
  // -------------------------------------------------------------------------
  const initReplaceSeq = replaceSeq

  if (orca.host.has('editor.readTypography')) {
    try {
      const initialTypography = await orca.host.call('editor.readTypography')
      applyTypography(initialTypography)
    } catch {
      // Fall back to CSS variable defaults
    }
  }

  if (disposed) return

  if (replaceSeq !== initReplaceSeq) {
    // A session.onReplace already occurred while awaiting startup host metadata; do not send a
    // stale lean.registerDocument that could supersede the replacement sync.
    try {
      const all = await orca.settings.get()
      if (disposed) return
      settings = {
        serverCommand: typeof all.serverCommand === 'string' ? all.serverCommand : '',
        enableBeam: all.enableBeam !== false,
        unicodeInput: all.unicodeInput !== false,
        infoViewDefaultOpen: all.infoViewDefaultOpen !== false
      }
      infoView.setBeamConfig({ available: beamAvailable, enabled: settings.enableBeam })
      setInfoViewOpen(settings.infoViewDefaultOpen)
    } catch {
      // Ignore transient settings errors
    }
  } else {
    const registeredText = view.state.doc.toString()
    try {
      const registration = await pluginRequest('lean.registerDocument', {
        text: registeredText,
        version: docVersion
      })
      if (disposed) return
      settings = registration.settings
      beamAvailable = Boolean(registration.beamAvailable)
      infoView.setBeamConfig({ available: beamAvailable, enabled: settings.enableBeam })
      setInfoViewOpen(settings.infoViewDefaultOpen)

      if (replaceSeq === initReplaceSeq) {
        identity = registration.identity
        unboundTracked = identity === null
        candidates = registration.candidates
        resolutionStatus = registration.status
        activeWorkspaceId = identity ? identity.workspaceId : undefined
        const currentText = view.state.doc.toString()
        if (currentText !== registeredText && (identity || unboundTracked)) {
          scheduleDidChange(currentText, 0)
        }
        updateFilePill()

        if (registration.status === 'ambiguous' || registration.status === 'unresolved') {
          renderPickerCandidates(candidates)
          pickerPopover.hidden = false
        }

        if (registration.pendingJump) {
          applyPendingJump(registration.pendingJump)
        } else {
          infoView.scheduleRefresh(40)
        }
      }
    } catch (err) {
      if (disposed) return
      if (replaceSeq === initReplaceSeq) {
        resolutionStatus = 'unresolved'
        updateFilePill()
        serverState = 'error'
        serverMessage = err instanceof Error ? err.message : 'Worker unavailable'
        updateStatusBadge()
      }
    }
  }

  // Cleanup on frame unload
  const cleanup = () => {
    disposed = true
    replaceSeq++
    cancelPendingDidChange()
    if (toastTimer !== null) window.clearTimeout(toastTimer)
    if (pickerSearchTimer !== null) window.clearTimeout(pickerSearchTimer)
    window.removeEventListener('keydown', handleGlobalKeydown)
    navSeq++
    contextMenu.dispose()
    infoView.dispose()
    externalPeek.dispose()
    void pluginRequest('lean.didClose', {}).catch(() => {})
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // Ignore cleanup errors
      }
    }
    session.dispose()
    view.destroy()
  }

  window.addEventListener('pagehide', cleanup, { once: true })
}

void mountEditor()
