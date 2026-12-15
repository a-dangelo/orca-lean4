import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import { BeamManager, CliBeamTransport, type BeamReply, type BeamTransport } from '../src/beam-client'

const file = 'Sample.lean'
const range = { start: { line: 12, character: 2 }, end: { line: 12, character: 7 } }
const update: BeamReply = { ok: true, result: { version: 3 } }
const goal = { goal_prefix: '⊢', hyps: [{ names: ['hP'], type: 'P' }], target: 'P' }

class MockTransport implements BeamTransport {
  available = true
  starts: { root: string; sessionRoot: string }[] = []
  stops: { root: string; sessionRoot: string }[] = []
  commands: { args: string[]; stdin?: string }[] = []
  private readonly replies: BeamReply[]

  constructor(replies: BeamReply[] = []) {
    this.replies = replies
  }

  isAvailable() { return this.available }

  async startServe(root: string, sessionRoot: string) {
    this.starts.push({ root, sessionRoot })
  }

  async exec(_root: string, _sessionRoot: string, args: string[], options?: { stdin?: string }) {
    this.commands.push({ args, stdin: options?.stdin })
    const reply = this.replies.shift()
    if (!reply) throw new Error(`Unexpected Beam command: ${args.join(' ')}`)
    return reply
  }

  async stop(root: string, sessionRoot: string) {
    this.stops.push({ root, sessionRoot })
  }
}

describe('BeamManager', () => {
  test('reports an unavailable CLI without creating a session', async () => {
    const transport = new MockTransport()
    transport.available = false
    const manager = new BeamManager(transport)
    const result = await manager.probe('.', file, { action: 'goals' })
    assert.equal(result.ok, false)
    assert.equal(result.available, false)
    assert.equal(result.action, 'goals')
    assert.match(result.summary, /unavailable/)
    assert.deepEqual(transport.starts, [])
    assert.deepEqual(transport.commands, [])
  })

  test('updates before every action and formats goals, hover, tactics, and checkpoint readiness', async () => {
    const warning = { range, severity: 2, message: 'A warning' }
    const transport = new MockTransport([
      update, { ok: true, result: { goals: [goal] } },
      update, { ok: true, result: { contents: { value: 'examplePair : Pair Nat' } } },
      update, { ok: true, result: { success: true, messages: [], proof_state: { goals: [] } } },
      update, { ok: true, result: {
        version: 4, diagnostics: [warning], readiness: {
          save_ready: false,
          blocking_diagnostics: [{ range, severity: 1, message: 'An error' }],
          blocking_messages: ['An error', 'Missing checkpoint dependency']
        }
      } },
      update, { ok: true, result: { readiness: { save_ready: true } } },
      update, { ok: true, result: {} }
    ])
    const manager = new BeamManager(transport)
    const probe = (input: Parameters<BeamManager['probe']>[2]) => manager.probe('.', file, input)
    const position = { line: 12, character: 2 }
    const tactic = 'first\n  | exact hP\n  | assumption\n'
    try {
      const goals = await probe({ action: 'goals', position: 'after', ...position })
      assert.equal(goals.ok, true, goals.summary)
      assert.equal(goals.available, true)
      assert.equal(goals.version, 3)
      assert.deepEqual(goals.goals, ['hP : P\n⊢ P'])

      const hover = await probe({ action: 'hover', ...position })
      assert.equal(hover.ok, true, hover.summary)
      assert.match(hover.summary, /Pair Nat/)

      const ran = await probe({ action: 'run-at', tactic, ...position })
      assert.equal(ran.ok, true, ran.summary)
      assert.deepEqual(ran.goals, [])

      const blocked = await probe({ action: 'sync' })
      assert.equal(blocked.ok, true, blocked.summary)
      assert.equal(blocked.version, 4)
      assert.equal(blocked.saveReady, false)
      assert.deepEqual(blocked.diagnostics?.map(({ message, severity }) => [message, severity]), [
        ['A warning', 'warning'], ['An error', 'error'], ['Missing checkpoint dependency', 'error']
      ])
      assert.deepEqual(blocked.diagnostics?.[1].range, range)

      const synced = await probe({ action: 'sync' })
      assert.equal(synced.ok, true, synced.summary)
      assert.equal(synced.saveReady, true)

      const saved = await probe({ action: 'save' })
      assert.equal(saved.ok, true, saved.summary)
      assert.match(saved.summary, /checkpoint saved/)

      assert.deepEqual(transport.commands.map(({ args }) => args), [
        ['update', file], ['goals', 'after', file, '3', '12', '2'],
        ['update', file], ['hover', file, '3', '12', '2'],
        ['update', file], ['run-at', file, '3', '12', '2', '--stdin'],
        ['update', file], ['sync', file],
        ['update', file], ['sync', file],
        ['update', file], ['save', file]
      ])
      assert.equal(transport.commands[5].stdin, tactic)
      assert.equal(transport.starts.length, 1)
    } finally {
      await manager.disposeAll()
    }
  })

  test('retries a version mismatch once with the accepted version', async () => {
    const mismatch: BeamReply = {
      ok: false, error: { data: { reason: 'documentVersionMismatch', accepted_version: 6 } }
    }
    const transport = new MockTransport([update, mismatch, { ok: true, result: { goals: [goal] } }])
    const manager = new BeamManager(transport)
    try {
      const result = await manager.probe('.', file, { action: 'goals', line: 12, character: 2 })
      assert.equal(result.ok, true, result.summary)
      assert.equal(result.version, 6)
      assert.deepEqual(transport.commands.map(({ args }) => args), [
        ['update', file], ['goals', 'before', file, '3', '12', '2'],
        ['goals', 'before', file, '6', '12', '2']
      ])
    } finally {
      await manager.disposeAll()
    }
  })

  test('reports documentClosing without retrying', async () => {
    const closing: BeamReply = { ok: false, error: { data: { reason: 'documentClosing' } } }
    const transport = new MockTransport([update, closing])
    const manager = new BeamManager(transport)
    try {
      const result = await manager.probe('.', file, { action: 'hover' })
      assert.equal(result.ok, false)
      assert.equal(result.available, true)
      assert.match(result.summary, /closing this document/)
      assert.deepEqual(transport.commands.map(({ args }) => args[0]), ['update', 'hover'])
    } finally {
      await manager.disposeAll()
    }
  })

  test('refreshes a missing accepted version and stops after one retry', async () => {
    const mismatch: BeamReply = { ok: false, error: {
      message: 'Document changed again', data: { reason: 'documentVersionMismatch' }
    } }
    const refreshed: BeamReply = { ok: true, result: { version: 5 } }
    const transport = new MockTransport([update, mismatch, refreshed, mismatch])
    const manager = new BeamManager(transport)
    try {
      const result = await manager.probe('.', file, { action: 'hover' })
      assert.equal(result.ok, false)
      assert.equal(result.version, 5)
      assert.equal(result.summary, 'Document changed again')
      assert.deepEqual(transport.commands.map(({ args }) => args), [
        ['update', file], ['hover', file, '3', '0', '0'],
        ['update', file], ['hover', file, '5', '0', '0']
      ])
    } finally {
      await manager.disposeAll()
    }
  })

  test('shares one owner across concurrent probes and stops every workspace on disposal', async () => {
    const synced: BeamReply = { ok: true, result: { readiness: { save_ready: true } } }
    const transport = new MockTransport([update, update, synced, synced, update, synced])
    const manager = new BeamManager(transport)
    const sync = (root: string) => manager.probe(root, file, { action: 'sync' })
    try {
      const results = await Promise.all([sync('.'), sync('./src/..')])
      for (const result of results) assert.equal(result.ok, true, result.summary)
      const other = await sync('test')
      assert.equal(other.ok, true, other.summary)
      assert.equal(transport.starts.length, 2)
    } finally {
      await manager.disposeAll()
    }
    assert.deepEqual(transport.stops, transport.starts)
    for (const { sessionRoot } of transport.starts) assert.equal(existsSync(sessionRoot), false)
  })

  test('can dispose and reopen a single workspace', async () => {
    const synced: BeamReply = { ok: true, result: { readiness: { save_ready: true } } }
    const transport = new MockTransport([update, synced, update, synced])
    const manager = new BeamManager(transport)
    try {
      const first = await manager.probe('.', file, { action: 'sync' })
      assert.equal(first.ok, true, first.summary)
      await manager.disposeWorkspace('./src/..')
      assert.deepEqual(transport.stops, [transport.starts[0]])
      assert.equal(existsSync(transport.starts[0].sessionRoot), false)

      const reopened = await manager.probe('.', file, { action: 'sync' })
      assert.equal(reopened.ok, true, reopened.summary)
      assert.equal(transport.starts.length, 2)
      assert.notEqual(transport.starts[0].sessionRoot, transport.starts[1].sessionRoot)
    } finally {
      await manager.disposeAll()
    }
  })
})

describe('lean-beam CLI fixture', () => {
  test('probes a built Lean project and reaps its owner', async () => {
    class ObservedTransport extends CliBeamTransport {
      pid?: number
      sessionRoot?: string
      recordedPids?: number[]

      override async startServe(root: string, sessionRoot: string) {
        this.sessionRoot = sessionRoot
        this.pid = await super.startServe(root, sessionRoot)
        return this.pid
      }
    }

    const transport = new ObservedTransport()
    const manager = new BeamManager(transport)
    if (!transport.isAvailable()) return
    assert.equal(manager.isAvailable(), true)
    const fixture = path.resolve('test', 'fixtures', 'lean-sample')
    const root = mkdtempSync(path.join(os.tmpdir(), 'orca-lean4-beam-fixture-'))
    try {
      cpSync(fixture, root, { recursive: true })
      const build = spawnSync('lake', ['build'], { cwd: root, encoding: 'utf8', timeout: 60_000 })
      assert.equal(build.status, 0, `lake build failed: ${build.error ?? ''}\n${build.stdout}\n${build.stderr}`)

      const lines = readFileSync(path.join(root, file), 'utf8').split('\n')
      const positionAt = (marker: string, token: string) => {
        const line = lines.findIndex((text) => text.includes(marker))
        assert.ok(line >= 0, `Missing fixture marker: ${marker}`)
        const character = lines[line].indexOf(token)
        assert.ok(character >= 0, `Missing token: ${token}`)
        return { line, character }
      }
      const exact = positionAt('exact hP', 'exact')
      const probe = (input: Parameters<BeamManager['probe']>[2]) => manager.probe(root, file, input)
      const goals = await probe({ action: 'goals', ...exact })
      assert.equal(goals.ok, true, goals.summary)
      assert.ok(goals.goals?.some((text) => /hP : P\b/.test(text) && /⊢ P\b/.test(text)), goals.raw)

      const definition = positionAt('def examplePair', 'examplePair')
      const hover = await probe({ action: 'hover', ...definition, character: definition.character + 1 })
      assert.equal(hover.ok, true, hover.summary)
      assert.match(hover.summary, /Pair\s+Nat/)

      const succeeded = await probe({ action: 'run-at', tactic: 'exact hP', ...exact })
      assert.equal(succeeded.ok, true, succeeded.summary)
      const swap = positionAt('exact Pair.swap_swap', 'exact')
      const failed = await probe({ action: 'run-at', tactic: 'assumption', ...swap })
      assert.equal(failed.ok, false)
      assert.match(failed.summary, /assumption.*failed|failed.*assumption/i)

      const synced = await probe({ action: 'sync' })
      assert.equal(synced.ok, true, synced.summary)
      assert.equal(synced.saveReady, true, synced.raw)
      const saved = await probe({ action: 'save' })
      assert.equal(saved.ok, true, saved.summary)

      const blocked = await manager.probe(root, 'Sample/Diagnostics.lean', { action: 'sync' })
      assert.equal(blocked.saveReady, false, blocked.raw ?? blocked.summary)
      assert.ok(blocked.diagnostics?.some(({ message, severity }) =>
        severity === 'error' && /type mismatch/i.test(message)
      ), blocked.raw)
      assert.equal(blocked.diagnostics?.[0].range.start.line, 5)
      assert.equal(existsSync(path.join(root, '.beam')), false)
      assert.ok(transport.pid, 'Expected a Beam owner PID')
      assert.ok(transport.sessionRoot, 'Expected a Beam session directory')
      const trackedPids = transport.getRecordedPids(transport.sessionRoot)
      assert.ok(trackedPids.length >= 1, 'Expected recorded Beam owner/daemon PIDs')
      transport.recordedPids = trackedPids
    } finally {
      try {
        await manager.disposeAll()
        if (transport.sessionRoot) assert.equal(existsSync(transport.sessionRoot), false)
        const gone = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH'
        for (const pid of transport.recordedPids ?? (transport.pid ? [transport.pid] : [])) {
          assert.throws(() => process.kill(pid, 0), gone)
          if (process.platform !== 'win32') assert.throws(() => process.kill(-pid, 0), gone)
        }
      } finally {
        rmSync(root, { force: true, recursive: true })
      }
    }
  })

  test('permanently blocks probes after disposeAll and rejects symlink retargeting', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'orca-lean4-beam-guard-'))
    try {
      const targetA = path.join(tmp, 'A.lean')
      const targetB = path.join(tmp, 'B.lean')
      writeFileSync(targetA, 'def a := 1\n', 'utf8')
      writeFileSync(targetB, 'def b := 2\n', 'utf8')
      const transport = {
        started: 0,
        isAvailable: () => true,
        async startServe() { this.started++; return 1 },
        async exec() { return { ok: true as const, result: { version: 1, readiness: { save_ready: true } } } },
        async stop() {}
      }
      const manager = new BeamManager(transport)
      // Mismatched canonical path (simulating symlink retarget after bind)
      const retargeted = await manager.probe(tmp, 'A.lean', { action: 'sync' }, targetB)
      assert.equal(retargeted.ok, false)
      assert.match(retargeted.summary, /changed on disk/i)
      assert.equal(transport.started, 0)

      // Post-disposeAll probe must never start a new session
      await manager.disposeAll()
      const afterDispose = await manager.probe(tmp, 'A.lean', { action: 'sync' }, targetA)
      assert.equal(afterDispose.ok, false)
      assert.match(afterDispose.summary, /shutting down/i)
      assert.equal(transport.started, 0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
