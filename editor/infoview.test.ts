import { assert, test } from 'orca/testing'
import type { LeanDiagnostic, LeanRpcInfoResult, LeanRpcMessage } from '../src/protocol'
import { computeNextContextLines, formatExternalLocation } from './external-peek'
import {
  extractWidgetPreview,
  filterMessagesAtLine,
  formatCursorPosition,
  formatGoalSummary,
  shouldPauseRefresh
} from './infoview'

test('formatGoalSummary handles null, RPC goals, fallback plain goals, term goals, and empty states', () => {
  assert.equal(formatGoalSummary(null), 'No tactic goal')

  const singleRpcGoal: LeanRpcInfoResult = {
    connected: true,
    sessionId: 'sess-1',
    goals: [
      {
        userName: 'zero',
        goalPrefix: '⊢',
        hyps: [{ names: ['n'], type: 'Nat' }],
        type: '0 + n = n'
      }
    ],
    messages: [],
    widgets: []
  }
  assert.equal(formatGoalSummary(singleRpcGoal), '1 goal')

  const multiRpcGoals: LeanRpcInfoResult = {
    ...singleRpcGoal,
    goals: [
      singleRpcGoal.goals[0],
      {
        userName: 'succ',
        goalPrefix: '⊢',
        hyps: [{ names: ['n', 'ih'], type: 'Nat' }],
        type: 'n + 1 = 1 + n'
      }
    ]
  }
  assert.equal(formatGoalSummary(multiRpcGoals), '2 goals')

  const fallbackPlain: LeanRpcInfoResult = {
    connected: false,
    goals: [],
    messages: [],
    widgets: [],
    fallbackPlainGoal: {
      rendered: '⊢ True\n\n⊢ Nat',
      goals: ['⊢ True', '⊢ Nat']
    }
  }
  assert.equal(formatGoalSummary(fallbackPlain), '2 goals')

  const fallbackAccomplished: LeanRpcInfoResult = {
    connected: false,
    goals: [],
    messages: [],
    widgets: [],
    fallbackPlainGoal: {
      rendered: 'no goals',
      goals: []
    }
  }
  assert.equal(formatGoalSummary(fallbackAccomplished), 'Goals accomplished')

  const rpcTermGoal: LeanRpcInfoResult = {
    connected: true,
    goals: [],
    termGoal: 'Nat → Nat',
    messages: [],
    widgets: []
  }
  assert.equal(formatGoalSummary(rpcTermGoal), 'Expected type')

  const fallbackTermGoal: LeanRpcInfoResult = {
    connected: false,
    goals: [],
    messages: [],
    widgets: [],
    fallbackTermGoal: { goal: '⊢ List Nat' }
  }
  assert.equal(formatGoalSummary(fallbackTermGoal), 'Expected type')

  const connectedNoGoals: LeanRpcInfoResult = {
    connected: true,
    goals: [],
    messages: [],
    widgets: []
  }
  assert.equal(formatGoalSummary(connectedNoGoals), 'No goals')

  const disconnectedEmpty: LeanRpcInfoResult = {
    connected: false,
    goals: [],
    messages: [],
    widgets: []
  }
  assert.equal(formatGoalSummary(disconnectedEmpty), 'No tactic goal')
})

test('filterMessagesAtLine filters by line, deduplicates RPC + diagnostics, preserves positions, and sorts by severity', () => {
  const diagnostics: LeanDiagnostic[] = [
    {
      range: { start: { line: 4, character: 2 }, end: { line: 4, character: 8 } },
      severity: 'warning',
      message: 'declaration uses sorry'
    },
    {
      range: { start: { line: 3, character: 0 }, end: { line: 5, character: 4 } },
      severity: 'error',
      message: 'type mismatch\n  expected Nat'
    },
    {
      range: { start: { line: 10, character: 0 }, end: { line: 10, character: 5 } },
      severity: 'error',
      message: 'far away error'
    },
    {
      range: { start: { line: 4, character: 0 }, end: { line: 4, character: 3 } },
      severity: 'info',
      message: 'Nat : Type'
    }
  ]

  const rpcMessages: LeanRpcMessage[] = [
    // Duplicate of diagnostic at line 4, without pos — should dedup and adopt diagnostic pos
    { severity: 'warning', text: 'declaration uses sorry  ' },
    // Cursor-scoped RPC hint without pos
    { severity: 'hint', text: 'Try `omega`' },
    // RPC message on another line — should be excluded
    { severity: 'error', text: 'other line error', pos: { line: 9, character: 1 } },
    // Empty/whitespace message — should be skipped
    { severity: 'info', text: '   \n  ' }
  ]

  const atLine4 = filterMessagesAtLine(diagnostics, rpcMessages, 4)

  assert.equal(atLine4.length, 4)
  assert.deepEqual(
    atLine4.map((m) => m.severity),
    ['error', 'warning', 'info', 'hint']
  )
  assert.equal(atLine4[0].text, 'type mismatch\n  expected Nat')
  assert.deepEqual(atLine4[0].pos, { line: 3, character: 0 })

  assert.equal(atLine4[1].text, 'declaration uses sorry')
  assert.deepEqual(atLine4[1].pos, { line: 4, character: 2 })

  assert.equal(atLine4[2].text, 'Nat : Type')
  assert.equal(atLine4[3].text, 'Try `omega`')
  assert.equal(atLine4[3].pos, undefined)
})

test('shouldPauseRefresh pauses only when InfoView is pinned', () => {
  assert.equal(shouldPauseRefresh(true), true)
  assert.equal(shouldPauseRefresh(false), false)
})

test('extractWidgetPreview and formatCursorPosition render safe plain previews and 1-based positions', () => {
  assert.equal(
    extractWidgetPreview({
      id: 'w1',
      name: 'GoalWidget',
      text: 'Goal preview text',
      html: '<b>Ignored when text exists</b>'
    }),
    'Goal preview text'
  )

  assert.equal(
    extractWidgetPreview({
      id: 'w2',
      name: 'HtmlWidget',
      html: '<div><span>Proof</span> <code>rfl</code></div>'
    }),
    'Proof rfl'
  )

  assert.equal(
    extractWidgetPreview({ id: 'w3', name: 'EmptyWidget' }),
    'Interactive widget available'
  )

  assert.equal(formatCursorPosition({ line: 0, character: 0 }), 'Ln 1, Col 1')
  assert.equal(formatCursorPosition({ line: 41, character: 7 }), 'Ln 42, Col 8')
})

test('external-peek helpers compute expanded context windows and format 1-based locations', () => {
  assert.equal(computeNextContextLines(12), 80)
  assert.equal(computeNextContextLines(40), 80)
  assert.equal(computeNextContextLines(80), 160)
  assert.equal(computeNextContextLines(160), 320)
  assert.equal(computeNextContextLines(320), 640)
  assert.equal(computeNextContextLines(640), 640)

  assert.equal(formatExternalLocation(0, 0), 'Ln 1:Col 1')
  assert.equal(formatExternalLocation(199, 14), 'Ln 200:Col 15')
})
