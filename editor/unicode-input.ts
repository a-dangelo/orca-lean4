import {
  acceptCompletion,
  autocompletion,
  completionStatus,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource
} from '@codemirror/autocomplete'
import { Prec, type Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import abbreviationsJson from './abbreviations.json' with { type: 'json' }

export const ABBREVIATIONS: Readonly<Record<string, string>> = abbreviationsJson

const CURSOR_MARKER = '$CURSOR'
const DELIMITER_CHARS = new Set([' ', '(', ')', ',', ':', ';'])

export interface ParsedAbbreviationValue {
  replacement: string
  cursorOffset: number
  hasCursorMarker: boolean
}

export interface AbbreviationMatch extends ParsedAbbreviationValue {
  from: number
  to: number
  key: string
  rawValue: string
}

export interface AbbreviationExpansion {
  text: string
  cursor: number
  match: AbbreviationMatch
}

export interface AbbreviationSearchItem extends ParsedAbbreviationValue {
  key: string
  rawValue: string
}

const ALL_ENTRIES: AbbreviationSearchItem[] = []
const PREFIX_SET = new Set<string>()
let MAX_KEY_LENGTH = 1

export function parseAbbreviationValue(rawValue: string): ParsedAbbreviationValue {
  const markerIndex = rawValue.indexOf(CURSOR_MARKER)
  if (markerIndex === -1) {
    return {
      replacement: rawValue,
      cursorOffset: rawValue.length,
      hasCursorMarker: false
    }
  }
  const replacement = rawValue.slice(0, markerIndex) + rawValue.slice(markerIndex + CURSOR_MARKER.length)
  return {
    replacement,
    cursorOffset: markerIndex,
    hasCursorMarker: true
  }
}

for (const [key, rawValue] of Object.entries(ABBREVIATIONS)) {
  if (key.length > MAX_KEY_LENGTH) {
    MAX_KEY_LENGTH = key.length
  }
  const parsed = parseAbbreviationValue(rawValue)
  ALL_ENTRIES.push({ key, rawValue, ...parsed })
  for (let i = 1; i <= key.length; i++) {
    PREFIX_SET.add(key.slice(0, i))
  }
}

ALL_ENTRIES.sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key))

const POPULAR_KEYS = [
  'alpha',
  'beta',
  'gamma',
  'to',
  'forall',
  'exists',
  'lam',
  'le',
  'ge',
  'ne',
  'and',
  'or',
  'not',
  'iff',
  '<>',
  'in',
  'sub',
  'nat',
  'int',
  'real',
  'times',
  'comp',
  'vdash',
  'inv'
]

const POPULAR_ENTRIES: AbbreviationSearchItem[] = POPULAR_KEYS.filter((key) =>
  Object.prototype.hasOwnProperty.call(ABBREVIATIONS, key)
).map((key) => ({
  key,
  rawValue: ABBREVIATIONS[key],
  ...parseAbbreviationValue(ABBREVIATIONS[key])
}))

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

/**
 * Returns true if any abbreviation key starts with `prefix`.
 */
export function isAbbreviationPrefix(prefix: string): boolean {
  return prefix.length > 0 && PREFIX_SET.has(prefix)
}

/**
 * Finds the active `\prefix` token ending at `cursor` (even if incomplete).
 */
export function findBackslashPrefix(
  text: string,
  cursor: number
): { from: number; to: number; prefix: string } | null {
  const pos = Math.max(0, Math.min(cursor, text.length))
  if (pos === 0) return null

  // Handle `\\` (escaped literal backslash abbreviation)
  if (pos >= 2 && text[pos - 1] === '\\' && text[pos - 2] === '\\') {
    return { from: pos - 2, to: pos, prefix: '\\' }
  }

  const minIdx = Math.max(0, pos - MAX_KEY_LENGTH - 1)
  for (let i = pos - 1; i >= minIdx; i--) {
    const ch = text[i]
    if (ch === '\\') {
      return { from: i, to: pos, prefix: text.slice(i + 1, pos) }
    }
    if (isWhitespace(ch)) {
      return null
    }
  }
  return null
}

/**
 * Finds an exact Lean backslash abbreviation immediately preceding `cursor`.
 */
export function findAbbreviationMatch(text: string, cursor: number): AbbreviationMatch | null {
  const found = findBackslashPrefix(text, cursor)
  if (!found || found.prefix.length === 0) {
    return null
  }
  if (!Object.prototype.hasOwnProperty.call(ABBREVIATIONS, found.prefix)) {
    return null
  }
  const rawValue = ABBREVIATIONS[found.prefix]
  const parsed = parseAbbreviationValue(rawValue)
  return {
    from: found.from,
    to: found.to,
    key: found.prefix,
    rawValue,
    ...parsed
  }
}

/**
 * Expands an exact Lean backslash abbreviation ending at `cursor`, optionally appending
 * `trailingText` (e.g. a space or delimiter) when the abbreviation has no `$CURSOR` marker.
 */
export function expandAbbreviationAtCursor(
  text: string,
  cursor: number,
  trailingText = ''
): AbbreviationExpansion | null {
  const match = findAbbreviationMatch(text, cursor)
  if (!match) return null

  const insertTrailing = match.hasCursorMarker && trailingText === ' ' ? '' : trailingText
  const inserted = match.replacement + insertTrailing
  const nextText = text.slice(0, match.from) + inserted + text.slice(match.to)
  const nextCursor = match.hasCursorMarker
    ? match.from + match.cursorOffset
    : match.from + inserted.length

  return {
    text: nextText,
    cursor: nextCursor,
    match
  }
}

/**
 * Searches Lean Unicode abbreviations matching `prefix` (exact match first, then prefix matches).
 */
export function searchAbbreviations(prefix: string, limit = 30): AbbreviationSearchItem[] {
  if (limit <= 0) return []
  if (prefix.length === 0) {
    return POPULAR_ENTRIES.slice(0, limit)
  }

  const exact: AbbreviationSearchItem[] = []
  const casePrefix: AbbreviationSearchItem[] = []
  const foldPrefix: AbbreviationSearchItem[] = []
  const lower = prefix.toLowerCase()

  for (const entry of ALL_ENTRIES) {
    if (entry.key === prefix) {
      exact.push(entry)
    } else if (entry.key.startsWith(prefix)) {
      casePrefix.push(entry)
    } else if (entry.key.toLowerCase().startsWith(lower)) {
      foldPrefix.push(entry)
    }
  }

  return [...exact, ...casePrefix, ...foldPrefix].slice(0, limit)
}

function applyAbbreviationCompletion(
  item: AbbreviationSearchItem
): Completion['apply'] {
  return (view, _completion, from, to) => {
    view.dispatch({
      changes: { from, to, insert: item.replacement },
      selection: { anchor: from + item.cursorOffset },
      userEvent: 'input.complete'
    })
  }
}

/**
 * CodeMirror 6 CompletionSource for Lean `\abbreviation` Unicode input.
 */
export function createUnicodeCompletionSource(isEnabled: () => boolean): CompletionSource {
  return (context: CompletionContext): CompletionResult | null => {
    if (!isEnabled() || context.state.readOnly) return null

    const line = context.state.doc.lineAt(context.pos)
    const offsetInLine = context.pos - line.from
    const found = findBackslashPrefix(line.text, offsetInLine)
    if (!found) return null

    if (found.prefix.length === 0 && !context.explicit) {
      return null
    }

    const matches = searchAbbreviations(found.prefix, 40)
    if (matches.length === 0) return null

    const from = line.from + found.from
    const to = line.from + found.to

    const options: Completion[] = matches.map((item, idx) => ({
      label: `\\${item.key}`,
      displayLabel: `\\${item.key}`,
      detail: item.replacement,
      type: 'constant',
      boost: item.key === found.prefix ? 99 : Math.max(0, 50 - idx),
      apply: applyAbbreviationCompletion(item)
    }))

    return {
      from,
      to,
      options,
      filter: false
    }
  }
}

export function createLeanAutocompletion(isUnicodeEnabled: () => boolean, lspSource: CompletionSource): Extension {
  return autocompletion({
    override: [createUnicodeCompletionSource(isUnicodeEnabled), lspSource],
    activateOnTyping: true,
    // An immediate Tab after the menu appears must accept before indentWithTab runs.
    interactionDelay: 0
  })
}

function expandInView(view: EditorView, trailingText: string): boolean {
  if (view.state.readOnly) return false
  const selection = view.state.selection.main
  if (!selection.empty) return false

  const line = view.state.doc.lineAt(selection.head)
  const offsetInLine = selection.head - line.from
  const match = findAbbreviationMatch(line.text, offsetInLine)
  if (!match) return false

  const insertTrailing = match.hasCursorMarker && trailingText === ' ' ? '' : trailingText
  const inserted = match.replacement + insertTrailing
  const absFrom = line.from + match.from
  const absTo = line.from + match.to
  const nextAnchor = match.hasCursorMarker
    ? absFrom + match.cursorOffset
    : absFrom + inserted.length

  view.dispatch({
    changes: { from: absFrom, to: absTo, insert: inserted },
    selection: { anchor: nextAnchor },
    userEvent: 'input.type'
  })
  return true
}

/**
 * CodeMirror 6 extension that auto-expands exact Lean `\abbr` sequences on Space, Tab, Enter,
 * or punctuation delimiters `(`, `)`, `,`, `:`, `;` when `isEnabled()` returns true.
 */
export function createUnicodeInputExtension(isEnabled: () => boolean): Extension {
  const inputHandler = EditorView.inputHandler.of((view, from, to, text) => {
    if (view.state.readOnly || !isEnabled() || from !== to || text.length !== 1 || !DELIMITER_CHARS.has(text)) {
      return false
    }

    const line = view.state.doc.lineAt(from)
    const offsetInLine = from - line.from
    const match = findAbbreviationMatch(line.text, offsetInLine)
    if (!match) return false

    // Do not interrupt multi-character abbreviations like `\:=` or `\^()` when typing punctuation.
    if (text !== ' ' && isAbbreviationPrefix(match.key + text)) {
      return false
    }

    return expandInView(view, text)
  })

  const expandKeymap = Prec.high(
    keymap.of([
      {
        key: 'Tab',
        run(view) {
          if (view.state.readOnly) return false
          if (acceptCompletion(view)) return true
          return isEnabled() && expandInView(view, '')
        }
      },
      {
        key: 'Enter',
        run(view) {
          if (view.state.readOnly || !isEnabled()) return false
          if (completionStatus(view.state) === 'active') return false

          const selection = view.state.selection.main
          if (!selection.empty) return false

          const line = view.state.doc.lineAt(selection.head)
          const match = findAbbreviationMatch(line.text, selection.head - line.from)
          if (!match) return false

          expandInView(view, '')
          // When `$CURSOR` positioned inside brackets (e.g. `\<>` -> `⟨|⟩`), consume Enter;
          // otherwise return false so CodeMirror inserts the newline with proper indentation.
          return match.hasCursorMarker
        }
      }
    ])
  )

  return [inputHandler, expandKeymap]
}
