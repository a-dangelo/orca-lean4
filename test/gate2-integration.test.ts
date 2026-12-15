import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from '../src/worker'

describe('Gate 2 end-to-end worker integration (RPC InfoView + lean-beam)', () => {
  test('serves live Lean 4.35.0 RPC InfoView goals/termGoal and live lean-beam probes through mountWorker', async () => {
    const fixtureSrc = path.resolve(process.cwd(), 'test', 'fixtures', 'lean-sample')
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'orca-lean4-gate2-int-'))
    try {
      cpSync(fixtureSrc, tmp, { recursive: true })
      const buildRes = spawnSync('lake', ['build'], { cwd: tmp, encoding: 'utf8' })
      assert.equal(buildRes.status, 0, buildRes.stderr)

      const samplePath = path.join(tmp, 'Sample.lean')
      const sampleText = readFileSync(samplePath, 'utf8')
      const lines = sampleText.split('\n')
      const tacticLine = lines.findIndex((l) => l.includes('exact hP'))
      const tacticChar = lines[tacticLine].indexOf('exact')
      const termLine = lines.findIndex((l) => l.includes('def swapped'))
      const termChar = lines[termLine].indexOf('examplePair')

      const host = mockHost({
        settings: { enableBeam: true },
        results: {
          'workspace.list': {
            workspaces: [
              { id: 'ws-g2', kind: 'folder', name: 'lean-sample', path: tmp, branch: null, hostId: 'local' }
            ],
            truncated: false
          },
          'workspace.readContext': {
            workspaceId: 'ws-g2',
            branch: 'main',
            displayName: 'lean-sample',
            terminals: []
          }
        }
      })

      const worker = await mountWorker(workerModule, { host })
      try {
        const reg = await worker.request(
          'lean.registerDocument',
          { text: sampleText, workspaceId: 'ws-g2', version: 1 },
          { panel: 'ed-g2' }
        )
        assert.equal(reg.status, 'resolved')
        assert.equal(reg.beamAvailable, true)

        // Wait for live RPC interactive goals
        let rpcInfo = await worker.request(
          'lean.rpcInfo',
          { line: tacticLine, character: tacticChar },
          { panel: 'ed-g2' }
        )
        for (let i = 0; i < 40 && (!rpcInfo || !rpcInfo.connected || rpcInfo.goals.length === 0); i++) {
          await new Promise((r) => setTimeout(r, 150))
          rpcInfo = await worker.request(
            'lean.rpcInfo',
            { line: tacticLine, character: tacticChar },
            { panel: 'ed-g2' }
          )
        }
        assert.ok(rpcInfo !== null)
        assert.equal(rpcInfo.connected, true)
        assert.ok(rpcInfo.sessionId && rpcInfo.sessionId.length > 0)
        assert.ok(rpcInfo.goals.length > 0)
        assert.ok(rpcInfo.goals[0].hyps.some((h) => h.names.includes('hP')))
        assert.equal(rpcInfo.goals[0].type, 'P')

        const termRpc = await worker.request(
          'lean.rpcInfo',
          { line: termLine, character: termChar },
          { panel: 'ed-g2' }
        )
        assert.ok(termRpc?.connected)
        assert.match(termRpc?.termGoal ?? '', /Pair Nat/)

        // Live lean-beam probe through worker handler
        const beamRunAt = await worker.request(
          'lean.beamProbe',
          { action: 'run-at', line: tacticLine, character: tacticChar, tactic: 'exact hP' },
          { panel: 'ed-g2' }
        )
        assert.equal(beamRunAt.available, true)
        assert.equal(beamRunAt.ok, true)

        const beamSync = await worker.request(
          'lean.beamProbe',
          { action: 'sync' },
          { panel: 'ed-g2' }
        )
        assert.equal(beamSync.ok, true)
        assert.equal(beamSync.saveReady, true)

        assert.deepEqual(worker.refusals, [])
      } finally {
        await worker.deactivate()
      }

      // Verify enableBeam = false setting disables Beam probes cleanly
      const disabledHost = mockHost({
        settings: { enableBeam: false },
        results: {
          'workspace.list': {
            workspaces: [
              { id: 'ws-g2', kind: 'folder', name: 'lean-sample', path: tmp, branch: null, hostId: 'local' }
            ],
            truncated: false
          },
          'workspace.readContext': {
            workspaceId: 'ws-g2',
            branch: 'main',
            displayName: 'lean-sample',
            terminals: []
          }
        }
      })
      const disabledWorker = await mountWorker(workerModule, { host: disabledHost })
      try {
        await disabledWorker.request(
          'lean.registerDocument',
          { text: sampleText, workspaceId: 'ws-g2', version: 1 },
          { panel: 'ed-g2-off' }
        )
        const probeOff = await disabledWorker.request(
          'lean.beamProbe',
          { action: 'sync' },
          { panel: 'ed-g2-off' }
        )
        assert.equal(probeOff.ok, false)
        assert.match(probeOff.summary, /disabled/i)
        assert.deepEqual(disabledWorker.refusals, [])
      } finally {
        await disabledWorker.deactivate()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
