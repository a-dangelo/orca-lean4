import type {
  LeanBeamAction,
  LeanBeamProbeResult,
  LeanDiagnostic,
  LeanDiagnosticSeverity,
  LeanRpcGoal,
  LeanRpcHypothesis,
  LeanRpcInfoResult,
  LeanRpcMessage,
  LeanRpcWidget,
  LspPosition
} from '../src/protocol'

const SEVERITY_RANK: Record<LeanDiagnosticSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2,
  hint: 3
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in Node without DOM)
// ---------------------------------------------------------------------------

export function formatGoalSummary(info: LeanRpcInfoResult | null): string {
  if (!info) return 'No tactic goal'
  if (info.goals.length > 0) {
    return info.goals.length === 1 ? '1 goal' : `${info.goals.length} goals`
  }
  if (info.fallbackPlainGoal) {
    const count = info.fallbackPlainGoal.goals.length
    if (count > 0) {
      return count === 1 ? '1 goal' : `${count} goals`
    }
    return 'Goals accomplished'
  }
  if (info.termGoal?.trim() || info.fallbackTermGoal?.goal.trim()) {
    return 'Expected type'
  }
  if (info.connected) {
    return 'No goals'
  }
  return 'No tactic goal'
}

export function filterMessagesAtLine(
  diagnostics: readonly LeanDiagnostic[],
  rpcMessages: readonly LeanRpcMessage[],
  line: number
): LeanRpcMessage[] {
  const byKey = new Map<string, LeanRpcMessage>()
  const ordered: LeanRpcMessage[] = []

  const addMessage = (msg: LeanRpcMessage): void => {
    const trimmedKey = msg.text.trim()
    if (!trimmedKey) return
    const key = `${msg.severity}\0${trimmedKey}`
    const existing = byKey.get(key)
    if (existing) {
      if (!existing.pos && msg.pos) {
        existing.pos = { line: msg.pos.line, character: msg.pos.character }
      }
      return
    }
    const normalized: LeanRpcMessage = {
      severity: msg.severity,
      text: msg.text.trimEnd(),
      ...(msg.pos ? { pos: { line: msg.pos.line, character: msg.pos.character } } : {})
    }
    byKey.set(key, normalized)
    ordered.push(normalized)
  }

  for (const msg of rpcMessages) {
    if (msg.pos !== undefined && msg.pos.line !== line) continue
    addMessage(msg)
  }

  for (const diag of diagnostics) {
    const startLine = diag.range.start.line
    const endLine = Math.max(startLine, diag.range.end.line)
    if (line < startLine || line > endLine) continue
    addMessage({
      severity: diag.severity,
      text: diag.message,
      pos: diag.range.start
    })
  }

  return ordered.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
}

export function shouldPauseRefresh(pinned: boolean): boolean {
  return Boolean(pinned)
}

export function extractWidgetPreview(widget: LeanRpcWidget): string {
  if (widget.text && widget.text.trim()) {
    return widget.text.trim()
  }
  if (widget.html && widget.html.trim()) {
    const plain = widget.html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
    if (plain) return plain
  }
  return 'Interactive widget available'
}

export function formatCursorPosition(pos: LspPosition): string {
  return `Ln ${pos.line + 1}, Col ${pos.character + 1}`
}

// ---------------------------------------------------------------------------
// Safe DOM helpers (createElement + textContent only)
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

function renderPlainGoalCard(goalText: string): HTMLElement {
  const card = el('div', 'lean4-goal-card')
  const lines = goalText.replace(/\r\n/g, '\n').split('\n')

  for (const rawLine of lines) {
    const trimmed = rawLine.trimStart()
    if (trimmed.startsWith('case ')) {
      const caseRow = el('div', 'lean4-goal-case-row')
      caseRow.append(el('span', 'lean4-goal-case-badge', 'case'))
      caseRow.append(el('span', 'lean4-goal-case-name', trimmed.slice(5).trim()))
      card.append(caseRow)
      continue
    }
    if (trimmed.startsWith('⊢')) {
      const targetRow = el('div', 'lean4-goal-target')
      targetRow.append(el('span', 'lean4-goal-turnstile', '⊢'))
      targetRow.append(el('span', 'lean4-goal-target-type', trimmed.slice(1).trimStart()))
      card.append(targetRow)
      continue
    }
    const colonIdx = rawLine.indexOf(' : ')
    if (colonIdx > 0 && !rawLine.startsWith(' ')) {
      const hypRow = el('div', 'lean4-goal-hyp')
      hypRow.append(el('span', 'lean4-goal-hyp-name', rawLine.slice(0, colonIdx)))
      hypRow.append(el('span', 'lean4-goal-hyp-punct', ' : '))
      hypRow.append(el('span', 'lean4-goal-hyp-type', rawLine.slice(colonIdx + 3)))
      card.append(hypRow)
      continue
    }
    card.append(el('div', 'lean4-goal-hyp', rawLine))
  }

  return card
}

function renderStructuredHypothesis(hyp: LeanRpcHypothesis): HTMLElement {
  const row = el('div', 'lean4-goal-hyp')
  if (hyp.isInstance) {
    row.dataset.instance = 'true'
    row.title = 'Typeclass instance hypothesis'
  }
  if (hyp.isInaccessible) {
    row.dataset.inaccessible = 'true'
    row.title = hyp.isInstance ? 'Inaccessible instance hypothesis' : 'Inaccessible hypothesis'
  }

  const namesText = hyp.names.length > 0 ? hyp.names.join(' ') : '_'
  row.append(el('span', 'lean4-goal-hyp-name', namesText))
  row.append(el('span', 'lean4-goal-hyp-punct', ' : '))
  row.append(el('span', 'lean4-goal-hyp-type', hyp.type))

  if (hyp.value !== undefined && hyp.value !== '') {
    row.append(el('span', 'lean4-goal-hyp-punct', ' := '))
    row.append(el('span', 'lean4-goal-hyp-val', hyp.value))
  }

  return row
}

function renderStructuredGoalCard(goal: LeanRpcGoal): HTMLElement {
  const card = el('div', 'lean4-goal-card')

  if (goal.userName && goal.userName.trim()) {
    const caseRow = el('div', 'lean4-goal-case-row')
    caseRow.append(el('span', 'lean4-goal-case-badge', 'case'))
    caseRow.append(el('span', 'lean4-goal-case-name', goal.userName.trim()))
    card.append(caseRow)
  }

  if (goal.hyps.length > 0) {
    const details = el('details', 'lean4-goal-hyps')
    details.open = true
    const summary = el(
      'summary',
      'lean4-goal-hyps-summary',
      `Hypotheses (${goal.hyps.length})`
    )
    const hypList = el('div', 'lean4-goal-hyps-list')
    for (const hyp of goal.hyps) {
      hypList.append(renderStructuredHypothesis(hyp))
    }
    details.append(summary, hypList)
    card.append(details)
  }

  const targetRow = el('div', 'lean4-goal-target')
  const prefix = goal.goalPrefix?.trim() || '⊢'
  targetRow.append(el('span', 'lean4-goal-turnstile', prefix))
  targetRow.append(el('span', 'lean4-goal-target-type', goal.type))
  card.append(targetRow)

  return card
}

function renderMessageCard(
  msg: LeanRpcMessage,
  onJump: (pos: LspPosition) => void
): HTMLElement {
  const card = el('div', 'lean4-msg-card')
  card.dataset.severity = msg.severity
  if (msg.pos) {
    const targetPos = msg.pos
    card.dataset.clickable = 'true'
    card.addEventListener('click', () => onJump(targetPos))
  }

  const meta = el('div', 'lean4-msg-meta')
  meta.append(el('span', 'lean4-msg-sev', msg.severity))
  if (msg.pos) {
    meta.append(el('span', 'lean4-msg-pos', formatCursorPosition(msg.pos)))
  }
  card.append(meta)
  card.append(el('pre', 'lean4-msg-text', msg.text))
  return card
}

// ---------------------------------------------------------------------------
// Interactive RPC InfoView Component
// ---------------------------------------------------------------------------

export interface BeamProbeRequest {
  action: LeanBeamAction
  line?: number
  character?: number
  tactic?: string
  position?: 'before' | 'after'
}

export interface InfoViewOptions {
  getCursorPos: () => LspPosition
  isBound: () => boolean
  requestRpcInfo: (pos: LspPosition) => Promise<LeanRpcInfoResult | null>
  requestBeamProbe: (input: BeamProbeRequest) => Promise<LeanBeamProbeResult>
  onJump: (pos: LspPosition) => void
  onClose: () => void
  onNotify?: (message: string) => void
}

export interface InfoViewController {
  readonly element: HTMLElement
  isOpen(): boolean
  setOpen(open: boolean): void
  isPinned(): boolean
  setPinned(pinned: boolean): void
  setDiagnostics(diagnostics: readonly LeanDiagnostic[]): void
  setBeamConfig(config: { available: boolean; enabled: boolean }): void
  refresh(force?: boolean): Promise<void>
  scheduleRefresh(delayMs?: number): void
  focusBeamProbe(): void
  dispose(): void
}

export function createInfoView(options: InfoViewOptions): InfoViewController {
  // Root shell
  const aside = el('aside', 'lean4-infoview')

  // Header
  const header = el('div', 'lean4-infoview-header')
  const headerLeft = el('div', 'lean4-infoview-header-left')
  headerLeft.append(el('span', 'lean4-infoview-title', 'InfoView'))
  const posEl = el('span', 'lean4-infoview-pos', 'Ln 1, Col 1')
  const modePill = el('span', 'lean4-mode-pill', 'Plain')
  modePill.dataset.mode = 'plain'
  modePill.title = 'InfoView transport mode'
  headerLeft.append(posEl, modePill)

  const headerRight = el('div', 'lean4-infoview-header-right')
  const pinBtn = el('button', 'lean4-btn lean4-btn-ghost lean4-iv-pin-btn', 'Pin')
  pinBtn.type = 'button'
  pinBtn.setAttribute('aria-pressed', 'false')
  pinBtn.title = 'Pin InfoView to current cursor position'

  const refreshBtn = el('button', 'lean4-btn lean4-btn-ghost', 'Refresh')
  refreshBtn.type = 'button'
  refreshBtn.title = 'Refresh InfoView now'

  const closeBtn = el('button', 'lean4-btn lean4-btn-ghost', '×')
  closeBtn.type = 'button'
  closeBtn.title = 'Close InfoView'

  headerRight.append(pinBtn, refreshBtn, closeBtn)
  header.append(headerLeft, headerRight)

  // Lean-Beam Fast-Path Bar
  const beamBar = el('div', 'lean4-beam-bar')
  const beamControls = el('div', 'lean4-beam-controls')

  const beamActionsRow = el('div', 'lean4-beam-actions')
  beamActionsRow.append(el('span', 'lean4-beam-label', 'lean-beam'))
  const beamBtnGroup = el('div', 'lean4-beam-btn-group')

  const beamGoalsBtn = el('button', 'lean4-btn lean4-beam-action-btn', 'Beam Goals')
  beamGoalsBtn.type = 'button'
  beamGoalsBtn.title = 'Query goals via lean-beam'

  const beamSyncBtn = el('button', 'lean4-btn lean4-beam-action-btn', 'Beam Sync')
  beamSyncBtn.type = 'button'
  beamSyncBtn.title = 'Sync buffer via lean-beam'

  const beamSaveBtn = el('button', 'lean4-btn lean4-beam-action-btn', 'Beam Save')
  beamSaveBtn.type = 'button'
  beamSaveBtn.title = 'Check save readiness via lean-beam'

  beamBtnGroup.append(beamGoalsBtn, beamSyncBtn, beamSaveBtn)
  beamActionsRow.append(beamBtnGroup)

  const beamProbeForm = el('form', 'lean4-beam-probe-row')
  const beamInput = el('input', 'lean4-beam-input')
  beamInput.type = 'text'
  beamInput.placeholder = 'Try tactic (run-at)…'
  beamInput.autocomplete = 'off'
  beamInput.spellcheck = false

  const beamRunBtn = el('button', 'lean4-btn lean4-beam-run-btn', 'Run')
  beamRunBtn.type = 'submit'
  beamRunBtn.title = 'Run speculative tactic via lean-beam without modifying file'

  beamProbeForm.append(beamInput, beamRunBtn)

  const beamResultCard = el('div', 'lean4-beam-result')
  beamResultCard.hidden = true

  beamControls.append(beamActionsRow, beamProbeForm, beamResultCard)

  const beamUnavailableWrap = el('div', 'lean4-beam-unavailable')
  const beamUnavailableBadge = el('span', 'lean4-beam-unavailable-badge', 'lean-beam unavailable')
  beamUnavailableBadge.title = 'Install lean-beam to enable fast-path goals and speculative tactic probing'
  beamUnavailableWrap.append(beamUnavailableBadge)

  beamBar.append(beamControls, beamUnavailableWrap)

  // Scrollable body sections
  const body = el('div', 'lean4-infoview-body')

  const tacticSection = el('section', 'lean4-iv-section')
  tacticSection.dataset.section = 'tactic-state'

  const termGoalSection = el('section', 'lean4-iv-section')
  termGoalSection.dataset.section = 'expected-type'
  termGoalSection.hidden = true

  const messagesSection = el('section', 'lean4-iv-section')
  messagesSection.dataset.section = 'messages'

  const widgetsSection = el('section', 'lean4-iv-section')
  widgetsSection.dataset.section = 'widgets'
  widgetsSection.hidden = true

  body.append(tacticSection, termGoalSection, messagesSection, widgetsSection)
  aside.append(header, beamBar, body)

  // State
  let open = true
  let pinned = false
  let pinnedPos: LspPosition | null = null
  let displayedPos: LspPosition = { line: 0, character: 0 }
  let diagnostics: readonly LeanDiagnostic[] = []
  let showAllMessages = false
  let latestInfo: LeanRpcInfoResult | null = null
  let requestSeq = 0
  let beamRequestSeq = 0
  let beamAvailable = false
  let beamEnabled = true
  let beamBusy = false
  let refreshTimer: number | null = null
  let disposed = false

  function getActivePos(): LspPosition {
    if (pinned && pinnedPos) {
      return pinnedPos
    }
    return options.getCursorPos()
  }

  function updateHeaderDisplay(): void {
    const posText = formatCursorPosition(displayedPos)
    posEl.textContent = pinned ? `Pinned · ${posText}` : posText

    if (latestInfo?.connected) {
      modePill.textContent = 'RPC'
      modePill.dataset.mode = 'rpc'
      modePill.title = latestInfo.sessionId
        ? `Connected via Lean RPC (session ${latestInfo.sessionId})`
        : 'Connected via Lean RPC'
    } else {
      modePill.textContent = 'Plain'
      modePill.dataset.mode = 'plain'
      modePill.title = 'Using plain LSP goal fallback'
    }

    pinBtn.textContent = pinned ? 'Unpin' : 'Pin'
    pinBtn.setAttribute('aria-pressed', String(pinned))
    pinBtn.title = pinned
      ? 'Unpin InfoView to follow cursor movement'
      : 'Pin InfoView to inspect goals while scrolling elsewhere'
    if (pinned) {
      aside.dataset.pinned = 'true'
    } else {
      delete aside.dataset.pinned
    }
  }

  function updateBeamBarVisibility(): void {
    if (!beamEnabled) {
      beamBar.hidden = true
      return
    }
    beamBar.hidden = false
    beamControls.hidden = !beamAvailable
    beamUnavailableWrap.hidden = beamAvailable
  }

  function setBeamBusy(nextBusy: boolean): void {
    beamBusy = nextBusy
    beamGoalsBtn.disabled = nextBusy
    beamSyncBtn.disabled = nextBusy
    beamSaveBtn.disabled = nextBusy
    beamRunBtn.disabled = nextBusy
    beamRunBtn.textContent = nextBusy ? '…' : 'Run'
  }

  function renderTacticSection(loading: boolean): void {
    tacticSection.replaceChildren()

    const titleRow = el('div', 'lean4-iv-section-header')
    titleRow.append(el('span', 'lean4-iv-section-title', 'Tactic State'))
    if (options.isBound()) {
      titleRow.append(el('span', 'lean4-iv-summary', formatGoalSummary(latestInfo)))
    }
    tacticSection.append(titleRow)

    if (!options.isBound()) {
      tacticSection.append(
        el('div', 'lean4-iv-empty', 'Bind this buffer to a workspace .lean file to inspect goals.')
      )
      return
    }

    if (loading && !latestInfo) {
      tacticSection.append(el('div', 'lean4-iv-empty', 'Loading tactic state…'))
      return
    }

    if (!latestInfo) {
      tacticSection.append(el('div', 'lean4-iv-empty', 'No tactic goal at cursor.'))
      return
    }

    if (latestInfo.goals.length > 0) {
      for (const goal of latestInfo.goals) {
        tacticSection.append(renderStructuredGoalCard(goal))
      }
      return
    }

    if (latestInfo.fallbackPlainGoal && latestInfo.fallbackPlainGoal.goals.length > 0) {
      for (const plainGoal of latestInfo.fallbackPlainGoal.goals) {
        tacticSection.append(renderPlainGoalCard(plainGoal))
      }
      return
    }

    if (latestInfo.fallbackPlainGoal && latestInfo.fallbackPlainGoal.goals.length === 0) {
      const doneText = latestInfo.fallbackPlainGoal.rendered.trim() || 'Goals accomplished'
      tacticSection.append(el('div', 'lean4-iv-accomplished', doneText))
      return
    }

    if (latestInfo.connected && !latestInfo.termGoal?.trim() && !latestInfo.fallbackTermGoal?.goal.trim()) {
      tacticSection.append(el('div', 'lean4-iv-accomplished', 'No goals'))
      return
    }

    tacticSection.append(el('div', 'lean4-iv-empty', 'No tactic goal at cursor.'))
  }

  function renderExpectedType(): void {
    termGoalSection.replaceChildren()
    const termText = latestInfo?.termGoal?.trim() || latestInfo?.fallbackTermGoal?.goal.trim() || ''
    if (!termText) {
      termGoalSection.hidden = true
      return
    }
    termGoalSection.hidden = false
    termGoalSection.append(el('div', 'lean4-iv-section-title', 'Expected Type'))
    termGoalSection.append(renderPlainGoalCard(termText))
  }

  function renderMessages(): void {
    messagesSection.replaceChildren()
    const cursorMessages = filterMessagesAtLine(
      diagnostics,
      latestInfo?.messages ?? [],
      displayedPos.line
    )

    const titleRow = el('div', 'lean4-iv-section-header')
    const titleText =
      cursorMessages.length > 0
        ? `Messages at Cursor (${cursorMessages.length})`
        : 'Messages at Cursor'
    titleRow.append(el('span', 'lean4-iv-section-title', titleText))
    messagesSection.append(titleRow)

    if (cursorMessages.length === 0) {
      messagesSection.append(el('div', 'lean4-iv-empty', 'No messages at cursor.'))
    } else {
      for (const msg of cursorMessages) {
        messagesSection.append(renderMessageCard(msg, options.onJump))
      }
    }

    if (diagnostics.length > 0) {
      const allWrap = el('div', 'lean4-all-msgs-wrap')
      const toggleBtn = el(
        'button',
        'lean4-all-msgs-toggle',
        `${showAllMessages ? '▾' : '▸'} All File Messages (${diagnostics.length})`
      )
      toggleBtn.type = 'button'
      toggleBtn.setAttribute('aria-expanded', String(showAllMessages))
      toggleBtn.addEventListener('click', () => {
        showAllMessages = !showAllMessages
        renderMessages()
      })
      allWrap.append(toggleBtn)

      if (showAllMessages) {
        const list = el('div', 'lean4-all-msgs-list')
        for (const diag of diagnostics) {
          list.append(
            renderMessageCard(
              {
                severity: diag.severity,
                text: diag.message,
                pos: diag.range.start
              },
              options.onJump
            )
          )
        }
        allWrap.append(list)
      }

      messagesSection.append(allWrap)
    }
  }

  function renderWidgets(): void {
    widgetsSection.replaceChildren()
    const widgets = latestInfo?.widgets ?? []
    if (widgets.length === 0) {
      widgetsSection.hidden = true
      return
    }

    widgetsSection.hidden = false
    widgetsSection.append(el('div', 'lean4-iv-section-title', `Widgets (${widgets.length})`))

    for (const widget of widgets) {
      const card = el('div', 'lean4-widget-card')
      const cardHeader = el('div', 'lean4-widget-header')
      cardHeader.append(el('span', 'lean4-widget-name', widget.name || widget.id))
      if (widget.id && widget.id !== widget.name) {
        cardHeader.append(el('span', 'lean4-widget-id', widget.id))
      }
      card.append(cardHeader)
      card.append(el('pre', 'lean4-widget-preview', extractWidgetPreview(widget)))
      widgetsSection.append(card)
    }
  }

  function renderAll(loading = false): void {
    updateHeaderDisplay()
    renderTacticSection(loading)
    renderExpectedType()
    renderMessages()
    renderWidgets()
  }

  function renderBeamResult(
    result: LeanBeamProbeResult,
    metaLabel: string
  ): void {
    beamResultCard.replaceChildren()
    beamResultCard.hidden = false
    beamResultCard.dataset.ok = String(result.ok)

    const resultHeader = el('div', 'lean4-beam-result-header')
    const headerMeta = el('div', 'lean4-beam-result-meta')

    const statusBadge = el('span', 'lean4-beam-badge', result.ok ? 'Pass' : 'Fail')
    statusBadge.dataset.ok = String(result.ok)
    headerMeta.append(statusBadge)
    headerMeta.append(el('span', 'lean4-beam-result-action', metaLabel))

    if (typeof result.saveReady === 'boolean') {
      const savePill = el(
        'span',
        'lean4-beam-save-pill',
        result.saveReady ? 'Save ready' : 'Not save-ready'
      )
      savePill.dataset.ready = String(result.saveReady)
      headerMeta.append(savePill)
    }

    const dismissBtn = el('button', 'lean4-btn lean4-btn-ghost lean4-beam-dismiss', 'Dismiss')
    dismissBtn.type = 'button'
    dismissBtn.addEventListener('click', () => {
      beamResultCard.hidden = true
      beamResultCard.replaceChildren()
    })

    resultHeader.append(headerMeta, dismissBtn)
    beamResultCard.append(resultHeader)

    if (result.summary && result.summary.trim()) {
      beamResultCard.append(el('div', 'lean4-beam-result-summary', result.summary.trim()))
    }

    const resultBody = el('div', 'lean4-beam-result-body')

    if (result.error && result.error.trim()) {
      resultBody.append(el('pre', 'lean4-beam-error', result.error.trim()))
    }

    if (result.goals && result.goals.length > 0) {
      for (const goal of result.goals) {
        resultBody.append(renderPlainGoalCard(goal))
      }
    } else if (result.ok && (result.action === 'run-at' || result.action === 'goals') && result.goals) {
      resultBody.append(el('div', 'lean4-iv-accomplished', 'No goals remaining'))
    }

    if (result.diagnostics && result.diagnostics.length > 0) {
      for (const diag of result.diagnostics) {
        resultBody.append(
          renderMessageCard(
            {
              severity: diag.severity,
              text: diag.message,
              pos: diag.range.start
            },
            options.onJump
          )
        )
      }
    }

    if (
      resultBody.childElementCount === 0 &&
      result.raw &&
      result.raw.trim()
    ) {
      resultBody.append(el('pre', 'lean4-beam-raw', result.raw.trim()))
    }

    if (resultBody.childElementCount > 0) {
      beamResultCard.append(resultBody)
    }
  }

  async function runBeamProbe(
    action: LeanBeamAction,
    tactic?: string
  ): Promise<void> {
    if (disposed || beamBusy) return
    if (!options.isBound()) {
      options.onNotify?.('Bind this file to a workspace .lean file before probing with lean-beam')
      return
    }

    const pos = getActivePos()
    const seq = ++beamRequestSeq
    setBeamBusy(true)

    const payload: BeamProbeRequest = { action }
    if (action === 'goals' || action === 'hover' || action === 'run-at') {
      payload.line = pos.line
      payload.character = pos.character
    }
    if (action === 'run-at' && tactic !== undefined) {
      payload.tactic = tactic
    }

    const label =
      action === 'run-at' && tactic
        ? `run-at (${tactic}) · ${formatCursorPosition(pos)}`
        : action === 'goals'
          ? `goals · ${formatCursorPosition(pos)}`
          : action

    try {
      const result = await options.requestBeamProbe(payload)
      if (disposed || seq !== beamRequestSeq) return
      renderBeamResult(result, label)
    } catch (err) {
      if (disposed || seq !== beamRequestSeq) return
      renderBeamResult(
        {
          ok: false,
          available: beamAvailable,
          action,
          summary: 'lean-beam probe failed',
          error: err instanceof Error ? err.message : String(err)
        },
        label
      )
    } finally {
      if (!disposed && seq === beamRequestSeq) {
        setBeamBusy(false)
      }
    }
  }

  async function refresh(force = false): Promise<void> {
    if (disposed || !open) return
    if (!force && shouldPauseRefresh(pinned)) {
      return
    }

    const targetPos = getActivePos()
    displayedPos = { line: targetPos.line, character: targetPos.character }
    updateHeaderDisplay()
    renderMessages()

    if (!options.isBound()) {
      latestInfo = null
      renderAll(false)
      return
    }

    const seq = ++requestSeq
    renderTacticSection(true)

    let result: LeanRpcInfoResult | null = null
    try {
      result = await options.requestRpcInfo(targetPos)
    } catch {
      result = null
    }

    if (disposed || seq !== requestSeq) return

    latestInfo = result
    renderAll(false)
  }

  function scheduleRefresh(delayMs = 120): void {
    if (disposed || !open) return
    if (shouldPauseRefresh(pinned)) return
    if (refreshTimer !== null) {
      window.clearTimeout(refreshTimer)
    }
    refreshTimer = window.setTimeout(() => {
      refreshTimer = null
      void refresh(false)
    }, delayMs)
  }

  function setOpen(next: boolean): void {
    open = next
    aside.hidden = !next
    if (next) {
      if (pinned) {
        renderAll(false)
      } else {
        scheduleRefresh(0)
      }
    }
  }

  function setPinned(next: boolean): void {
    if (pinned === next) return
    pinned = next
    if (next) {
      pinnedPos = { line: displayedPos.line, character: displayedPos.character }
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer)
        refreshTimer = null
      }
      updateHeaderDisplay()
    } else {
      pinnedPos = null
      updateHeaderDisplay()
      void refresh(true)
    }
  }

  function setDiagnostics(nextDiagnostics: readonly LeanDiagnostic[]): void {
    diagnostics = nextDiagnostics
    if (open) {
      renderMessages()
    }
  }

  function setBeamConfig(config: { available: boolean; enabled: boolean }): void {
    beamAvailable = config.available
    beamEnabled = config.enabled
    updateBeamBarVisibility()
  }

  function focusBeamProbe(): void {
    if (!open) {
      setOpen(true)
    }
    if (!beamEnabled) {
      options.onNotify?.('lean-beam is disabled in settings')
      return
    }
    if (!beamAvailable) {
      options.onNotify?.('lean-beam is not available in this workspace')
      return
    }
    beamInput.focus()
    beamInput.select()
  }

  // Event listeners
  pinBtn.addEventListener('click', () => {
    setPinned(!pinned)
  })

  refreshBtn.addEventListener('click', () => {
    void refresh(true)
  })

  closeBtn.addEventListener('click', () => {
    options.onClose()
  })

  beamGoalsBtn.addEventListener('click', () => {
    void runBeamProbe('goals')
  })

  beamSyncBtn.addEventListener('click', () => {
    void runBeamProbe('sync')
  })

  beamSaveBtn.addEventListener('click', () => {
    void runBeamProbe('save')
  })

  beamProbeForm.addEventListener('submit', (event) => {
    event.preventDefault()
    const tactic = beamInput.value.trim()
    if (!tactic) {
      options.onNotify?.('Enter a tactic to probe (e.g. simp, omega, rfl)')
      beamInput.focus()
      return
    }
    void runBeamProbe('run-at', tactic)
  })

  // Initialize visibility & initial empty state
  updateBeamBarVisibility()
  renderAll(false)

  return {
    element: aside,
    isOpen: () => open,
    setOpen,
    isPinned: () => pinned,
    setPinned,
    setDiagnostics,
    setBeamConfig,
    refresh,
    scheduleRefresh,
    focusBeamProbe,
    dispose() {
      disposed = true
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer)
        refreshTimer = null
      }
    }
  }
}
