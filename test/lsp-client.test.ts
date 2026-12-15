import path from 'node:path'
import { assert, describe, mockEditorHost, mockHost, mountWorker, test } from 'orca/testing'
import { StdioLspClient, type LspClientOptions } from '../src/lsp-client'
import type { LeanLocation, LeanPlainGoalResult, LeanSymbolItem, LspRange } from '../src/protocol'

const uri = 'file:///workspace/Sample.lean'
const helperUri = 'file:///workspace/Sample/Helper.lean'
const textDocument = { uri }

function mockClient(callbacks: Pick<LspClientOptions, 'onNotification' | 'onExit'> = {}) {
  const cwd = process.cwd()
  return new StdioLspClient({
    command: process.execPath,
    args: [path.join(cwd, 'test', 'mock-lsp-server.mjs')],
    cwd,
    ...callbacks
  })
}

function open(client: StdioLspClient, uri: string, text: string) {
  client.notify('textDocument/didOpen', {
    textDocument: { uri, version: 1, languageId: 'lean4', text }
  })
}

function at(line: number, character: number) {
  return { textDocument, position: { line, character } }
}

describe('StdioLspClient with the mock Lean server', () => {
  test('round-trips Unicode and correlates concurrent replies received in reverse order', async () => {
    const client = mockClient()
    client.start()
    try {
      const initialization = await client.request('initialize', { capabilities: {} })
      assert.deepEqual(initialization, {
        capabilities: {
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          documentSymbolProvider: true,
          completionProvider: { triggerCharacters: ['.'] },
          textDocumentSync: 1
        }
      })
      client.notify('initialized', {})

      const resolutions: string[] = []
      const first = { text: '∀ α β : Prop, α → β' }
      const second = { text: '⊢ Pair Nat := ⟨1, 2⟩\n'.repeat(4096) }
      const firstRequest = client.request<typeof first>('mock/hold', first).then((value) => {
        resolutions.push('first')
        return value
      })
      const secondRequest = client.request<typeof second>('mock/hold', second).then((value) => {
        resolutions.push('second')
        return value
      })
      client.notify('mock/release')
      assert.deepEqual(await Promise.all([firstRequest, secondRequest]), [first, second])
      assert.deepEqual(resolutions, ['second', 'first'])
    } finally {
      await client.stop()
    }
  })

  test('delivers progress and diagnostics in order for open and change', async () => {
    const notifications: { method: string; params: unknown }[] = []
    const client = mockClient({ onNotification: (method, params) => notifications.push({ method, params }) })
    client.start()
    try {
      open(client, uri, 'def α : Nat := "not_a_nat"')
      client.notify('textDocument/didChange', {
        textDocument: { uri, version: 2 },
        contentChanges: [{ text: 'def β : Nat := ERROR_MARKER' }]
      })
      client.notify('textDocument/didChange', {
        textDocument: { uri, version: 3 },
        contentChanges: [{ text: 'def β : Nat := 42' }]
      })
      // The reply follows all preceding notifications on the same connection.
      await client.request('mock/echo', null)

      const processing = [{
        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
        kind: 1
      }]
      assert.deepEqual(notifications, [1, 2, 3].flatMap((version) => {
        const marker = version === 1 ? '"not_a_nat"' : 'ERROR_MARKER'
        const diagnostics = version === 3 ? [] : [{
          range: { start: { line: 0, character: 15 }, end: { line: 0, character: 15 + marker.length } },
          severity: 1,
          source: 'Lean 4',
          message: `Type mismatch: ${marker} has type String but is expected to have type Nat`
        }]
        const textDocument = { uri, version }
        return [
          { method: '$/lean/fileProgress', params: { textDocument, processing } },
          { method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics } },
          { method: '$/lean/fileProgress', params: { textDocument, processing: [] } }
        ]
      }))
    } finally {
      await client.stop()
    }
  })

  test('rejects a timed-out request and keeps serving requests after its late reply', async () => {
    const client = mockClient()
    client.start()
    try {
      // Establish that the server is ready before timing a held request.
      await client.request('mock/echo', 'ready')
      await assert.rejects(client.request('mock/hold', 'late', 30), /timed out.*mock\/hold/)
      client.notify('mock/release')
      assert.equal(await client.request('mock/echo', 'still running'), 'still running')
      assert.equal(client.isRunning, true)
    } finally {
      await client.stop()
    }
  })

  test('stop completes shutdown and reaps the child process', async () => {
    const exits: [number | null, NodeJS.Signals | null][] = []
    const client = mockClient({ onExit: (code, signal) => exits.push([code, signal]) })
    client.start()
    const pid = client.pid
    try {
      assert.ok(pid)
      await client.request('mock/echo', 'ready')
      assert.equal(process.kill(pid, 0), true)
    } finally {
      await client.stop()
    }
    assert.deepEqual(exits, [[0, null]])
    assert.equal(client.isRunning, false)
    assert.throws(() => process.kill(pid, 0), (error) => (error as NodeJS.ErrnoException).code === 'ESRCH')
  })

  test('serves Lean language requests against the open document set', async () => {
    const client = mockClient()
    client.start()
    try {
      open(client, helperUri, 'theorem Pair.swap_swap : True := by trivial')
      open(client, uri, [
        'structure Pair (α : Type) where',
        '  fst : α',
        '  snd : α',
        'def pair : Pair Nat := ⟨1, 2⟩',
        'lemma example : True := Pair.swap_swap',
        'def copy := pair'
      ].join('\n'))

      const hover = await client.request<{ contents: { value: string }; range: LspRange }>(
        'textDocument/hover', at(0, 16)
      )
      assert.equal(hover.contents.value, '```lean\nα : Type\n```')
      assert.equal(hover.range.start.character, 16)

      const locations = await Promise.all([
        client.request<LeanLocation[]>('textDocument/definition', at(5, 12)),
        client.request<LeanLocation[]>('textDocument/definition', at(4, 25)),
        client.request<LeanLocation[]>('textDocument/definition', at(3, 16))
      ])
      assert.deepEqual(locations.map((matches) => matches.map((match) => match.uri)), [
        [uri], [helperUri], ['file:///external/Init/Prelude.lean']
      ])
      assert.equal(locations[1][0].range.start.character, 8)

      const references = await client.request<LeanLocation[]>('textDocument/references', {
        ...at(4, 25), context: { includeDeclaration: true }
      })
      assert.deepEqual(references.map((match) => match.uri), [helperUri, uri])

      const symbols = await client.request<LeanSymbolItem[]>('textDocument/documentSymbol', { textDocument })
      assert.deepEqual(symbols.map((symbol) => symbol.name), ['Pair', 'pair', 'example', 'copy'])
      assert.deepEqual(symbols[0].children?.map((symbol) => symbol.name), ['fst', 'snd'])

      const completions = await client.request<{ label: string }[]>('textDocument/completion', at(3, 16))
      assert.ok(completions.some(({ label }) => label === 'Nat.succ'))

      const goal = await client.request<LeanPlainGoalResult>('$/lean/plainGoal', at(4, 25))
      assert.match(goal.goals[0], /hP : P\n.*\n⊢ P/)
      const termGoal = await client.request<{ goal: string }>('$/lean/plainTermGoal', at(3, 24))
      assert.equal(termGoal.goal, '⊢ Pair Nat')

      client.notify('textDocument/didClose', { textDocument: { uri: helperUri } })
      assert.deepEqual(await client.request('textDocument/definition', at(4, 25)), [])
    } finally {
      await client.stop()
    }
  })

  test('connects and calls Lean widget procedures over RPC', async () => {
    const client = mockClient()
    client.start()
    try {
      open(client, uri, 'theorem imp_self : ∀ P : Prop, P → P := by intro P hP; exact hP')
      const { sessionId } = await client.request<{ sessionId: number }>('$/lean/rpc/connect', { uri })
      const position = at(0, 42)
      const call = (method: string) => client.request('$/lean/rpc/call', {
        ...position, sessionId, method, params: position
      })

      const goals = await call('Lean.Widget.getInteractiveGoals') as {
        goals: { goalPrefix: string; type: { text: string } }[]
      }
      assert.equal(goals.goals[0].goalPrefix, '⊢ ')
      assert.equal(goals.goals[0].type.text, 'P')
      const term = await call('Lean.Widget.getInteractiveTermGoal') as { type: { text: string } }
      assert.equal(term.type.text, 'Pair Nat')
      const widgetList = await call('Lean.Widget.getWidgets') as { widgets: { id: string }[] }
      assert.equal(widgetList.widgets[0].id, 'MockWidget')

      client.notify('textDocument/didClose', { textDocument })
      await assert.rejects(call('Lean.Widget.getInteractiveGoals'), /needs reconnect/)
    } finally {
      await client.stop()
    }
  })
})
