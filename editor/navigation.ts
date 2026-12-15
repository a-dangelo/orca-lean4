import { findClusterBreak, StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, type DecorationSet } from '@codemirror/view'

type Span = { from: number; to: number }
type Point = { x: number; y: number }

export function findLeanTokenRangeAt(lineText: string, offsetInLine: number): Span | null {
  // Match Lean identifiers (including guillemet-quoted names) and symbolic operators (`+`, `∧`, `=`, `⟶`, etc.),
  // splitting operator spans at comment delimiters (`--`, `/-`, `-/`) and skipping plain grouping delimiters.
  const tokenPattern = /«[^»]*»|[\p{L}_][\p{L}\p{M}\p{N}_'′!?]*|--|\/-|-\/|(?:(?!--|\/-|-\/)[^\s\p{L}\p{N}_()[\]{},;."'`«»])+/gu
  for (const match of lineText.matchAll(tokenPattern)) {
    const from = match.index
    if (offsetInLine < from) break
    const text = match[0]
    const to = from + text.length
    if (offsetInLine < to) {
      if (text === '--' || text === '/-' || text === '-/') return null
      return { from, to }
    }
  }
  return null
}

const setLink = StateEffect.define<Span | null>()
const linkMark = Decoration.mark({ class: 'cm-lean4-mod-link' })
const link = StateField.define<Span | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setLink)) return effect.value
    return tr.docChanged ? null : value
  },
  provide: field => [
    EditorView.decorations.from(field, span =>
      span ? Decoration.set([linkMark.range(span.from, span.to)]) : Decoration.none),
    EditorView.editorAttributes.from(field, span => ({ class: span ? 'lean4-mod-link-active' : '' }))
  ]
})

// posAtCoords snaps even blank space beyond a line to the nearest caret.
// Check the glyphs on both sides so dots and trailing letters have distinct hits.
export function glyphAtCoords(view: EditorView, point: Point, caret = view.posAtCoords(point)): number | null {
  if (caret === null) return null
  const line = view.state.doc.lineAt(caret)
  const previous = line.from + findClusterBreak(line.text, caret - line.from, false)
  for (const pos of [caret, previous]) {
    const rect = pos < line.to ? view.coordsForChar(pos) : null
    if (rect && point.x >= rect.left && point.x < rect.right &&
        point.y >= rect.top && point.y < rect.bottom) return pos
  }
  return null
}

export function createModClickNavigationExtension(options: {
  onNavigate: (pos: number) => void
  isMac?: boolean
}) {
  const isMac = options.isMac ?? /Mac/i.test(navigator.platform)
  const onlyModifier = (event: MouseEvent | KeyboardEvent) =>
    !event.altKey && !event.shiftKey && (isMac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey)

  return [link, ViewPlugin.define(view => {
    const win = view.dom.ownerDocument.defaultView!
    const listeners = new win.AbortController()
    const { signal } = listeners
    let pointer: Point | null = null
    let press: (Point & { pos: number }) | null = null
    let dragging = false

    function underline(span: Span | null) {
      const current = view.state.field(link)
      if (current?.from !== span?.from || current?.to !== span?.to) {
        view.dispatch({ effects: setLink.of(span) })
      }
    }

    function tokenAt(point: Point): { pos: number; span: Span } | null {
      const pos = glyphAtCoords(view, point)
      if (pos === null) return null
      const line = view.state.doc.lineAt(pos)
      const token = findLeanTokenRangeAt(line.text, pos - line.from)
      return token ? { pos, span: { from: line.from + token.from, to: line.from + token.to } } : null
    }

    function hover(active: boolean) {
      const hit = active && pointer && !dragging ? tokenAt(pointer) : null
      underline(hit ? hit.span : null)
    }

    function reset() {
      pointer = press = null
      dragging = false
      underline(null)
    }

    function moved(event: MouseEvent, start: Point) {
      return Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4
    }

    view.contentDOM.addEventListener('mousemove', event => {
      pointer = { x: event.clientX, y: event.clientY }
      if (press && moved(event, press)) {
        press = null
        dragging = true
      }
      hover(onlyModifier(event) && (!event.buttons || press !== null))
    }, { signal })
    view.contentDOM.addEventListener('mouseleave', reset, { signal })
    view.dom.addEventListener('mouseleave', reset, { signal })
    view.dom.addEventListener('dragstart', reset, { signal })
    win.addEventListener('blur', reset, { signal })
    function onKey(event: KeyboardEvent) {
      const released = event.type === 'keyup' && event.key === (isMac ? 'Meta' : 'Control')
      const active = !released && onlyModifier(event)
      if (!active) press = null
      hover(active)
    }
    win.addEventListener('keydown', onKey, { signal })
    win.addEventListener('keyup', onKey, { signal })
    // Capture before CodeMirror's mouse selection handler sees this press.
    view.contentDOM.addEventListener('mousedown', event => {
      press = null
      dragging = false
      if (event.button !== 0 || !onlyModifier(event)) return
      event.preventDefault()
      pointer = { x: event.clientX, y: event.clientY }
      const hit = tokenAt(pointer)
      if (hit) {
        underline(hit.span)
        press = { ...pointer, pos: hit.pos }
      }
    }, { capture: true, signal })
    win.addEventListener('mouseup', event => {
      if (event.button !== 0) return
      const start = press
      press = null
      dragging = false
      if (start) {
        if (moved(event, start)) reset()
        else options.onNavigate(start.pos)
      }
    }, { signal })

    return {
      update(update) {
        if (update.docChanged) press = null
      },
      destroy() { listeners.abort() }
    }
  })]
}

const setFlash = StateEffect.define<DecorationSet>()
const flash = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setFlash)) return effect.value
    return value.map(tr.changes)
  },
  provide: field => EditorView.decorations.from(field)
})

const lineFlash = Decoration.line({ attributes: { class: 'cm-lean4-jump-flash-line' } })
const rangeFlash = Decoration.mark({ class: 'cm-lean4-jump-flash' })
const flashTimer = ViewPlugin.define(view => {
  const win = view.dom.ownerDocument.defaultView!
  let timer: number | undefined
  return {
    show(from: number, to: number, durationMs: number) {
      win.clearTimeout(timer)
      const ranges = [lineFlash.range(view.state.doc.lineAt(from).from)]
      if (to > from) ranges.push(rangeFlash.range(from, to))
      view.dispatch({ effects: setFlash.of(Decoration.set(ranges, true)) })
      timer = win.setTimeout(() => view.dispatch({ effects: setFlash.of(Decoration.none) }), durationMs)
    },
    destroy() { win.clearTimeout(timer) }
  }
})

export function createJumpFlashExtension() {
  return [flash, flashTimer]
}

export function flashJumpRange(view: EditorView, from: number, to: number, durationMs = 900) {
  view.plugin(flashTimer)?.show(from, to, durationMs)
}
