import { readFileSync } from 'node:fs'
import { mock } from 'node:test'
import { undo } from '@codemirror/commands'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView, runScopeHandlers } from '@codemirror/view'
import { Window } from 'happy-dom'
import { afterEach, assert, mockEditorHost, test } from 'orca/testing'
import type { LeanDefinitionResult, LeanLocation } from '../src/protocol'
import { createEditorContextMenu, type ContextMenuActionId } from './context-menu'
import { createExternalPeekDrawer } from './external-peek'
import { createJumpFlashExtension, createModClickNavigationExtension, findLeanTokenRangeAt, flashJumpRange } from './navigation'

const frame = new Window()
Object.assign(globalThis, { window: frame, Window, document: frame.document, MutationObserver: frame.MutationObserver })
let view: EditorView | undefined
let menu: ReturnType<typeof createEditorContextMenu> | undefined
afterEach(() => {
  menu?.dispose()
  view?.destroy()
  menu = view = undefined
})

const line = "α qPullback.swap β₁ foo'"

function editor(extensions: Extension = []) {
  const v = new EditorView({
    state: EditorState.create({
      doc: line + '\ndef helper := 0',
      selection: { anchor: 2, head: 8 },
      extensions: [EditorState.allowMultipleSelections.of(true), extensions]
    }),
    parent: document.body
  })
  view = v
  // happy-dom has no layout. Give the first line 10px glyphs, retaining
  // CodeMirror's distinction between the two sides of a caret boundary.
  v.posAtCoords = ({ x }) => Math.min(v.state.doc.length, Math.max(0, Math.round(x / 10)))
  v.coordsForChar = pos => ({ left: pos * 10, right: pos * 10 + 10, top: 0, bottom: 20 })
  return v
}

function mouse(target: EventTarget, type: string, clientX: number, init: MouseEventInit = {}) {
  const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 10, ...init })
  target.dispatchEvent(event)
  return event
}

function key(target: EventTarget, type: string, name: string, init: KeyboardEventInit = {}) {
  const event = new window.KeyboardEvent(type, { key: name, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

function assertLink(v: EditorView, token: string | null) {
  assert.equal(v.dom.querySelector('.cm-lean4-mod-link')?.textContent ?? null, token)
  assert.equal(v.dom.classList.contains('lean4-mod-link-active'), token !== null)
}

test('Lean tokens use UTF-16 offsets, preserve primes and subscripts, and stop at dots', () => {
  const text = line + " 𝔸́ «a.b»"
  for (const token of ['α', 'qPullback', 'swap', 'β₁', "foo'", '𝔸́', '«a.b»']) {
    const from = text.indexOf(token)
    for (let i = from; i < from + token.length; i++) {
      assert.deepEqual(findLeanTokenRangeAt(text, i), { from, to: from + token.length })
    }
  }
  for (const offset of [-1, text.indexOf(' '), text.indexOf('.'), text.length]) {
    assert.equal(findLeanTokenRangeAt(text, offset), null)
  }
})

for (const isMac of [true, false]) {
  const modifier = isMac ? 'Meta' : 'Control'
  const held = isMac ? { metaKey: true } : { ctrlKey: true }
  test(modifier + ' hover follows individual tokens and clears on release, leave, blur and drag', () => {
    const v = editor(createModClickNavigationExtension({ isMac, onNavigate() {} }))
    const x = line.indexOf('swap') * 10
    mouse(v.contentDOM, 'mousemove', x)
    assertLink(v, null)
    key(window, 'keydown', modifier, held)
    assertLink(v, 'swap')
    key(window, 'keyup', modifier)
    assertLink(v, null)
    mouse(v.contentDOM, 'mousemove', x - 12, held)
    assertLink(v, 'qPullback')
    mouse(v.contentDOM, 'mousemove', x - 1, held)
    assertLink(v, null)
    mouse(v.contentDOM, 'mousemove', x + 1, held)
    assertLink(v, 'swap')
    v.contentDOM.dispatchEvent(new window.MouseEvent('mouseleave'))
    assertLink(v, null)
    mouse(v.contentDOM, 'mousemove', x, held)
    window.dispatchEvent(new window.Event('blur'))
    assertLink(v, null)
    key(window, 'keydown', modifier, held)
    assertLink(v, null)
    mouse(v.contentDOM, 'mousemove', x, held)
    v.contentDOM.dispatchEvent(new window.Event('dragstart', { bubbles: true }))
    assertLink(v, null)
    for (const init of [{ shiftKey: true, ...held }, { altKey: true, ...held },
      { metaKey: true, ctrlKey: true }, isMac ? { ctrlKey: true } : { metaKey: true }]) {
      mouse(v.contentDOM, 'mousemove', x, init)
      assertLink(v, null)
    }
  })
}

test('a modifier click consumes mousedown, preserves selection and navigates once on mouseup', () => {
  const calls: number[] = []
  const v = editor(createModClickNavigationExtension({ isMac: true, onNavigate: pos => calls.push(pos) }))
  const selection = v.state.selection
  const down = mouse(v.contentDOM, 'mousedown', 121, { metaKey: true })
  assert.equal(down.defaultPrevented, true)
  assert.equal(v.state.selection, selection)
  assert.deepEqual(calls, [])
  mouse(v.contentDOM, 'mouseup', 125, { metaKey: true })
  mouse(v.contentDOM, 'mouseup', 125, { metaKey: true })
  assert.deepEqual(calls, [12])
  assert.equal(v.state.selection, selection)
  assert.equal(v.state.selection.ranges.length, 1)
})

test('dragging more than four pixels cancels even if the pointer returns to its starting point', () => {
  const calls: number[] = []
  const v = editor(createModClickNavigationExtension({ isMac: true, onNavigate: pos => calls.push(pos) }))
  const held = { metaKey: true, buttons: 1 }
  mouse(v.contentDOM, 'mousedown', 121, held)
  mouse(v.contentDOM, 'mousemove', 150, held)
  assertLink(v, null)
  mouse(v.contentDOM, 'mousemove', 121, held)
  mouse(v.contentDOM, 'mouseup', 121, held)
  mouse(v.contentDOM, 'mousedown', 121, held)
  mouse(v.contentDOM, 'mouseup', 124, { ...held, clientY: 13 })
  assert.deepEqual(calls, [])
})

test('a one-line jump flashes its line and token until the current flash expires', async () => {
  const v = editor(createJumpFlashExtension())
  const from = v.state.doc.line(2).from + 4
  flashJumpRange(v, 0, 0, 0)
  assert.equal(v.dom.querySelectorAll('.cm-lean4-jump-flash').length, 0)
  assert.equal(v.dom.querySelector('.cm-lean4-jump-flash-line')?.textContent, line)
  flashJumpRange(v, from, from + 6, 70)
  const lit = () => v.dom.querySelector('.cm-lean4-jump-flash-line')
  assert.equal(lit()?.textContent, 'def helper := 0')
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(lit()?.querySelector('.cm-lean4-jump-flash')?.textContent, 'helper')
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(lit(), null)
  assert.equal(v.dom.querySelector('.cm-lean4-jump-flash'), null)
})

test('destroying a view cancels both a pending modifier press and its flash timeout', async () => {
  const calls: number[] = []
  const v = editor([
    createModClickNavigationExtension({ isMac: false, onNavigate: pos => calls.push(pos) }),
    createJumpFlashExtension()
  ])
  mouse(v.contentDOM, 'mousedown', 121, { ctrlKey: true })
  flashJumpRange(v, 0, 1, 0)
  v.destroy()
  view = undefined
  const dispatch = mock.method(v, 'dispatch')
  mouse(window, 'mouseup', 121, { ctrlKey: true })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.deepEqual(calls, [])
  assert.equal(dispatch.mock.callCount(), 0)
})

function editorMenu(isMac = false, extensions: Extension = []) {
  const v = editor(extensions)
  const actions: [ContextMenuActionId, number][] = []
  const m = createEditorContextMenu({ view: v, isMac, onAction: (id, pos) => actions.push([id, pos]) })
  menu = m
  const open = (x = 40, init?: MouseEventInit) => mouse(v.contentDOM, 'contextmenu', x, { button: 2, ...init })
  const popup = () => document.querySelector<HTMLElement>('[role=menu]')!
  return { v, m, open, popup, actions }
}

for (const isMac of [true, false]) {
  test('context menu lists eight ordered actions, a divider and platform shortcuts on ' + (isMac ? 'Mac' : 'PC'), () => {
    const { m, open, popup } = editorMenu(isMac)
    assert.equal(open().defaultPrevented, true)
    assert.equal(m.isOpen(), true)
    const buttons = Array.from(popup().querySelectorAll('button[role=menuitem]'))
    assert.deepEqual(buttons.map(b => b.firstChild?.textContent), [
      'Go to Definition', 'Go to Type Definition', 'Go to Declaration', 'Peek Definition',
      'Find All References', 'Toggle InfoView', 'Go to Symbol in File', 'Restart File'
    ])
    assert.deepEqual(buttons.map(b => b.querySelector('kbd')?.textContent ?? ''), isMac
      ? ['F12', '', '', '⌥F12', '⇧F12', '⌘⇧I', '⌘⇧O', '⌘⇧R']
      : ['F12', '', '', 'Alt+F12', 'Shift+F12', 'Ctrl+Shift+I', 'Ctrl+Shift+O', 'Ctrl+Shift+R'])
    assert.equal(popup().children[5], popup().querySelector('.lean4-context-divider[role=separator]'))
    popup().getBoundingClientRect = () => new window.DOMRect(0, 0, 200, 240)
    open(window.innerWidth, { clientY: window.innerHeight })
    assert.equal(popup().style.left, window.innerWidth - 208 + 'px')
    assert.equal(popup().style.top, window.innerHeight - 248 + 'px')
    open(0, { clientY: 0 })
    assert.equal(popup().style.left, '8px')
    assert.equal(popup().style.top, '8px')
  })
}

test('context menu preserves the selection through both endpoints, and moves the cursor outside it', () => {
  const { v, open, m } = editorMenu()
  const selection = v.state.selection
  for (const x of [20, 40, 80]) {
    open(x)
    assert.equal(v.state.selection, selection)
    m.close()
  }
  mouse(v.dom, 'contextmenu', 120, { clientY: 400 })
  assert.equal(v.state.selection, selection)
  m.close()
  open(120, { clientY: 400 })
  assert.equal(v.state.selection.main.empty, true)
  assert.equal(v.state.selection.main.head, 12)
  m.close()
  v.dispatch({ selection })
  open(120)
  assert.equal(v.state.selection.main.empty, true)
  assert.equal(v.state.selection.main.head, 12)
  m.close()
  mock.method(v, 'posAtCoords', () => null)
  open(10)
  assert.equal(v.state.selection.main.head, 12)
})

test('Shift+right-click passes through without changing the selection', () => {
  const { v, open, m } = editorMenu()
  const selection = v.state.selection
  assert.equal(open(120, { shiftKey: true }).defaultPrevented, false)
  assert.equal(m.isOpen(), false)
  assert.equal(v.state.selection, selection)
})

test('menu keys wrap, skip the divider, run the focused action and return focus to the editor', () => {
  const { v, open, m, actions } = editorMenu()
  const press = (name: string) => key(document.activeElement!, 'keydown', name)
  open()
  press('ArrowUp')
  press('Enter')
  assert.deepEqual(actions, [['restartFile', 4]])
  assert.equal(m.isOpen(), false)
  open()
  press('End')
  press('ArrowDown')
  press('ArrowDown')
  press('Enter')
  assert.deepEqual(actions[1], ['typeDefinition', 4])
  open()
  press('Home')
  for (let i = 0; i < 5; i++) press('ArrowDown')
  press(' ')
  assert.deepEqual(actions[2], ['toggleInfoView', 4])
  open()
  press('Escape')
  assert.equal(actions.length, 3)
  assert.equal(m.isOpen(), false)
  assert.equal(document.activeElement, v.contentDOM)
})

test('outside presses, editor and window scrolls, resize, blur and disposal dismiss the menu', () => {
  const { v, open, m } = editorMenu()
  for (const [target, type] of [
    [document.body, 'mousedown'], [document.body, 'pointerdown'], [v.scrollDOM, 'scroll'],
    [window, 'scroll'], [window, 'resize'], [window, 'blur']
  ] as const) {
    open()
    assert.equal(m.isOpen(), true)
    target.dispatchEvent(new window.Event(type, { bubbles: true }))
    assert.equal(m.isOpen(), false, type)
  }
  open()
  m.dispose()
  assert.equal(open().defaultPrevented, false)
  assert.equal(m.isOpen(), false)
})

test('menu and token accents follow the active Orca palette in light and dark themes', () => {
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('./editor.css', import.meta.url), 'utf8')
  document.head.append(style)
  const { v, open, popup } = editorMenu(false, [
    createModClickNavigationExtension({ isMac: false, onNavigate() {} }),
    createJumpFlashExtension()
  ])
  const host = document.createElement('div')
  host.className = 'lean4-editor-host'
  document.body.append(host)
  host.append(v.dom)
  mouse(v.contentDOM, 'mousemove', 1, { ctrlKey: true })
  flashJumpRange(v, 0, 1)
  open()
  const theme = document.documentElement
  try {
    for (const [scheme, surface, foreground, accent] of [
      ['light', '#ffffff', '#161616', '#203080'], ['dark', '#171717', '#eeeeee', '#a8bbfe']
    ]) {
      theme.className = scheme
      theme.style.setProperty('--orca-popover', surface)
      theme.style.setProperty('--orca-popover-foreground', foreground)
      theme.style.setProperty('--orca-primary', accent)
      const computed = window.getComputedStyle(popup())
      assert.equal(computed.backgroundColor, surface)
      assert.equal(computed.color, foreground)
      assert.equal(window.getComputedStyle(v.contentDOM).cursor, 'pointer')
      assert.ok(window.getComputedStyle(v.dom.querySelector('.cm-lean4-mod-link')!).textDecoration.includes(accent))
      assert.ok(window.getComputedStyle(v.dom.querySelector('.cm-lean4-jump-flash-line')!).boxShadow.includes(accent))
    }
  } finally {
    theme.className = ''
    theme.style.removeProperty('--orca-popover')
    theme.style.removeProperty('--orca-popover-foreground')
    theme.style.removeProperty('--orca-primary')
    host.remove()
    style.remove()
  }
})

test('peek exposes Open File for workspace and dependency targets and labels core read-only', () => {
  const peek = {
    uri: 'file:///Project/A.lean', filePath: '/Project/A.lean', displayName: 'A.lean',
    line: 0, character: 2, startLine: 0, endLine: 0, lines: [line], truncated: false
  }
  const drawer = createExternalPeekDrawer({ readExternalFile: async () => null, onOpenFile() {} })
  document.body.append(drawer.element)
  try {
    for (const [workspaceId, targetKind, badge, hidden, canOpenInEditor] of [
      ['ws', 'workspace', 'Workspace Peek', false, undefined],
      ['ws', 'dependency', 'Dependency (read-only)', false, undefined],
      ['ws', 'workspace', 'Workspace Peek', true, false],
      ['sbx:kv:/repo', 'workspace', 'Workspace Peek', true, undefined],
      ['sbx:kv:/repo', 'dependency', 'Dependency (read-only)', true, undefined],
      [undefined, 'external', 'Lean Core (read-only)', true, undefined]
    ] as const) {
      drawer.open({ ...peek, workspaceId, targetKind, ...(canOpenInEditor !== undefined ? { canOpenInEditor } : {}) })
      assert.equal(drawer.element.querySelector('.lean4-peek-badge')?.textContent, badge)
      const buttons = Array.from(drawer.element.querySelectorAll('button'))
      assert.equal(buttons.find(button => button.textContent === 'Open File')?.hidden, hidden)
    }
  } finally {
    drawer.dispose()
    drawer.element.remove()
  }
})

test('editor routes navigation, ignores a late F12 result, and opens a picked dependency from peek', async () => {
  const host = mockEditorHost({ text: line })
  const uri = 'file:///Project/Main.lean'
  const start = { line: 0, character: 2 }
  const end = { line: 0, character: 11 }
  const dependency: LeanLocation = {
    uri: 'file:///Project/.lake/packages/P/Defs.lean', relativePath: 'P/Defs.lean',
    targetKind: 'dependency', range: { start, end }, preview: 'def qPullback'
  }
  const core: LeanLocation = { ...dependency, targetKind: 'external', relativePath: 'Init/Core.lean' }
  const local: LeanLocation = { ...dependency, uri, targetKind: 'workspace', relativePath: 'Main.lean' }
  let finishDefinition!: (value: LeanDefinitionResult) => void
  const delayed = new Promise<LeanDefinitionResult>(resolve => { finishDefinition = resolve })
  const calls: [string, unknown][] = []
  mock.method(host.orca.plugin, 'request', async (method: string, input: { peekOnly?: boolean; openInEditor?: boolean }) => {
    calls.push([method, input])
    switch (method) {
      case 'lean.registerDocument': return {
        settings: { infoViewDefaultOpen: false }, status: 'resolved', candidates: [],
        identity: { uri, relativePath: 'Main.lean' },
        pendingJump: { uri, ...start, endLine: end.line, endCharacter: end.character }
      }
      case 'lean.definition': return delayed
      case 'lean.peekDefinition':
      case 'lean.typeDefinition': return { kind: 'multiple', locations: [dependency, core, local] }
      case 'lean.declaration': return { kind: 'same-file', location: local }
      case 'lean.openLocation': return (input.peekOnly || !input.openInEditor) ? {
        kind: 'external-file', location: dependency, peek: {
          uri: dependency.uri, filePath: dependency.relativePath, displayName: 'Defs.lean',
          ...start, startLine: 0, endLine: 0, lines: [line], truncated: false
        }
      } : { kind: 'opened-workspace-file', location: dependency }
      case 'lean.didClose': return { ok: true }
      default: throw new Error('Unexpected editor request ' + method)
    }
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  try {
    await import('./main')
    await settle()
    const content = document.querySelector<HTMLElement>('.cm-content')!
    const v = EditorView.findFromDOM(content)!
    const shortcut = (key: string, init?: KeyboardEventInit) =>
      runScopeHandlers(v, new window.KeyboardEvent('keydown', { key, ...init }), 'editor')
    const choose = (label: string) => {
      mouse(content, 'contextmenu', 10)
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role=menuitem]'))
      buttons.find(button => button.firstChild?.textContent === label)!.click()
    }
    const rows = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.lean4-ref-item'))
    assert.equal(content.querySelector('.cm-lean4-jump-flash')?.textContent, 'qPullback')
    assert.ok(shortcut('F12'))
    assert.ok(shortcut('F12', { altKey: true }))
    await settle()
    assert.equal(document.querySelector('.lean4-drawer-title')?.textContent, 'Peek Definitions (3)')
    assert.deepEqual(rows().map(row => row.querySelector('.lean4-ref-path')?.textContent),
      ['[dep] P/Defs.lean', '[core] Init/Core.lean', 'Main.lean'])
    assert.equal(rows()[0].querySelector('.lean4-ref-loc')?.textContent, '1:3')
    assert.equal(rows()[0].querySelector('.lean4-ref-preview')?.textContent, 'def qPullback')
    finishDefinition({ kind: 'none', message: 'Stale response' })
    await settle()
    assert.notEqual(document.querySelector('.lean4-toast')?.textContent, 'Stale response')
    rows()[0].click()
    await settle()
    assert.deepEqual(calls.at(-1), ['lean.openLocation', {
      uri: dependency.uri, ...start, endLine: end.line, endCharacter: end.character, peekOnly: true
    }])
    assert.equal(document.querySelector('.lean4-peek-badge')?.textContent, 'Dependency (read-only)')
    const openFile = Array.from(document.querySelectorAll<HTMLButtonElement>('.lean4-peek-actions button'))
      .find(button => button.textContent === 'Open File')!
    assert.equal(openFile.hidden, false)
    openFile.click()
    await settle()
    assert.deepEqual(calls.at(-1), ['lean.openLocation', { uri: dependency.uri, ...start, peekOnly: false, openInEditor: true }])
    assert.equal(document.querySelector('.lean4-toast')?.textContent, 'Opened dependency: P/Defs.lean')

    choose('Go to Type Definition')
    await settle()
    assert.equal(document.querySelector('.lean4-drawer-title')?.textContent, 'Type Definitions (3)')
    rows()[0].click()
    await settle()
    assert.deepEqual(calls.at(-1), ['lean.openLocation', {
      uri: dependency.uri, ...start, endLine: end.line, endCharacter: end.character, peekOnly: false
    }])
    assert.equal(document.querySelector('.lean4-peek-badge')?.textContent, 'Dependency (read-only)')
    choose('Go to Declaration')
    await settle()
    assert.equal(v.state.selection.main.head, start.character)
    assert.equal(content.querySelector('.cm-lean4-jump-flash')?.textContent, 'qPullback')
  } finally {
    window.dispatchEvent(new window.Event('pagehide'))
    host.dispose()
  }
})

test('modifier hover and click share Lean operator spans (+, ∧, =) and skip comment openers', () => {
  assert.deepEqual(findLeanTokenRangeAt('a + b ∧ c = d', 2), { from: 2, to: 3 })
  assert.deepEqual(findLeanTokenRangeAt('a + b ∧ c = d', 6), { from: 6, to: 7 })
  assert.deepEqual(findLeanTokenRangeAt('a + b ∧ c = d', 10), { from: 10, to: 11 })
  assert.deepEqual(findLeanTokenRangeAt('a+--comment', 1), { from: 1, to: 2 })
  assert.equal(findLeanTokenRangeAt('a+--comment', 2), null)
  assert.deepEqual(findLeanTokenRangeAt('a+/-block-/', 1), { from: 1, to: 2 })
  assert.equal(findLeanTokenRangeAt('a+/-block-/', 2), null)
  assert.equal(findLeanTokenRangeAt('-- comment', 1), null)

  const hits: number[] = []
  const v = editor([createModClickNavigationExtension({ onNavigate: pos => hits.push(pos), isMac: true })])
  v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: 'a + b ∧ c = d' } })
  // x=20 lands on '+' at offset 2
  mouse(v.contentDOM, 'mousemove', 20, { metaKey: true })
  assertLink(v, '+')
  mouse(v.contentDOM, 'mousedown', 20, { metaKey: true, buttons: 1 })
  mouse(window, 'mouseup', 20, { metaKey: true })
  assert.deepEqual(hits, [2])
})

test('right-clicking past a line end clears a selection elsewhere and targets the resolved line end', () => {
  const actions: [string, number][] = []
  const v = editor()
  v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: 'def a := 1\ndef b := 2' } })
  v.posAtCoords = ({ x, y }) => (y < 20 ? Math.min(10, Math.max(0, Math.round(x / 10))) : 11)
  v.coordsForChar = pos => (pos < 10 ? { left: pos * 10, right: pos * 10 + 10, top: 0, bottom: 20 } : { left: (pos - 11) * 10, right: (pos - 10) * 10, top: 20, bottom: 40 })
  menu = createEditorContextMenu({
    view: v,
    isMac: true,
    onAction: (action, offset) => actions.push([action, offset])
  })
  // Right-clicking inside .cm-gutters (inside scrollDOM, outside text area) preserves selection and uses sel.head
  v.dispatch({ selection: { anchor: 11, head: 14 } })
  const gutter = document.createElement('div')
  gutter.className = 'cm-gutters'
  const lineNum = document.createElement('div')
  gutter.append(lineNum)
  v.scrollDOM.append(gutter)
  lineNum.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }))
  assert.ok(menu.isOpen())
  assert.equal(v.state.selection.main.from, 11)
  assert.equal(v.state.selection.main.to, 14)
  document.querySelector<HTMLButtonElement>('[role=menuitem]')!.click()
  assert.deepEqual(actions.at(-1), ['definition', 14])
  gutter.remove()

  // Select "def" on line 2 (offsets 11..14)
  v.dispatch({ selection: { anchor: 11, head: 14 } })
  // Right-click in blank space past the end of line 1 (x=200, y=5 -> posAtCoords resolves to line 1 end = 10, glyphAtCoords = null)
  const ev = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 5 })
  v.contentDOM.dispatchEvent(ev)
  assert.ok(menu.isOpen())
  assert.equal(v.state.selection.main.empty, true)
  assert.equal(v.state.selection.main.head, 10)
  document.querySelector<HTMLButtonElement>('[role=menuitem]')!.click()
  assert.deepEqual(actions, [['definition', 14], ['definition', 10]])
})

test('session.onReplace with a different file updates identity, file pill, and diagnostics without scheduling didChange for old URI', async () => {
  const fileAText = 'structure StrictBicategory where\n  val : Nat\n'
  const fileBText = 'public import Mathlib.AlgebraicTopology.Quasicategory.StrictBicategory\ndef diagNorm := 1\n'
  const uriA = 'file:///Project/.lake/packages/mathlib/StrictBicategory.lean'
  const uriB = 'file:///Project/DiagonalNorm.lean'
  const idA = {
    panelId: 'p1', workspaceId: 'ws1', workspaceRoot: '/Project',
    relativePath: '.lake/packages/mathlib/StrictBicategory.lean',
    filePath: '/Project/.lake/packages/mathlib/StrictBicategory.lean',
    uri: uriA, resolutionTier: 'content-hash' as const
  }
  const idB = {
    panelId: 'p1', workspaceId: 'ws1', workspaceRoot: '/Project',
    relativePath: 'DiagonalNorm.lean',
    filePath: '/Project/DiagonalNorm.lean',
    uri: uriB, resolutionTier: 'content-hash' as const
  }

  const host = mockEditorHost({ text: fileAText })
  const calls: [string, unknown][] = []
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  mock.method(host.orca.plugin, 'on', (event: string, handler: (payload: unknown) => void) => {
    let set = listeners.get(event)
    if (!set) {
      set = new Set()
      listeners.set(event, set)
    }
    set.add(handler)
    return { dispose: () => set?.delete(handler) }
  })
  const emitWorkerEvent = (event: string, payload: unknown) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(payload)
  }

  mock.method(host.orca.plugin, 'request', async (method: string, input: Record<string, unknown>) => {
    calls.push([method, input])
    switch (method) {
      case 'lean.registerDocument':
        return {
          settings: { serverCommand: '', enableBeam: false, unicodeInput: true, infoViewDefaultOpen: false },
          beamAvailable: false,
          status: 'resolved',
          candidates: [],
          identity: idA,
          pendingJump: null
        }
      case 'lean.syncReplacedDocument':
        if (input.text === fileBText) {
          // Simulate cached diagnostics for uriB arriving from lsp.bind before the response settles.
          emitWorkerEvent('lean.diagnostics', {
            uri: uriB,
            diagnostics: [{
              range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } },
              severity: 'warning',
              message: 'diag from DiagonalNorm'
            }]
          })
          return {
            action: 'rebound',
            status: 'resolved',
            identity: idB,
            candidates: [],
            pendingJump: null,
            version: input.version
          }
        }
        return {
          action: 'kept',
          status: 'resolved',
          identity: idB,
          candidates: [],
          pendingJump: null,
          version: input.version
        }
      case 'lean.didChange':
        return { ok: true, version: input.version }
      case 'lean.didClose':
        return { ok: true }
      default:
        throw new Error('Unexpected editor request ' + method)
    }
  })

  const settle = () => new Promise(resolve => setImmediate(resolve))
  try {
    const { mountEditor } = await import('./main')
    await mountEditor()
    await settle()

    assert.equal(document.querySelector('.lean4-file-pill')?.textContent, '.lake/packages/mathlib/StrictBicategory.lean')
    emitWorkerEvent('lean.diagnostics', {
      uri: uriA,
      diagnostics: [{
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 9 } },
        severity: 'error',
        message: 'stale error on StrictBicategory'
      }]
    })
    assert.equal(document.querySelector('.lean4-diag-err')?.textContent, '1E')
    assert.equal(document.querySelector('.lean4-diag-warn')?.textContent, '0W')

    // Arm a debounced local edit on file A, flush the Orca session (simulating clean switch while
    // the 120ms LSP didChange debounce timer is still pending), then replace with file B's text.
    const content = document.querySelector<HTMLElement>('.cm-content')!
    const v = EditorView.findFromDOM(content)!
    v.dispatch({ changes: { from: fileAText.length, insert: '-- pending\n' } })
    await host.flush()
    host.replace(fileBText)
    await new Promise(resolve => setTimeout(resolve, 160))

    // No didChange may ever have been sent under uriA.
    assert.deepEqual(
      calls.filter(([method]) => method === 'lean.didChange'),
      []
    )
    const syncCalls = calls.filter(([method]) => method === 'lean.syncReplacedDocument')
    assert.equal(syncCalls.length, 1)
    assert.equal((syncCalls[0][1] as { expectedUri?: string }).expectedUri, uriA)
    assert.equal((syncCalls[0][1] as { previousUri?: string }).previousUri, uriA)
    assert.equal((syncCalls[0][1] as { previousText?: string }).previousText, fileAText + '-- pending\n')
    assert.equal((syncCalls[0][1] as { text?: string }).text, fileBText)
    assert.equal(document.querySelector('.lean4-file-pill')?.textContent, 'DiagonalNorm.lean')
    // Stale error from uriA is gone and warning for uriB is active.
    assert.equal(document.querySelector('.lean4-diag-err')?.textContent, '0E')
    assert.equal(document.querySelector('.lean4-diag-warn')?.textContent, '1W')

    // Ctrl+Z / undo after an A -> B frame switch must NOT restore A's text under B.
    undo(v)
    await new Promise(resolve => setTimeout(resolve, 160))
    assert.equal(v.state.doc.toString(), fileBText)
    assert.deepEqual(
      calls.filter(([method]) => method === 'lean.didChange'),
      []
    )

    // A subsequent edit sends lean.didChange with expectedUri = uriB (never uriA).
    v.dispatch({ changes: { from: v.state.doc.length, insert: '#check diagNorm\n' } })
    await new Promise(resolve => setTimeout(resolve, 160))
    const didChanges = calls.filter(([method]) => method === 'lean.didChange')
    assert.equal(didChanges.length, 1)
    assert.equal((didChanges[0][1] as { expectedUri?: string }).expectedUri, uriB)

    // Rapid B -> C -> D replacement while the first reply is delayed: second replacement must omit
    // stale expectedUri, rebind to C, and never send C's text under B.
    const fileCText = 'public import DiagonalNorm\ndef gamma := 3\n'
    const uriC = 'file:///Project/Gamma.lean'
    const idC = {
      panelId: 'p1', workspaceId: 'ws1', workspaceRoot: '/Project',
      relativePath: 'Gamma.lean', filePath: '/Project/Gamma.lean',
      uri: uriC, resolutionTier: 'content-hash' as const
    }
    const intermediateText = 'def tempFile := 2\n'
    const uriTemp = 'file:///Project/Temp.lean'
    const idTemp = {
      panelId: 'p1', workspaceId: 'ws1', workspaceRoot: '/Project',
      relativePath: 'Temp.lean', filePath: '/Project/Temp.lean',
      uri: uriTemp, resolutionTier: 'content-hash' as const
    }
    let releaseTemp!: () => void
    const tempGate = new Promise<void>(resolve => { releaseTemp = resolve })
    mock.method(host.orca.plugin, 'request', async (method: string, input: Record<string, unknown>) => {
      calls.push([method, input])
      if (method === 'lean.syncReplacedDocument') {
        if (input.text === intermediateText) {
          await tempGate
          return { action: 'rebound', status: 'resolved', identity: idTemp, candidates: [], pendingJump: null, version: input.version }
        }
        if (input.text === fileCText) {
          assert.equal(input.expectedUri, undefined)
          assert.equal(input.previousUri, uriB)
          assert.equal(input.previousText, fileBText + '#check diagNorm\n')
          assert.deepEqual(input.previousDrafts, [
            { base: intermediateText, text: intermediateText + '-- typed while sync in flight\n' }
          ])
          return { action: 'rebound', status: 'resolved', identity: idC, candidates: [], pendingJump: null, version: input.version }
        }
      }
      if (method === 'lean.didChange') return { ok: true, version: input.version }
      if (method === 'lean.didClose') return { ok: true }
      throw new Error('Unexpected rapid-replace request: ' + method)
    })
    await host.flush()
    host.replace(intermediateText)
    await settle()
    // Type a local edit while the first replacement is still in flight; the second replacement
    // must forward that local draft via previousDrafts so the worker can detect overlapping merges.
    v.dispatch({ changes: { from: v.state.doc.length, insert: '-- typed while sync in flight\n' } })
    await host.flush()
    host.replace(fileCText)
    await settle()
    releaseTemp()
    await settle()
    assert.equal(document.querySelector('.lean4-file-pill')?.textContent, 'Gamma.lean')
    v.dispatch({ changes: { from: v.state.doc.length, insert: '#check gamma\n' } })
    await new Promise(resolve => setTimeout(resolve, 160))
    const didChangesAfterRapid = calls.filter(([method]) => method === 'lean.didChange')
    assert.equal((didChangesAfterRapid.at(-1)?.[1] as { expectedUri?: string }).expectedUri, uriC)

    // Byte-identical same-frame replacement (e.g. switching from Gamma.lean to Twin.lean with
    // identical text) must still run lean.syncReplacedDocument and rebind before subsequent edits.
    const uriTwin = 'file:///Project/Twin.lean'
    const idTwin = {
      panelId: 'p1', workspaceId: 'ws1', workspaceRoot: '/Project',
      relativePath: 'Twin.lean', filePath: '/Project/Twin.lean',
      uri: uriTwin, resolutionTier: 'pending-open' as const
    }
    const identicalText = v.state.doc.toString()
    mock.method(host.orca.plugin, 'request', async (method: string, input: Record<string, unknown>) => {
      calls.push([method, input])
      if (method === 'lean.syncReplacedDocument') {
        assert.equal(input.text, identicalText)
        assert.equal(input.expectedUri, uriC)
        return {
          action: 'rebound',
          status: 'resolved',
          identity: idTwin,
          candidates: [],
          pendingJump: { uri: uriTwin, line: 0, character: 0, endLine: 0, endCharacter: 6 },
          version: input.version
        }
      }
      if (method === 'lean.didChange') return { ok: true, version: input.version }
      if (method === 'lean.didClose') return { ok: true }
      throw new Error('Unexpected identical-replace request: ' + method)
    })
    await host.flush()
    host.replace(identicalText)
    await settle()
    assert.equal(document.querySelector('.lean4-file-pill')?.textContent, 'Twin.lean')
    v.dispatch({ changes: { from: v.state.doc.length, insert: '-- twin edit\n' } })
    await new Promise(resolve => setTimeout(resolve, 160))
    const didChangesAfterTwin = calls.filter(([method]) => method === 'lean.didChange')
    assert.equal((didChangesAfterTwin.at(-1)?.[1] as { expectedUri?: string }).expectedUri, uriTwin)

    // If a subsequent syncReplacedDocument rejects, the frame unbinds so edits cannot leak under uriTwin.
    const rejectedText = 'public import Gamma\ndef failedSync := 1\n'
    const didChangeCountBeforeReject = calls.filter(([method]) => method === 'lean.didChange').length
    mock.method(host.orca.plugin, 'request', async (method: string, input: Record<string, unknown>) => {
      calls.push([method, input])
      if (method === 'lean.syncReplacedDocument') throw new Error('worker crashed')
      if (method === 'lean.didClose') return { ok: true }
      throw new Error('Unexpected editor request after failed sync: ' + method)
    })
    await host.flush()
    host.replace(rejectedText)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(document.querySelector('.lean4-file-pill')?.getAttribute('data-unresolved'), 'true')
    v.dispatch({ changes: { from: v.state.doc.length, insert: '-- edit after rejected sync\n' } })
    await new Promise(resolve => setTimeout(resolve, 160))
    assert.equal(calls.filter(([method]) => method === 'lean.didChange').length, didChangeCountBeforeReject)
  } finally {
    window.dispatchEvent(new window.Event('pagehide'))
    host.dispose()
  }
})

test('ambiguous registration forwards unbound edits immediately even while an earlier didChange reply is pending', async () => {
  document.body.innerHTML = ''
  const initialText = 'def twin := 1\n'
  const host = mockEditorHost({ text: initialText })
  const calls: [string, unknown][] = []
  let releaseFirstEdit!: () => void
  const firstEditGate = new Promise<void>(resolve => { releaseFirstEdit = resolve })
  let didChangeCount = 0
  mock.method(host.orca.plugin, 'on', () => ({ dispose: () => {} }))
  mock.method(host.orca.plugin, 'request', async (method: string, input: Record<string, unknown>) => {
    calls.push([method, input])
    if (method === 'lean.registerDocument') {
      return {
        settings: { serverCommand: '', enableBeam: false, unicodeInput: true, infoViewDefaultOpen: false },
        beamAvailable: false,
        status: 'ambiguous',
        candidates: [
          { workspaceId: 'ws1', workspaceRoot: '/Project', relativePath: 'TwinA.lean', filePath: '/Project/TwinA.lean', uri: 'file:///Project/TwinA.lean', mtimeMs: 1 },
          { workspaceId: 'ws1', workspaceRoot: '/Project', relativePath: 'TwinB.lean', filePath: '/Project/TwinB.lean', uri: 'file:///Project/TwinB.lean', mtimeMs: 1 }
        ],
        identity: null,
        pendingJump: null
      }
    }
    if (method === 'lean.didChange') {
      didChangeCount++
      if (didChangeCount === 1) await firstEditGate
      return { ok: true, version: input.version }
    }
    if (method === 'lean.didClose') return { ok: true }
    throw new Error('Unexpected request: ' + method)
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  try {
    const { mountEditor } = await import('./main')
    await mountEditor()
    await settle()

    const content = document.querySelector<HTMLElement>('.cm-content')!
    const v = EditorView.findFromDOM(content)!
    v.dispatch({ changes: { from: initialText.length, insert: '-- first edit\n' } })
    // Must dispatch lean.didChange synchronously (before any timer tick) so an immediate save
    // triggers save-hook promotion on the first save.
    assert.equal(calls.filter(([method]) => method === 'lean.didChange').length, 1)
    // Typing a second edit while the first unbound didChange reply is still pending must ALSO
    // dispatch immediately so save-hook promotion sees the latest text on the first save.
    v.dispatch({ changes: { from: v.state.doc.length, insert: '-- second edit\n' } })
    const didChanges = calls.filter(([method]) => method === 'lean.didChange')
    assert.equal(didChanges.length, 2)
    assert.equal((didChanges[0][1] as { expectedUri?: string | null }).expectedUri, null)
    assert.equal((didChanges[1][1] as { expectedUri?: string | null }).expectedUri, null)
    assert.equal((didChanges[1][1] as { text?: string }).text, initialText + '-- first edit\n-- second edit\n')
    releaseFirstEdit()
    await settle()
  } finally {
    releaseFirstEdit()
    window.dispatchEvent(new window.Event('pagehide'))
    host.dispose()
  }
})

test('editing A to match B, selecting B from ambiguity picker, and pressing Ctrl+Z cannot restore A', async () => {
  document.body.innerHTML = ''
  const fileAText = 'public import B\ndef alpha := 1\n'
  const fileBText = 'def beta := 2\n'
  const uriA = 'file:///Project/A.lean'
  const uriB = 'file:///Project/B.lean'
  const idA = {
    panelId: 'p1', workspaceId: 'ws1', workspaceRoot: '/Project',
    relativePath: 'A.lean', filePath: '/Project/A.lean',
    uri: uriA, resolutionTier: 'content-hash' as const
  }
  const idB = {
    panelId: 'p1', workspaceId: 'ws1', workspaceRoot: '/Project',
    relativePath: 'B.lean', filePath: '/Project/B.lean',
    uri: uriB, resolutionTier: 'manual' as const
  }
  const host = mockEditorHost({ text: fileAText })
  const calls: [string, unknown][] = []
  mock.method(host.orca.plugin, 'on', () => ({ dispose: () => {} }))
  mock.method(host.orca.plugin, 'request', async (method: string, input: Record<string, unknown>) => {
    calls.push([method, input])
    if (method === 'lean.registerDocument') {
      return {
        settings: { serverCommand: '', enableBeam: false, unicodeInput: true, infoViewDefaultOpen: false },
        beamAvailable: false,
        status: 'resolved',
        candidates: [],
        identity: idA,
        pendingJump: null
      }
    }
    if (method === 'lean.syncReplacedDocument') {
      return {
        action: 'unresolved',
        status: 'ambiguous',
        identity: null,
        candidates: [
          { workspaceId: 'ws1', workspaceRoot: '/Project', relativePath: 'A.lean', filePath: '/Project/A.lean', uri: uriA, mtimeMs: 1 },
          { workspaceId: 'ws1', workspaceRoot: '/Project', relativePath: 'B.lean', filePath: '/Project/B.lean', uri: uriB, mtimeMs: 2 }
        ],
        pendingJump: null,
        version: input.version
      }
    }
    if (method === 'lean.bindDocument') {
      return { identity: idB, pendingJump: null }
    }
    if (method === 'lean.didChange') return { ok: true, version: input.version }
    if (method === 'lean.didClose') return { ok: true }
    throw new Error('Unexpected request: ' + method)
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  try {
    const { mountEditor } = await import('./main')
    await mountEditor()
    await settle()

    const content = document.querySelector<HTMLElement>('.cm-content')!
    const v = EditorView.findFromDOM(content)!
    // Edit A locally to match B byte-for-byte so A's undo stack holds fileAText.
    v.dispatch({ changes: { from: 0, to: fileAText.length, insert: fileBText } })
    await host.flush()
    host.replace(fileBText)
    await settle()

    // Pick B.lean from the ambiguity picker.
    const items = [...document.querySelectorAll<HTMLButtonElement>('.lean4-picker-item')]
    const pickB = items.find((btn) => btn.textContent?.includes('B.lean'))
    assert.ok(pickB, 'Expected B.lean in ambiguity picker')
    pickB.click()
    await settle()
    assert.equal(document.querySelector('.lean4-file-pill')?.textContent, 'B.lean')

    // Ctrl+Z must be a no-op and must NOT restore A's self-importing text under B.
    const didChangesBeforeUndo = calls.filter(([method]) => method === 'lean.didChange').length
    undo(v)
    await new Promise(resolve => setTimeout(resolve, 160))
    assert.equal(v.state.doc.toString(), fileBText)
    assert.equal(calls.filter(([method]) => method === 'lean.didChange').length, didChangesBeforeUndo)

    // Delayed manual bind reply for A must NOT overwrite a newer replacement that already bound B.
    let releaseDelayedBind!: () => void
    const delayedBindGate = new Promise<void>(resolve => { releaseDelayedBind = resolve })
    const fileB2Text = 'def betaUpdated := 22\n'
    mock.method(host.orca.plugin, 'request', async (method: string, input: Record<string, unknown>) => {
      calls.push([method, input])
      if (method === 'lean.listWorkspaceFiles') {
        return {
          files: [
            { workspaceId: 'ws1', workspaceRoot: '/Project', relativePath: 'A.lean', filePath: '/Project/A.lean', uri: uriA, mtimeMs: 1 }
          ]
        }
      }
      if (method === 'lean.bindDocument') {
        await delayedBindGate
        return { identity: idA, pendingJump: null }
      }
      if (method === 'lean.syncReplacedDocument') {
        return { action: 'rebound', status: 'resolved', identity: idB, candidates: [], pendingJump: null, version: input.version }
      }
      if (method === 'lean.didChange') return { ok: true, version: input.version }
      if (method === 'lean.didClose') return { ok: true }
      throw new Error('Unexpected delayed-bind request: ' + method)
    })
    document.querySelector<HTMLButtonElement>('.lean4-file-pill')!.click()
    await settle()
    const pickA = [...document.querySelectorAll<HTMLButtonElement>('.lean4-picker-item')].find((btn) => btn.textContent?.includes('A.lean'))
    assert.ok(pickA, 'Expected A.lean in manual picker')
    pickA.click()
    await settle()
    // Before bindDocument(A) resolves, a replacement binds B.
    await host.flush()
    host.replace(fileB2Text)
    await settle()
    assert.equal(document.querySelector('.lean4-file-pill')?.textContent, 'B.lean')
    // Now release the stale bindDocument(A) reply: frame must stay on B.lean.
    releaseDelayedBind()
    await settle()
    assert.equal(document.querySelector('.lean4-file-pill')?.textContent, 'B.lean')
    v.dispatch({ changes: { from: v.state.doc.length, insert: '-- edit on B\n' } })
    await new Promise(resolve => setTimeout(resolve, 160))
    assert.equal((calls.filter(([method]) => method === 'lean.didChange').at(-1)?.[1] as { expectedUri?: string }).expectedUri, uriB)
  } finally {
    window.dispatchEvent(new window.Event('pagehide'))
    host.dispose()
  }
})

test('the file pill shows an sbx badge and tooltip for sandbox files and none for local files', async () => {
  const sandboxText = 'def inSandbox := 1\n'
  const localText = 'def onHost := 2\n'
  const sandbox = { name: 'demo-sandbox', hostMount: '/Host/.sbx/worktrees', containerMount: '/Host/.sbx/worktrees', containerRoot: '/Host/.sbx/worktrees/spec' }
  const idSandbox = {
    panelId: 'p1', workspaceId: 'ws-sbx', workspaceRoot: '/Host/.sbx/worktrees/spec', relativePath: 'Spec.lean',
    filePath: '/Host/.sbx/worktrees/spec/Spec.lean', uri: 'file:///Host/.sbx/worktrees/spec/Spec.lean',
    resolutionTier: 'content-hash' as const, hostId: 'local', sandbox, sandboxName: sandbox.name
  }
  const idLocal = {
    panelId: 'p1', workspaceId: 'ws1', workspaceRoot: '/Project', relativePath: 'Local.lean',
    filePath: '/Project/Local.lean', uri: 'file:///Project/Local.lean', resolutionTier: 'content-hash' as const, hostId: 'local'
  }
  const host = mockEditorHost({ text: sandboxText })
  mock.method(host.orca.plugin, 'on', () => ({ dispose: () => {} }))
  mock.method(host.orca.plugin, 'request', async (method: string, input: Record<string, unknown>) => {
    if (method === 'lean.registerDocument') {
      return {
        settings: { serverCommand: '', enableBeam: false, unicodeInput: true, infoViewDefaultOpen: false },
        beamAvailable: false, status: 'resolved', candidates: [], identity: idSandbox, pendingJump: null
      }
    }
    if (method === 'lean.syncReplacedDocument') {
      return { action: 'rebound', status: 'resolved', identity: idLocal, candidates: [], pendingJump: null, version: input.version }
    }
    if (method === 'lean.didClose') return { ok: true }
    throw new Error('Unexpected request: ' + method)
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  try {
    const { mountEditor } = await import('./main')
    await mountEditor()
    await settle()
    const pill = () => document.querySelector<HTMLButtonElement>('.lean4-file-pill')!
    assert.equal(pill().querySelector('.lean4-sbx-badge')?.textContent, '[sbx: demo-sandbox]')
    assert.equal(pill().firstChild?.textContent, 'Spec.lean')
    assert.equal(pill().title, '/Host/.sbx/worktrees/spec/Spec.lean [sbx: demo-sandbox] (click to rebind)')

    await host.flush()
    host.replace(localText)
    await settle()
    assert.equal(pill().querySelector('.lean4-sbx-badge'), null)
    assert.equal(pill().textContent, 'Local.lean')
    assert.equal(pill().title, '/Project/Local.lean (click to rebind)')
  } finally {
    window.dispatchEvent(new window.Event('pagehide'))
    host.dispose()
  }
})

test('plugin.request payloads omit undefined properties when workspace context is null', async () => {
  const hasUndefinedValue = (value: unknown): boolean => {
    if (value === undefined) return true
    if (Array.isArray(value)) return value.some(hasUndefinedValue)
    if (value && typeof value === 'object') {
      return Object.values(value as Record<string, unknown>).some(hasUndefinedValue)
    }
    return false
  }
  const calls: Array<[string, unknown]> = []
  const file = {
    workspaceId: 'sbx:demo:/repo', workspaceRoot: '/host/.sbx/repo', workspaceName: 'demo (repo)', relativePath: 'SpecDefs.lean',
    filePath: '/host/.sbx/repo/SpecDefs.lean', uri: 'file:///host/.sbx/repo/SpecDefs.lean', mtimeMs: 1,
    sandbox: { name: 'demo', hostMount: '/host/.sbx/repo', containerMount: '/repo', containerRoot: '/repo' }
  }
  const host = mockEditorHost({ text: 'def foo := 1\n' })
  mock.method(host.orca.host, 'has', (method: string) => method === 'workspace.readContext')
  mock.method(host.orca.host, 'call', async (method: string) => {
    if (method === 'workspace.readContext') return null
    return null
  })
  mock.method(host.orca.plugin, 'on', () => ({ dispose: () => {} }))
  mock.method(host.orca.plugin, 'request', async (method: string, input: unknown) => {
    assert.equal(
      hasUndefinedValue(input),
      false,
      `orca.plugin.request(${method}) received undefined property in ${JSON.stringify(input, (_, v) => (v === undefined ? '__UNDEFINED__' : v))}`
    )
    calls.push([method, input])
    if (method === 'lean.registerDocument') {
      return {
        settings: { serverCommand: '', enableBeam: false, unicodeInput: true, infoViewDefaultOpen: false },
        beamAvailable: false, status: 'unresolved', candidates: [], identity: null, pendingJump: null
      }
    }
    if (method === 'lean.listWorkspaceFiles') return { files: [file] }
    if (method === 'lean.syncReplacedDocument') {
      return { action: 'unresolved', status: 'unresolved', identity: null, candidates: [], pendingJump: null, version: 2 }
    }
    if (method === 'lean.didClose') return { ok: true }
    throw new Error('Unexpected request: ' + method)
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  try {
    const { mountEditor } = await import('./main')
    await mountEditor()
    await settle()
    // Picker auto-opened because status is 'unresolved'; close then reopen to trigger lean.listWorkspaceFiles
    const pill = document.querySelector<HTMLButtonElement>('.lean4-file-pill')!
    pill.click()
    pill.click()
    await settle()
    const row = document.querySelector<HTMLButtonElement>('.lean4-picker-item')!
    assert.equal(row.firstChild?.textContent, file.relativePath)
    assert.equal(row.querySelector('.lean4-sbx-badge')?.textContent, '[sbx: demo]')
    assert.equal(row.title, `${file.workspaceName}\n${file.filePath}`)
    // Trigger session.onReplace to exercise lean.syncReplacedDocument with undefined optional fields
    host.replace('def bar := 2\n')
    await settle()
    const methods = calls.map(([m]) => m)
    assert.ok(methods.includes('lean.registerDocument'))
    assert.ok(methods.includes('lean.listWorkspaceFiles'))
    assert.ok(methods.includes('lean.syncReplacedDocument'))
    const regInput = calls.find(([m]) => m === 'lean.registerDocument')?.[1] as Record<string, unknown>
    assert.equal('workspaceId' in regInput, false)
  } finally {
    window.dispatchEvent(new window.Event('pagehide'))
    host.dispose()
  }
})
