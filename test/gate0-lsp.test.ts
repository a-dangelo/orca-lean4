import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from '../src/worker'

function findDescendantLeanPids(rootPid: number): number[] {
  const res = spawnSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' })
  if (res.status !== 0) return []
  const rows: { pid: number; ppid: number; args: string }[] = []
  for (const line of res.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    rows.push({
      pid: Number.parseInt(match[1], 10),
      ppid: Number.parseInt(match[2], 10),
      args: match[3]
    })
  }
  const childrenByParent = new Map<number, number[]>()
  for (const row of rows) {
    const list = childrenByParent.get(row.ppid) ?? []
    list.push(row.pid)
    childrenByParent.set(row.ppid, list)
  }
  const descendants = new Set<number>()
  const queue = [rootPid]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const child of childrenByParent.get(current) ?? []) {
      if (!descendants.has(child)) {
        descendants.add(child)
        queue.push(child)
      }
    }
  }
  return rows
    .filter((row) => {
      if (!descendants.has(row.pid)) return false
      const exe = path.basename(row.args.trim().split(/\s+/)[0] ?? '')
      return exe === 'lean' || exe === 'lake'
    })
    .map((row) => row.pid)
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    throw err
  }
}

test('Gate 0: mountWorker runs typed registerDocument + hover against real lake env lean --server and leaves no orphan process', async () => {
  const fixtureSrc = path.resolve(process.cwd(), 'test', 'fixtures', 'lean-sample')
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-lean4-gate0-'))

  try {
    cpSync(fixtureSrc, tmpDir, { recursive: true })
    const buildRes = spawnSync('lake', ['build'], { cwd: tmpDir, encoding: 'utf8' })
    assert.equal(buildRes.status, 0, `lake build failed:\n${buildRes.stdout}\n${buildRes.stderr}`)

    const samplePath = path.join(tmpDir, 'Sample.lean')
    const sampleText = readFileSync(samplePath, 'utf8')
    const lines = sampleText.split('\n')
    const targetLine = lines.findIndex((line) => line.includes('def examplePair'))
    assert.ok(targetLine >= 0, 'Expected def examplePair in Sample.lean')
    const targetChar = lines[targetLine].indexOf('examplePair') + 2

    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            { id: 'ws-gate0', kind: 'folder', name: 'lean-sample', path: tmpDir, branch: null, hostId: 'local' }
          ],
          truncated: false
        },
        'workspace.readContext': {
          workspaceId: 'ws-gate0',
          branch: 'main',
          displayName: 'lean-sample',
          terminals: []
        }
      }
    })

    const worker = await mountWorker(workerModule, { host })
    let observedLeanPids: number[] = []
    try {
      const reg = await worker.request(
        'lean.registerDocument',
        { text: sampleText, workspaceId: 'ws-gate0', version: 1 },
        { panel: 'gate0-panel' }
      )
      assert.equal(reg.status, 'resolved')
      assert.equal(reg.identity?.relativePath, 'Sample.lean')

      let hover = await worker.request(
        'lean.hover',
        { line: targetLine, character: targetChar },
        { panel: 'gate0-panel' }
      )
      for (let i = 0; i < 60 && hover === null; i++) {
        await new Promise((r) => setTimeout(r, 150))
        hover = await worker.request(
          'lean.hover',
          { line: targetLine, character: targetChar },
          { panel: 'gate0-panel' }
        )
      }

      assert.ok(hover !== null, 'Expected non-null hover response from Lean LSP')
      assert.match(hover.markdown, /Pair\s+Nat/, `Expected hover to mention Pair Nat, got: ${hover.markdown}`)
      observedLeanPids = findDescendantLeanPids(process.pid)
      assert.ok(observedLeanPids.length > 0, 'Expected live Lean/Lake server descendant PIDs before deactivate()')
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }

    // Verify every observed Lean/Lake descendant PID actually exited cleanly
    let remaining = observedLeanPids.filter((pid) => isProcessAlive(pid))
    for (let i = 0; i < 20 && remaining.length > 0; i++) {
      await new Promise((r) => setTimeout(r, 50))
      remaining = observedLeanPids.filter((pid) => isProcessAlive(pid))
    }
    assert.deepEqual(remaining, [], `Expected all observed Lean PIDs to exit on deactivate(), still alive: ${remaining.join(', ')}`)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
