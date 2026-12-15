import { mock } from 'node:test'
import { completionKeymap, completionStatus, selectedCompletion, startCompletion, type CompletionSource } from '@codemirror/autocomplete'
import { indentWithTab } from '@codemirror/commands'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap, runScopeHandlers } from '@codemirror/view'
import { Window } from 'happy-dom'
import { afterEach, assert, test } from 'orca/testing'
import { createLeanAutocompletion, createUnicodeInputExtension } from './unicode-input'

// Each test file has its own Node process. Provide a DOM for a real CodeMirror view.
const frame = new Window()
Object.assign(globalThis, { window: frame, Window, document: frame.document, MutationObserver: frame.MutationObserver })
let view: EditorView
afterEach(() => view.destroy())

function editor(doc: string, extensions: Extension = [], lspSource: CompletionSource = () => null) {
  view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: [
        createUnicodeInputExtension(() => true),
        createLeanAutocompletion(() => true, lspSource),
        keymap.of(completionKeymap),
        extensions
      ]
    }),
    parent: document.body
  })
  return view
}

function press(key: string) {
  return runScopeHandlers(view, new window.KeyboardEvent('keydown', { key }), 'editor')
}

async function waitFor(condition: () => boolean, message: string) {
  const deadline = performance.now() + 2000
  while (!condition() && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(condition(), message)
}

async function typePrefix(insert = '\\alph') {
  const from = view.state.selection.main.head
  view.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, userEvent: 'input.type' })
  await waitFor(() => selectedCompletion(view.state)?.label === '\\alpha', 'Expected a selected \\alpha suggestion')
}

test('Tab accepts the selected Unicode suggestion before the indentation keymap', async () => {
  // Press Tab at the popup's opening timestamp, regardless of how long the test runner takes.
  const now = Date.now()
  const clock = mock.method(Date, 'now', () => now)
  try {
    editor('', keymap.of([indentWithTab]))
    await typePrefix()
    assert.equal(press('Tab'), true)
    assert.equal(view.state.doc.toString(), 'α')
  } finally {
    clock.mock.restore()
  }
})

test('Tab accepts the visible Unicode suggestion while an earlier LSP query is pending', async () => {
  let release!: (result: null) => void
  const response = new Promise<null>(resolve => { release = resolve })
  let queriedText: string | undefined
  let initialQueryProcessed = false
  editor('term', [
    keymap.of([indentWithTab]),
    EditorView.updateListener.of(() => {
      if (queriedText === 'term') initialQueryProcessed = true
    })
  ], context => {
    queriedText = context.state.doc.toString()
    return response
  })
  try {
    startCompletion(view)
    // Wait for the Unicode source's empty result for "term" while the LSP request stays open.
    await waitFor(() => initialQueryProcessed, 'Expected the initial completion query for term')
    await typePrefix(' \\alph')
    assert.equal(queriedText, 'term')
    assert.equal(completionStatus(view.state), 'pending')
    assert.equal(press('Tab'), true)
    assert.equal(view.state.doc.toString(), 'term α')
  } finally {
    release(null)
  }
})

test('Tab expands an exact abbreviation with the popup closed', () => {
  editor('\\alpha')
  assert.equal(press('Tab'), true)
  assert.equal(view.state.doc.toString(), 'α')
})

test('plain Tab falls through to normal indentation', () => {
  editor('abc', keymap.of([indentWithTab]))
  assert.equal(press('Tab'), true)
  assert.equal(view.state.doc.toString(), '  abc')
})

test('Tab leaves a read-only abbreviation untouched', () => {
  editor('\\alpha', EditorState.readOnly.of(true))
  assert.equal(press('Tab'), false)
  assert.equal(view.state.doc.toString(), '\\alpha')
})

test('Enter still accepts the selected Unicode suggestion', async () => {
  editor('')
  await typePrefix()
  assert.equal(press('Enter'), true)
  assert.equal(view.state.doc.toString(), 'α')
})
