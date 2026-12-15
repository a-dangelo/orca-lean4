import { EditorState } from '@codemirror/state'
import { CompletionContext } from '@codemirror/autocomplete'
import { assert, mockEditorHost, test } from 'orca/testing'
import { leanStreamLanguage } from './lean-language'
import { mergeText, start } from './sync'
import {
  createUnicodeCompletionSource,
  expandAbbreviationAtCursor,
  findAbbreviationMatch,
  isAbbreviationPrefix,
  searchAbbreviations
} from './unicode-input'

test('mergeText fast paths: unchanged mine, unchanged outside, identical edits', () => {
  assert.equal(mergeText('a\nb', 'a\nc', 'a\nb'), 'a\nc')
  assert.equal(mergeText('a\nb', 'a\nb', 'a\nd'), 'a\nd')
  assert.equal(mergeText('a\nb', 'a\nx', 'a\nx'), 'a\nx')
})

test('mergeText cleanly merges non-overlapping concurrent edits to separate theorems', () => {
  const base = [
    'import Std',
    '',
    'theorem first (n : Nat) : n + 0 = n := by',
    '  sorry',
    '',
    'theorem second (n : Nat) : 0 + n = n := by',
    '  sorry',
    ''
  ].join('\n')

  const agentEdit = [
    'import Std',
    'import Mathlib.Tactic',
    '',
    'theorem first (n : Nat) : n + 0 = n := by',
    '  simp',
    '',
    'theorem second (n : Nat) : 0 + n = n := by',
    '  sorry',
    ''
  ].join('\n')

  const userEdit = [
    'import Std',
    '',
    'theorem first (n : Nat) : n + 0 = n := by',
    '  sorry',
    '',
    'theorem second (n : Nat) : 0 + n = n := by',
    '  omega',
    ''
  ].join('\n')

  const expected = [
    'import Std',
    'import Mathlib.Tactic',
    '',
    'theorem first (n : Nat) : n + 0 = n := by',
    '  simp',
    '',
    'theorem second (n : Nat) : 0 + n = n := by',
    '  omega',
    ''
  ].join('\n')

  assert.equal(mergeText(base, agentEdit, userEdit), expected)
})

test('mergeText deduplicates identical edits to the same hunk', () => {
  const base = 'theorem t : True := by\n  sorry\n'
  const both = 'theorem t : True := by\n  trivial\n'
  assert.equal(mergeText(base, both, both), both)

  const base2 = 'line1\nline2\nline3\nline4\n'
  const outside = 'line1\nsame\nline3\noutside4\n'
  const mine = 'mine1\nsame\nline3\nline4\n'
  assert.equal(mergeText(base2, outside, mine), 'mine1\nsame\nline3\noutside4\n')
})

test('mergeText preserves both sides cleanly on overlapping conflicting hunk', () => {
  const base = ['theorem t (n : Nat) : n = n := by', '  sorry', ''].join('\n')
  const outside = ['theorem t (n : Nat) : n = n := by', '  rfl', ''].join('\n')
  const mine = ['theorem t (n : Nat) : n = n := by', '  simp', ''].join('\n')

  const merged = mergeText(base, outside, mine)
  assert.equal(
    merged,
    ['theorem t (n : Nat) : n = n := by', '  rfl', '  simp', ''].join('\n')
  )
})

test('mergeText handles adjacent-line edits without false conflict', () => {
  const base = 'line1\nline2\nline3\nline4'
  const outside = 'line1\nline2_agent\nline3\nline4'
  const mine = 'line1\nline2\nline3_user\nline4'
  assert.equal(mergeText(base, outside, mine), 'line1\nline2_agent\nline3_user\nline4')
})

test('mockEditorHost: merges non-overlapping concurrent agent write cleanly', async () => {
  const base = [
    'def a : Nat := 1',
    '',
    'def b : Nat := 2'
  ].join('\n')

  const host = mockEditorHost({ text: base })
  const doc = await start()

  // User edits `def b` while an agent edits `def a` before flush
  doc.change(['def a : Nat := 1', '', 'def b : Nat := 20'].join('\n'))
  host.replace(['def a : Nat := 10', '', 'def b : Nat := 2'].join('\n'))
  await host.flush()

  assert.equal(host.text, ['def a : Nat := 10', '', 'def b : Nat := 20'].join('\n'))
  doc.dispose()
  host.dispose()
})

test('mockEditorHost: preserves both sides on overlapping concurrent write', async () => {
  const host = mockEditorHost({ text: 'theorem t : True := by\n  sorry' })
  const doc = await start()

  doc.change('theorem t : True := by\n  exact True.intro')
  host.replace('theorem t : True := by\n  trivial')
  await host.flush()

  assert.equal(
    host.text,
    'theorem t : True := by\n  trivial\n  exact True.intro'
  )
  doc.dispose()
  host.dispose()
})

test('mergeText handles CRLF base/outside with LF mine without duplicating lines', () => {
  const base = ['import Sample.Helper', '', 'def a : Nat := 1', '', 'def b : Nat := 2'].join('\r\n')
  const outside = ['import Sample.Helper', '', 'def a : Nat := 10', '', 'def b : Nat := 2'].join('\r\n')
  const mine = ['import Sample.Helper', '', 'def a : Nat := 1', '', 'def b : Nat := 20'].join('\n')

  const merged = mergeText(base, outside, mine)
  assert.equal(
    merged,
    ['import Sample.Helper', '', 'def a : Nat := 10', '', 'def b : Nat := 20'].join('\r\n')
  )
})

test('unicode-input: completion source refuses edits in read-only EditorState', () => {
  const source = createUnicodeCompletionSource(() => true)
  const roState = EditorState.create({
    doc: '\\alpha',
    extensions: [EditorState.readOnly.of(true)]
  })
  const ctx = new CompletionContext(roState, 6, true)
  assert.equal(source(ctx), null)
})

test('unicode-input: findAbbreviationMatch and expandAbbreviationAtCursor handle symbols and $CURSOR', () => {
  const alpha = findAbbreviationMatch('def f (x : \\alpha)', 17)
  assert.ok(alpha)
  assert.equal(alpha.key, 'alpha')
  assert.equal(alpha.replacement, 'α')
  assert.equal(alpha.from, 11)
  assert.equal(alpha.to, 17)

  const expandedAlpha = expandAbbreviationAtCursor('def f (x : \\alpha', 17, ' ')
  assert.ok(expandedAlpha)
  assert.equal(expandedAlpha.text, 'def f (x : α ')
  assert.equal(expandedAlpha.cursor, 13)

  const angle = expandAbbreviationAtCursor('exact \\<>', 9, ' ')
  assert.ok(angle)
  assert.equal(angle.text, 'exact ⟨⟩')
  assert.equal(angle.cursor, 7) // positioned between ⟨ and ⟩
  assert.equal(angle.match.hasCursorMarker, true)

  const arrow = expandAbbreviationAtCursor('Nat \\to Nat', 7, ' ')
  assert.ok(arrow)
  assert.equal(arrow.text, 'Nat →  Nat')
  assert.equal(arrow.cursor, 6)

  assert.equal(findAbbreviationMatch('plain text', 10), null)
})

test('unicode-input: searchAbbreviations ranks exact match first and limits results', () => {
  const toResults = searchAbbreviations('to', 10)
  assert.ok(toResults.length > 0 && toResults.length <= 10)
  assert.equal(toResults[0].key, 'to')
  assert.equal(toResults[0].replacement, '→')

  const alphaResults = searchAbbreviations('alph', 5)
  assert.ok(alphaResults.some((item) => item.key === 'alpha' && item.replacement === 'α'))
  assert.equal(isAbbreviationPrefix('alph'), true)
  assert.equal(isAbbreviationPrefix('definitely_not_an_abbr_xyz'), false)
})

test('lean-language: parses nested block comments, doc comments, tactics, and Unicode operators', () => {
  const sample = [
    '/-- doc comment /- nested -/ end -/',
    'theorem add_zero (n : Nat) : ∀ x : Nat, n + 0 = n → True := by',
    '  /- outer /- inner -/ still comment -/',
    '  intro _',
    '  trivial'
  ].join('\n')

  const tree = leanStreamLanguage.parser.parse(sample)
  assert.equal(tree.length, sample.length)
  assert.ok(tree.topNode.firstChild !== null)
})
