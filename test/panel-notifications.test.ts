import { cpSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { setTimeout as nativeTimeout } from 'node:timers'
import { setTimeout as delay } from 'node:timers/promises'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from '../src/worker'

const fixture = path.resolve('test/fixtures/lean-sample')
const server = path.resolve('test/mock-lsp-server.mjs')

async function withWorker(check: (worker: Awaited<ReturnType<typeof mountWorker>>, root: string) => Promise<void>) {
  // A temp copy keeps the workspace local even when this checkout sits under `.sbx/`.
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'orca-lean4-panel-'))
  cpSync(fixture, root, { recursive: true })
  const host = mockHost({
    settings: { serverCommand: `"${process.execPath}" "${server}" --flood` },
    results: {
      'workspace.list': {
        workspaces: [{ id: 'ws', kind: 'folder', name: 'lean-sample', path: root, branch: null, hostId: 'local' }],
        truncated: false
      },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  try {
    const text = await readFile(path.join(root, 'Sample.lean'), 'utf8')
    const opened = await worker.request('lean.registerDocument', { text, workspaceId: 'ws', version: 1 })
    assert.equal(opened.status, 'resolved')
    // The server answers only after all didOpen notifications have gone over stdio.
    const { symbols } = await worker.request('lean.documentSymbols', {})
    assert.ok(symbols.length > 0)
    await check(worker, root)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
}

test('500 progress and 500 diagnostic notifications deliver both final values below the post limit', async () => {
  await withWorker(async worker => {
    await delay(250)
    const progress = worker.posts.filter(post => post.event === 'lean.fileProgress')
    const diagnostics = worker.posts.filter(post => post.event === 'lean.diagnostics')
    assert.equal((progress.at(-1)?.payload as { done: boolean })?.done, true)
    const last = diagnostics.at(-1)?.payload as { diagnostics: { message: string }[] }
    assert.deepEqual(last.diagnostics.map(item => item.message), ['diagnostic 499'])
    assert.ok(worker.posts.length < 50, `received ${worker.posts.length} panel posts`)
  })
})

async function withHeldPanelTimers(check: (timers: NodeJS.Timeout[], wasCleared: (timer: NodeJS.Timeout) => boolean) => Promise<void>) {
  const timers: NodeJS.Timeout[] = []
  // Hold the 200 ms coalescing timers even if reading the mock server's burst takes longer.
  const scheduled = mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    if (ms > 0 && ms <= 200) {
      const timer = nativeTimeout(callback, 60_000, ...args)
      timers.push(timer)
      return timer
    }
    return nativeTimeout(callback, ms, ...args)
  })
  const cleared = mock.method(globalThis, 'clearTimeout')
  try {
    await check(timers, timer => cleared.mock.calls.some(call => call.arguments[0] === timer))
  } finally {
    scheduled.mock.restore()
    cleared.mock.restore()
    for (const timer of timers) clearTimeout(timer)
  }
}

test('the first done transition cancels its pending progress timer and posts immediately', async () => {
  await withHeldPanelTimers(async (timers, wasCleared) => {
    await withWorker(async worker => {
      const progress = worker.posts.filter(post => post.event === 'lean.fileProgress')
      assert.deepEqual(progress.map(post => (post.payload as { done: boolean }).done), [false, true])
      // The pending busy-progress flush was cancelled. Diagnostics still have a trailing value.
      assert.equal(timers.filter(wasCleared).length, 1)
      assert.equal(worker.posts.filter(post => post.event === 'lean.diagnostics').length, 1)
    })
  })
})

for (const action of ['close', 'remove workspace', 'dispose']) {
  test(`${action} clears pending panel timers and neither timer holds Node open`, async () => {
    await withHeldPanelTimers(async (timers, wasCleared) => {
      await withWorker(async (worker, root) => {
        const pending = timers.filter(timer => !wasCleared(timer))
        assert.equal(pending.length, 2)
        assert.ok(timers.every(timer => !timer.hasRef()))
        if (action === 'close') await worker.request('lean.didClose', {})
        else if (action === 'remove workspace') await worker.emit('workspace.removed', { workspaceId: 'ws', kind: 'folder', path: root })
        if (action !== 'dispose') assert.ok(pending.every(wasCleared))
      })
      assert.ok(timers.every(wasCleared))
    })
  })
}
