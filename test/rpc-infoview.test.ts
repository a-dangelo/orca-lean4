import { createHook } from 'node:async_hooks'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { assert, describe, test } from 'orca/testing'
import { StdioLspClient } from '../src/lsp-client'
import type { LeanDiagnostic } from '../src/protocol'
import { LeanRpcSessionManager, renderTaggedText } from '../src/rpc-client'

const uri = 'file:///Sample.lean'
const position = { line: 4, character: 2 }
const diagnostic: LeanDiagnostic = {
  severity: 'warning',
  message: 'A warning across these lines',
  range: { start: { line: 3, character: 8 }, end: { line: 4, character: 1 } }
}
const message = { severity: diagnostic.severity, text: diagnostic.message, pos: diagnostic.range.start }
const connectMethod = '$/lean/rpc/connect'
const callMethod = '$/lean/rpc/call'
const rpcMethods = ['Lean.Widget.getInteractiveGoals', 'Lean.Widget.getInteractiveTermGoal', 'Lean.Widget.getWidgets']

describe('Lean RPC InfoView', () => {
  test('renders nested Lean TaggedText in source order', () => {
    assert.equal(renderTaggedText({
      append: [
        { text: '∀ ' },
        { tag: [{ info: { p: '1' } }, { append: [
          { tag: [null, { text: 'α' }] },
          { text: ' : Type' }
        ] }] },
        { text: ', α → α' }
      ]
    }), '∀ α : Type, α → α')
  })

  test('shares one mock server session and normalizes goals, widgets and cursor messages', async () => {
    const client = new StdioLspClient({
      command: process.execPath, args: ['test/mock-lsp-server.mjs'], cwd: process.cwd()
    })
    const manager = new LeanRpcSessionManager()
    const requests: { method: string; params: unknown }[] = []
    const trackedClient = {
      request(method: string, params: unknown) {
        requests.push({ method, params })
        return client.request(method, params)
      },
      notify: client.notify.bind(client)
    }

    client.start()
    try {
      const diagnostics = [diagnostic, {
        ...diagnostic,
        range: { start: { line: 3, character: 2 }, end: { line: 4, character: 0 } }
      }]
      const load = () => manager.getRpcInfo(trackedClient, uri, position, diagnostics, null, null)
      const [first, second] = await Promise.all([load(), load()])
      assert.deepEqual(first, second)
      assert.equal(first.connected, true)
      assert.equal(first.sessionId, '1')
      assert.deepEqual(first.goals, [{
        goalPrefix: '⊢ ',
        hyps: [{ names: ['P', 'Q'], type: 'Prop' }, { names: ['hP'], type: 'P' }, { names: ['_hQ'], type: 'Q' }],
        type: 'P'
      }])
      assert.equal(first.termGoal, 'P Q : Prop\nhP : P\n_hQ : Q\n⊢ Pair Nat')
      assert.deepEqual(first.widgets, [{ id: 'MockWidget', name: 'Mock Lean widget', text: 'Mock widget' }])
      assert.deepEqual(first.messages, [message])
      assert.deepEqual(requests.filter(({ method }) => method === connectMethod), [
        { method: connectMethod, params: { uri } }
      ])
      const textDocument = { uri }
      const calls = rpcMethods.map((method, index) => ({
        method: callMethod,
        params: {
          sessionId: 1, textDocument, position, method,
          params: index === 2 ? position : { textDocument, position }
        }
      }))
      assert.deepEqual(requests.filter(({ method }) => method === callMethod), [...calls, ...calls])
      manager.releaseUri(uri)
      assert.equal((await load()).sessionId, '2')
      manager.invalidateClient(trackedClient)
      assert.equal((await load()).sessionId, '3')
    } finally {
      manager.disposeAll()
      await client.stop()
    }
  })

  test('shares one reconnect after concurrent expiry errors and handles goal metadata', async () => {
    const manager = new LeanRpcSessionManager()
    let connects = 0
    const sessions: string[] = []
    const client = {
      async request(method: string, params: unknown) {
        if (method === connectMethod) return { sessionId: String(++connects) }
        assert.equal(method, callMethod)
        const call = params as { method: string; sessionId: string }
        sessions.push(call.sessionId)
        if (call.sessionId === '1') throw { code: -32900, message: 'Outdated' }
        if (call.method !== rpcMethods[0]) return null
        return {
          goals: [{
            userName: 'left',
            hyps: [
              { names: ['h✝¹'], type: { text: 'P' } },
              { names: ['inst'], type: { text: 'Inhabited Nat' }, isInstance: true },
              { names: ['n'], type: { text: 'Nat' }, val: { text: '2' }, isInaccessible: true }
            ],
            type: { text: 'P' }
          }]
        }
      },
      notify() {}
    }
    try {
      const load = () => manager.getRpcInfo(client, uri, position, [], null, null)
      const [first, second] = await Promise.all([load(), load()])
      assert.equal(connects, 2)
      assert.deepEqual(sessions, [...Array(6).fill('1'), ...Array(6).fill('2')])
      assert.equal(first.connected, true)
      assert.equal(first.sessionId, '2')
      assert.equal('termGoal' in first, false)
      assert.deepEqual(first, second)
      assert.deepEqual(first.goals, [{
        userName: 'left', goalPrefix: '⊢ ', type: 'P',
        hyps: [
          { names: ['h✝¹'], type: 'P', isInaccessible: true },
          { names: ['inst'], type: 'Inhabited Nat', isInstance: true },
          { names: ['n'], type: 'Nat', value: '2', isInaccessible: true }
        ]
      }])
    } finally {
      manager.disposeAll()
    }
  })

  test('returns plain goals and diagnostics when RPC connect is unsupported or reconnect fails', async () => {
    const manager = new LeanRpcSessionManager()
    const plainGoal = { rendered: '⊢ P', goals: ['⊢ P'] }
    const termGoal = { goal: '⊢ Nat' }
    for (const connectSupported of [false, true]) {
      let connects = 0
      const client = {
        async request(method: string) {
          if (method === connectMethod) {
            connects++
            if (connectSupported) return { sessionId: String(connects) }
            throw { code: -32601, message: 'Method not found' }
          }
          throw new Error('RPC session needs reconnect')
        },
        notify() {}
      }
      try {
        assert.deepEqual(await manager.getRpcInfo(client, uri, position, [diagnostic], plainGoal, termGoal), {
          connected: false, goals: [], widgets: [], messages: [message],
          fallbackPlainGoal: plainGoal, fallbackTermGoal: termGoal
        })
        assert.equal(connects, connectSupported ? 2 : 1)
      } finally {
        manager.disposeAll()
      }
    }
  })

  test('discards a pending connection when its URI is released', async () => {
    const manager = new LeanRpcSessionManager()
    let resolve!: (session: { sessionId: string }) => void
    const pending = new Promise<{ sessionId: string }>((done) => { resolve = done })
    const requests: string[] = []
    const client = {
      request(method: string) {
        requests.push(method)
        return pending
      },
      notify() {}
    }
    try {
      const loading = manager.getRpcInfo(client, uri, position, [], null, null)
      await nextTurn()
      manager.releaseUri(uri)
      resolve({ sessionId: 'stale' })
      assert.equal((await loading).connected, false)
      assert.deepEqual(requests, [connectMethod])
    } finally {
      manager.disposeAll()
    }
  })

  test('gets real Lean 4.35.0 RPC goals and cleans up the server and timers', async () => {
    const fixture = path.resolve('test', 'fixtures', 'lean-sample')
    const tmp = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'orca-lean4-rpc-'))
    const manager = new LeanRpcSessionManager()
    let stderr = ''
    let pid: number | undefined
    const client = new StdioLspClient({
      command: 'lake', args: ['env', 'lean', '--server'], cwd: tmp,
      onStderr: (chunk) => { stderr += chunk }
    })
    const timers = new Map<number, NodeJS.Timeout>()
    const hook = createHook({
      init(id, type, _triggerId, resource) {
        if (type === 'Timeout') timers.set(id, resource as NodeJS.Timeout)
      },
      destroy(id) { timers.delete(id) }
    })

    try {
      cpSync(fixture, tmp, { recursive: true })
      const build = spawnSync('lake', ['build'], { cwd: tmp, encoding: 'utf8', timeout: 60_000 })
      assert.equal(build.status, 0, `lake build failed: ${build.error ?? ''}\n${build.stdout}\n${build.stderr}`)

      hook.enable()
      client.start()
      pid = client.pid
      assert.ok(pid, 'Expected a Lean server PID')
      await client.request('initialize', { processId: process.pid, rootUri: pathToFileURL(tmp).href, capabilities: {} })
      client.notify('initialized', {})

      const sample = path.join(tmp, 'Sample.lean')
      const sampleUri = pathToFileURL(sample).href
      const text = readFileSync(sample, 'utf8')
      const lines = text.split('\n')
      client.notify('textDocument/didOpen', {
        textDocument: { uri: sampleUri, version: 1, languageId: 'lean4', text },
        dependencyBuildMode: 'never'
      })
      await client.request('textDocument/waitForDiagnostics', { uri: sampleUri, version: 1 })

      const tacticLine = lines.findIndex((line) => line.includes('exact hP'))
      assert.ok(tacticLine >= 0)
      // Lean reports the pre-tactic state at the start of the tactic token.
      const tactic = await manager.getRpcInfo(client, sampleUri, {
        line: tacticLine, character: lines[tacticLine].indexOf('exact')
      }, [], null, null)
      assert.equal(tactic.connected, true)
      assert.ok(tactic.sessionId)
      assert.ok(tactic.goals.some(({ type, hyps }) => {
        const names = hyps.flatMap((hyp) => hyp.names)
        return type === 'P' && ['P', 'Q', 'hP'].every((name) => names.includes(name))
      }), `Expected hypotheses P, Q, hP and target P, got ${JSON.stringify(tactic.goals)}`)

      const termLine = lines.findIndex((line) => line.includes('def swapped'))
      assert.ok(termLine >= 0)
      const term = await manager.getRpcInfo(client, sampleUri, {
        line: termLine, character: lines[termLine].indexOf('examplePair.swap') + 1
      }, [], null, null)
      assert.equal(term.connected, true)
      assert.equal(term.sessionId, tactic.sessionId)
      assert.match(term.termGoal ?? '', /Pair\s+Nat/)

      await nextTurn()
      assert.equal(timers.size, 1, 'Expected one active keepAlive timer')
      assert.equal([...timers.values()][0].hasRef(), false, 'keepAlive must allow Node to exit')
    } catch (error) {
      if (stderr) throw new Error(`Lean server stderr:\n${stderr}`, { cause: error })
      throw error
    } finally {
      manager.disposeAll()
      try {
        await client.stop()
        await nextTurn()
        assert.equal(timers.size, 0, 'RPC and LSP must leave no active timers')
      } finally {
        hook.disable()
        try {
          if (pid) await assertProcessGroupGone(pid)
        } finally {
          rmSync(tmp, { recursive: true, force: true })
        }
      }
    }
  })
})

async function assertProcessGroupGone(pid: number): Promise<void> {
  // The detached server's process group also covers its file workers on POSIX.
  const targets = process.platform === 'win32' ? [pid] : [pid, -pid]
  for (const target of targets) {
    const deadline = Date.now() + 2000
    while (true) {
      try {
        process.kill(target, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') break
        throw error
      }
      assert.ok(Date.now() < deadline, `Lean process or process group ${target} survived stop()`)
      await delay(25)
    }
  }
}
