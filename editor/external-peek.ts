import type { LeanExternalPeekResult } from '../src/protocol'

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function computeNextContextLines(currentContextLines: number): number {
  if (currentContextLines < 80) return 80
  if (currentContextLines < 160) return 160
  return Math.min(640, currentContextLines * 2)
}

export function formatExternalLocation(line: number, character: number): string {
  return `Ln ${line + 1}:Col ${character + 1}`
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

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to offscreen textarea fallback
    }
  }

  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.readOnly = true
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    textarea.style.pointerEvents = 'none'
    document.body.append(textarea)
    textarea.focus()
    textarea.select()
    const copied = document.execCommand('copy')
    textarea.remove()
    return copied
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Read-Only External Peek Drawer
// ---------------------------------------------------------------------------

export interface ExternalPeekOptions {
  onOpenFile?: (peek: LeanExternalPeekResult) => void | Promise<void>
  readExternalFile: (input: {
    uri: string
    line?: number
    contextLines?: number
  }) => Promise<LeanExternalPeekResult | null>
  onNotify?: (message: string) => void
  onClose?: () => void
}

export interface ExternalPeekController {
  readonly element: HTMLElement
  isOpen(): boolean
  open(peek: LeanExternalPeekResult): void
  close(): void
  dispose(): void
}

export function createExternalPeekDrawer(
  options: ExternalPeekOptions
): ExternalPeekController {
  const drawer = el('section', 'lean4-peek-drawer')
  drawer.hidden = true
  drawer.tabIndex = -1
  drawer.setAttribute('aria-label', 'Definition preview')

  // Header
  const header = el('div', 'lean4-peek-header')

  const headerLeft = el('div', 'lean4-peek-title-group')
  const badge = el('span', 'lean4-peek-badge')
  const displayNameEl = el('span', 'lean4-peek-filename')
  const locEl = el('span', 'lean4-peek-loc')
  const pathEl = el('span', 'lean4-peek-path')
  headerLeft.append(badge, displayNameEl, locEl, pathEl)

  const headerActions = el('div', 'lean4-peek-actions')
  const openBtn = el('button', 'lean4-btn', 'Open File')
  openBtn.type = 'button'
  const copyBtn = el('button', 'lean4-btn lean4-btn-ghost', 'Copy Path')
  copyBtn.type = 'button'
  copyBtn.title = 'Copy external file path to clipboard'

  const expandBtn = el('button', 'lean4-btn lean4-btn-ghost', 'Expand Context')
  expandBtn.type = 'button'
  expandBtn.title = 'Load more surrounding lines from this external file'

  const sizeBtn = el('button', 'lean4-btn lean4-btn-ghost', 'Taller')
  sizeBtn.type = 'button'
  sizeBtn.title = 'Toggle taller definition preview'

  const closeBtn = el('button', 'lean4-btn lean4-btn-ghost', 'Close (Esc)')
  closeBtn.type = 'button'
  closeBtn.title = 'Close external peek (Esc)'

  headerActions.append(openBtn, copyBtn, expandBtn, sizeBtn, closeBtn)
  header.append(headerLeft, headerActions)

  // Body + Footer
  const body = el('div', 'lean4-peek-body')
  const footerNote = el('div', 'lean4-peek-note')
  footerNote.hidden = true

  drawer.append(header, body, footerNote)

  // State
  let currentPeek: LeanExternalPeekResult | null = null
  let requestedContextLines = 0
  let maxContextReached = false
  let expandSeq = 0
  let expanding = false
  let copyResetTimer: number | null = null
  let disposed = false

  function updateExpandButton(): void {
    if (!currentPeek || !currentPeek.truncated) {
      expandBtn.hidden = true
      expandBtn.disabled = true
      return
    }
    expandBtn.hidden = false
    if (expanding) {
      expandBtn.disabled = true
      expandBtn.textContent = 'Expanding…'
      return
    }
    if (maxContextReached) {
      expandBtn.disabled = true
      expandBtn.textContent = 'Max Context'
      expandBtn.title = 'Maximum available context loaded'
      return
    }
    const nextCtx = computeNextContextLines(requestedContextLines)
    expandBtn.disabled = false
    expandBtn.textContent = 'Expand Context'
    expandBtn.title = `Expand context window to ±${nextCtx} lines`
  }

  function renderPeek(peek: LeanExternalPeekResult): void {
    const kind = peek.targetKind ?? 'external'
    badge.textContent = {
      dependency: 'Dependency (read-only)',
      external: 'Lean Core (read-only)',
      workspace: 'Workspace Peek'
    }[kind]
    openBtn.hidden =
      !options.onOpenFile ||
      kind === 'external' ||
      peek.canOpenInEditor === false ||
      Boolean(peek.workspaceId?.startsWith('sbx:'))
    openBtn.title =
      kind === 'dependency'
        ? 'Open dependency file in an editor tab'
        : 'Open file in an editor tab'
    displayNameEl.textContent = peek.displayName
    displayNameEl.title = peek.filePath
    locEl.textContent = formatExternalLocation(peek.line, peek.character)
    pathEl.textContent = peek.relativePath || peek.filePath
    pathEl.title = peek.filePath

    body.replaceChildren()
    const list = el('div', 'lean4-peek-lines')
    let targetRow: HTMLElement | null = null

    for (let idx = 0; idx < peek.lines.length; idx++) {
      const zeroBasedLine = peek.startLine + idx
      const row = el('div', 'lean4-peek-line')
      if (zeroBasedLine === peek.line) {
        row.dataset.target = 'true'
        targetRow = row
      }
      row.append(el('span', 'lean4-peek-lineno', String(zeroBasedLine + 1)))
      row.append(el('span', 'lean4-peek-code', peek.lines[idx]))
      list.append(row)
    }

    body.append(list)

    if (peek.truncated) {
      footerNote.hidden = false
      footerNote.textContent = `Showing lines ${peek.startLine + 1}–${peek.endLine + 1} (truncated window)`
    } else {
      footerNote.hidden = true
      footerNote.textContent = ''
    }

    updateExpandButton()

    if (targetRow) {
      const rowToFocus = targetRow
      window.requestAnimationFrame(() => {
        if (!disposed && !drawer.hidden) {
          rowToFocus.scrollIntoView({ block: 'center' })
        }
      })
    }
  }

  function open(peek: LeanExternalPeekResult): void {
    if (disposed) return
    expandSeq++
    expanding = false
    currentPeek = peek
    const observedHalfWindow = Math.max(
      peek.line - peek.startLine,
      peek.endLine - peek.line,
      0
    )
    requestedContextLines = observedHalfWindow
    maxContextReached = !peek.truncated
    copyBtn.textContent = 'Copy Path'
    drawer.hidden = false
    renderPeek(peek)
    drawer.focus({ preventScroll: true })
  }

  function close(): void {
    if (drawer.hidden) return
    expandSeq++
    expanding = false
    drawer.hidden = true
    body.replaceChildren()
    footerNote.hidden = true
    currentPeek = null
    options.onClose?.()
  }

  openBtn.addEventListener('click', () => {
    if (!currentPeek || openBtn.hidden || openBtn.disabled) return
    const snapshot = currentPeek
    openBtn.disabled = true
    openBtn.textContent = 'Opening…'
    void Promise.resolve(options.onOpenFile?.(snapshot)).finally(() => {
      if (disposed) return
      openBtn.disabled = false
      openBtn.textContent = 'Open File'
    })
  })

  copyBtn.addEventListener('click', () => {
    if (!currentPeek) return
    const targetPath = currentPeek.filePath
    void (async () => {
      const ok = await copyTextWithFallback(targetPath)
      if (disposed) return
      if (ok) {
        copyBtn.textContent = 'Copied'
        if (copyResetTimer !== null) window.clearTimeout(copyResetTimer)
        copyResetTimer = window.setTimeout(() => {
          copyBtn.textContent = 'Copy Path'
          copyResetTimer = null
        }, 1500)
        options.onNotify?.('Copied external file path')
      } else {
        options.onNotify?.('Could not copy path automatically')
      }
    })()
  })

  expandBtn.addEventListener('click', () => {
    if (!currentPeek || expanding || maxContextReached) return
    const snapshot = currentPeek
    const nextCtx = computeNextContextLines(requestedContextLines)
    const seq = ++expandSeq
    expanding = true
    updateExpandButton()

    void (async () => {
      try {
        const expanded = await options.readExternalFile({
          uri: snapshot.uri,
          line: snapshot.line,
          contextLines: nextCtx
        })
        if (disposed || seq !== expandSeq) return
        expanding = false
        if (!expanded) {
          options.onNotify?.('Could not load additional context')
          updateExpandButton()
          return
        }

        const merged: LeanExternalPeekResult = {
          ...expanded,
          targetKind: snapshot.targetKind ?? expanded.targetKind,
          ...(snapshot.canOpenInEditor !== undefined && { canOpenInEditor: snapshot.canOpenInEditor }),
          character:
            expanded.uri === snapshot.uri && expanded.line === snapshot.line
              ? snapshot.character
              : expanded.character
        }

        const grew =
          merged.startLine < snapshot.startLine || merged.endLine > snapshot.endLine
        requestedContextLines = nextCtx
        if (!merged.truncated || !grew) {
          maxContextReached = true
          if (!grew && merged.truncated) {
            options.onNotify?.('Loaded maximum available external context')
          }
        }
        currentPeek = merged
        renderPeek(merged)
      } catch (err) {
        if (disposed || seq !== expandSeq) return
        expanding = false
        updateExpandButton()
        options.onNotify?.(
          `Expand context failed: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    })()
  })

  sizeBtn.addEventListener('click', () => {
    const expanded = drawer.dataset.expanded === 'true'
    drawer.dataset.expanded = expanded ? 'false' : 'true'
    sizeBtn.textContent = expanded ? 'Taller' : 'Compact'
  })

  closeBtn.addEventListener('click', () => {
    close()
  })

  drawer.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  })

  return {
    element: drawer,
    isOpen: () => !drawer.hidden,
    open,
    close,
    dispose() {
      disposed = true
      if (copyResetTimer !== null) {
        window.clearTimeout(copyResetTimer)
        copyResetTimer = null
      }
    }
  }
}
