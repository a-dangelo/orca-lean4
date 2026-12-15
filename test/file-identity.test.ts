import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { FileIdentity } from '../src/file-identity'

async function withFiles(files: Record<string, string>, check: (identity: FileIdentity, root: string) => Promise<void>) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lean-identity-')))
  try {
    const workspaces = ['focused', 'other'].map(id => ({
      id, kind: 'folder', name: id, path: path.join(root, id), branch: null, hostId: 'local'
    }))
    for (const workspace of workspaces) await fs.mkdir(workspace.path)
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(root, name)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, text)
    }
    const host = mockHost({ results: {
      'workspace.list': { workspaces, truncated: false },
      'workspace.readContext': { workspaceId: 'focused', branch: 'main', displayName: 'focused', terminals: [] }
    } })
    let identity!: FileIdentity
    const worker = await mountWorker({ default(orca) { identity = new FileIdentity(orca) } }, { host })
    try {
      await check(identity, root)
    } finally {
      await worker.deactivate()
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

// Observe real filesystem operations, including directories with no candidate files.
async function traceRegistration(identity: FileIdentity, root: string, text: string) {
  const reads = mock.method(fs, 'readFile')
  const lists = mock.method(fs, 'readdir')
  syncBuiltinESMExports()
  try {
    const result = await identity.register('editor', { version: 1, text })
    return {
      result,
      read: reads.mock.calls.map(call => path.relative(root, String(call.arguments[0]))),
      listed: lists.mock.calls.map(call => path.relative(root, String(call.arguments[0])))
    }
  } finally {
    reads.mock.restore()
    lists.mock.restore()
    syncBuiltinESMExports()
  }
}

test('focused registration skips dependency and sandbox directories and reads only plausible byte sizes', async () => {
  const text = 'def α := 1\n-- β\n'
  const crlf = text.replaceAll('\n', '\r\n')
  const files: Record<string, string> = {
    'focused/Main.lean': crlf,
    'focused/Small.lean': '',
    'focused/Large.lean': crlf + 'x',
    'other/Other.lean': '-- another workspace'
  }
  for (const dir of ['.lake/packages', '.lake/build', '.sbx', '.formalising', '.ada', '.planning', '.scratch']) {
    files[`focused/${dir}/Copy.lean`] = text
  }
  await withFiles(files, async (identity, root) => {
    const { result, read, listed } = await traceRegistration(identity, root, text)
    assert.equal(result.identity?.relativePath, 'Main.lean')
    assert.equal(result.identity?.resolutionTier, 'content-hash')
    assert.deepEqual(listed, ['focused'])
    assert.deepEqual(read, ['focused/Main.lean'])
  })
})

test('a stored manual choice for identical content resolves on reopen without a directory scan', async () => {
  const text = '-- identical\n'
  await withFiles({ 'focused/A.lean': text, 'focused/B.lean': text }, async (identity, root) => {
    const first = await identity.register('first', { version: 1, text })
    assert.equal(first.status, 'ambiguous')
    assert.deepEqual(first.candidates.map(item => item.relativePath).sort(), ['A.lean', 'B.lean'])
    await identity.bindManually('first', { workspaceId: 'focused', relativePath: 'B.lean', text, version: 1 })
    const { result, read, listed } = await traceRegistration(identity, root, text)
    assert.equal(result.identity?.relativePath, 'B.lean')
    assert.deepEqual(read, ['focused/B.lean'])
    assert.deepEqual(listed, [])
  })
})

test('dependency registration scans only packages after both project passes', async () => {
  const text = 'def onlyInLibrary := 2\n'
  const dep = '.lake/packages/mathlib/Library.lean'
  await withFiles({
    'focused/A.lean': 'def a := 1',
    'other/B.lean': 'def b := 2',
    [`focused/${dep}`]: text,
    'focused/.lake/build/Copy.lean': text
  }, async (identity, root) => {
    const { result, listed } = await traceRegistration(identity, root, text)
    assert.equal(result.identity?.relativePath, dep)
    assert.equal(result.identity?.resolutionTier, 'content-hash')
    assert.deepEqual(listed, ['focused', 'other', 'focused/.lake/packages', 'focused/.lake/packages/mathlib'])
  })
})

test('edited buffers can still match a unique project header at a different size', async () => {
  await withFiles({ 'focused/Main.lean': 'def answer := 42\n' }, async (identity) => {
    const result = await identity.register('edited', { version: 1, text: 'def answer := 41 + 1\n' })
    assert.equal(result.identity?.relativePath, 'Main.lean')
    assert.equal(result.identity?.resolutionTier, 'fuzzy-header')
  })
})

test('an unfinished scan cannot declare the first of two identical files unique', async () => {
  const text = '-- duplicate'
  await withFiles({ 'focused/A.lean': text, 'focused/Z.lean': text }, async (identity) => {
    let now = Date.now()
    const clock = mock.method(Date, 'now', () => now += 10_000)
    try {
      const result = await identity.register('editor', { version: 1, text })
      assert.equal(result.identity, null)
    } finally {
      clock.mock.restore()
    }
  })
})

test('a save cannot choose between two open panels with the same unsaved text', async () => {
  const text = '-- unsaved'
  await withFiles({ 'focused/A.lean': '-- disk' }, async (identity) => {
    for (const id of ['one', 'two']) {
      const result = await identity.register(id, { version: 1, workspaceId: 'focused', text })
      assert.equal(result.status, 'unresolved')
    }
    await identity.observeSave({ workspaceId: 'focused', path: 'A.lean', text }, () => {
      assert.fail('save promoted an ambiguous panel')
    })
    assert.equal(identity.panels.get('one')?.identity, null)
    assert.equal(identity.panels.get('two')?.identity, null)
  })
})

test('syncReplaced reads live extra open documents instead of a pre-scan snapshot', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lean-identity-live-')))
  try {
    const workspacePath = path.join(root, 'focused')
    await fs.mkdir(workspacePath)
    await fs.writeFile(path.join(workspacePath, 'A.lean'), 'def alpha := 1\n')
    await fs.writeFile(path.join(workspacePath, 'B.lean'), 'def betaDisk := 2\n')
    await fs.writeFile(path.join(workspacePath, 'C.lean'), 'def gammaDisk := 3\n')
    const workspaces = [{ id: 'focused', kind: 'folder', name: 'focused', path: workspacePath, branch: null, hostId: 'local' }]
    const host = mockHost({
      results: {
        'workspace.list': { workspaces, truncated: false },
        'workspace.readContext': { workspaceId: 'focused', branch: 'main', displayName: 'focused', terminals: [] }
      }
    })
    let onWorkspaceList: (() => void) | undefined
    let identity!: FileIdentity
    const worker = await mountWorker({
      default(orca) {
        const wrapped = Object.assign(Object.create(Object.getPrototypeOf(orca)), orca, {
          host: Object.assign(Object.create(Object.getPrototypeOf(orca.host)), orca.host, {
            call: (method: string, params?: unknown) => {
              if (method === 'workspace.list') onWorkspaceList?.()
              return orca.host.call(method as never, params as never)
            }
          })
        })
        identity = new FileIdentity(wrapped)
      }
    }, { host })
    try {
      const boundA = await identity.bindManually('p1', { workspaceId: 'focused', relativePath: 'A.lean', text: 'def alpha := 1\n', version: 1 })
      const boundB = await identity.bindManually('p2', { workspaceId: 'focused', relativePath: 'B.lean', text: 'def betaDisk := 2\n', version: 1 })
      const boundC = await identity.bindManually('p3', { workspaceId: 'focused', relativePath: 'C.lean', text: 'def gammaDisk := 3\n', version: 1 })
      identity.panels.delete('p2')
      identity.panels.delete('p3')

      const targetText = 'def liveUnsaved := 99\n'
      let liveDocs = [{ identity: boundB.identity, text: targetText }]
      onWorkspaceList = () => {
        onWorkspaceList = undefined
        liveDocs = [{ identity: boundC.identity, text: targetText }]
      }

      const result = await identity.syncReplaced(
        'p1',
        { text: targetText, version: 2, expectedUri: boundA.identity.uri, workspaceId: 'focused' },
        () => liveDocs
      )
      assert.equal(result.action, 'rebound')
      assert.equal(result.identity?.uri, boundC.identity.uri)

      // Hold B's realpath resolution after openMatches captures B, mutate B's live buffer so it
      // no longer matches, then release realpath: syncReplaced must NOT commit the stale B match.
      await identity.bindManually('p1', { workspaceId: 'focused', relativePath: 'A.lean', text: 'def alpha := 1\n', version: 3 })
      const staleTarget = 'def staleOpenMatch := 77\n'
      liveDocs = [{ identity: boundB.identity, text: staleTarget }]
      const bFilePath = path.join(workspacePath, 'B.lean')
      const realRealpath = fs.realpath.bind(fs)
      let entered!: () => void
      let release!: () => void
      const waiting = new Promise<void>((resolve) => { entered = resolve })
      const gate = new Promise<void>((resolve) => { release = resolve })
      let bRealpathCalls = 0
      const realpathMock = mock.method(fs, 'realpath', async (target: Parameters<typeof fs.realpath>[0], ...rest: unknown[]) => {
        if (String(target) === bFilePath) {
          bRealpathCalls++
          // Call 1 is during Pass 1 disk scan; call 2 is inside resolveOpenFile after openMatches captures B.
          if (bRealpathCalls === 2) {
            entered()
            await gate
          }
        }
        return (realRealpath as (...args: unknown[]) => Promise<string>)(target, ...rest)
      })
      syncBuiltinESMExports()
      try {
        const pending = identity.syncReplaced(
          'p1',
          { text: staleTarget, version: 4, expectedUri: boundA.identity.uri, workspaceId: 'focused' },
          () => liveDocs
        )
        await waiting
        liveDocs = [{ identity: boundB.identity, text: 'def betaChangedMidResolve := 88\n' }]
        release()
        const staleRes = await pending
        assert.equal(staleRes.action, 'unresolved')
        assert.equal(staleRes.identity, null)
      } finally {
        release()
        realpathMock.mock.restore()
        syncBuiltinESMExports()
      }

      // If Pass 3 (.lake/packages) expires before finishing, syncReplaced must NOT declare an
      // earlier Pass 1 project match unique because an unscanned dependency file could match too.
      const dupDepText = 'def duplicatedInProjectAndPkg := 123\n'
      await fs.writeFile(path.join(workspacePath, 'B.lean'), dupDepText)
      const pkgDir = path.join(workspacePath, '.lake/packages/dep')
      await fs.mkdir(pkgDir, { recursive: true })
      await fs.writeFile(path.join(pkgDir, 'AFirst.lean'), 'def otherPkg := 1\n')
      await fs.writeFile(path.join(pkgDir, 'ZSecond.lean'), dupDepText)
      await identity.bindManually('p1', { workspaceId: 'focused', relativePath: 'A.lean', text: 'def alpha := 1\n', version: 5 })
      let pkgReads = 0
      const realReaddir = fs.readdir.bind(fs)
      let inPackages = false
      const readdirMock = mock.method(fs, 'readdir', async (dir: Parameters<typeof fs.readdir>[0], ...rest: unknown[]) => {
        if (String(dir).includes('.lake/packages')) inPackages = true
        return (realReaddir as (...args: unknown[]) => Promise<unknown>)(dir, ...rest)
      })
      let now = Date.now()
      const clockMock = mock.method(Date, 'now', () => {
        if (inPackages) {
          pkgReads++
          if (pkgReads >= 2) now += 10_000
        }
        return now
      })
      syncBuiltinESMExports()
      try {
        const incompletePkgRes = await identity.syncReplaced(
          'p1',
          { text: dupDepText, version: 6, expectedUri: boundA.identity.uri, workspaceId: 'focused' },
          () => []
        )
        assert.equal(incompletePkgRes.action, 'unresolved')
        assert.equal(incompletePkgRes.identity, null)
      } finally {
        clockMock.mock.restore()
        readdirMock.mock.restore()
        syncBuiltinESMExports()
      }

      // Stale disk candidate: B.lean matches target bytes during Pass 1, then BOTH B.lean and
      // C.lean change on disk while Pass 1 reads C.lean. Re-verification before commit must reject
      // stale B.lean and fail closed as unresolved.
      const midScanText = 'def openTimeSnapshot := 321\n'
      const cFilePath = path.join(workspacePath, 'C.lean')
      await fs.writeFile(bFilePath, midScanText)
      await fs.writeFile(cFilePath, midScanText)
      await fs.rm(pkgDir, { recursive: true, force: true })
      await identity.bindManually('p1', { workspaceId: 'focused', relativePath: 'A.lean', text: 'def alpha := 1\n', version: 7 })
      const realReadFile = fs.readFile.bind(fs)
      let mutatedMidScan = false
      const readFileMock = mock.method(fs, 'readFile', async (target: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
        if (!mutatedMidScan && String(target) === cFilePath) {
          mutatedMidScan = true
          await fs.writeFile(bFilePath, 'def bChangedMidScan := 111\n')
          await fs.writeFile(cFilePath, 'def cChangedMidScan := 222\n')
        }
        return (realReadFile as (...args: unknown[]) => Promise<unknown>)(target, ...rest)
      })
      syncBuiltinESMExports()
      try {
        const staleDiskRes = await identity.syncReplaced(
          'p1',
          { text: midScanText, version: 8, expectedUri: boundA.identity.uri, workspaceId: 'focused' },
          () => []
        )
        assert.equal(staleDiskRes.action, 'unresolved')
        assert.equal(staleDiskRes.identity, null)
      } finally {
        readFileMock.mock.restore()
        syncBuiltinESMExports()
      }
    } finally {
      await worker.deactivate()
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('syncReplaced guards cross-workspace twins and binds nested workspaces to their deepest root', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lean-identity-nested-')))
  try {
    const parentPath = path.join(root, 'parent')
    const innerPath = path.join(parentPath, 'Inner')
    const siblingPath = path.join(root, 'sibling')
    await fs.mkdir(innerPath, { recursive: true })
    await fs.mkdir(siblingPath, { recursive: true })
    const twinText = 'def crossWsTwin := 1\n'
    const innerTargetText = 'def innerTarget := 2\n'
    await fs.writeFile(path.join(parentPath, 'A.lean'), twinText)
    await fs.writeFile(path.join(siblingPath, 'B.lean'), twinText)
    await fs.writeFile(path.join(innerPath, 'Target.lean'), innerTargetText)
    const workspaces = [
      { id: 'ws-parent', kind: 'folder', name: 'parent', path: parentPath, branch: null, hostId: 'local' },
      { id: 'ws-inner', kind: 'folder', name: 'inner', path: innerPath, branch: null, hostId: 'local' },
      { id: 'ws-sibling', kind: 'folder', name: 'sibling', path: siblingPath, branch: null, hostId: 'local' }
    ]
    const host = mockHost({
      results: {
        'workspace.list': { workspaces, truncated: false },
        'workspace.readContext': { workspaceId: 'ws-parent', branch: 'main', displayName: 'parent', terminals: [] }
      }
    })
    let identity!: FileIdentity
    const worker = await mountWorker({ default(orca) { identity = new FileIdentity(orca) } }, { host })
    try {
      const boundA = await identity.bindManually('p1', { workspaceId: 'ws-parent', relativePath: 'A.lean', text: twinText, version: 1 })
      const located = await identity.locateUris([
        `file://${path.join(siblingPath, 'B.lean')}`,
        `file://${path.join(innerPath, 'Target.lean')}`
      ])
      const fileB = located.get(`file://${path.join(siblingPath, 'B.lean')}`)!
      const fileInner = located.get(`file://${path.join(innerPath, 'Target.lean')}`)!
      assert.equal(fileB.workspaceId, 'ws-sibling')
      assert.equal(fileInner.workspaceId, 'ws-inner')

      // 1. Opening a byte-identical B in a DIFFERENT workspace (ws-sibling) while the frame still
      // reports A's workspaceId (ws-parent) must fail closed as ambiguous rather than keeping A.
      const twinJump = identity.queueJump(
        fileB,
        twinText,
        { uri: fileB.uri, line: 0, character: 4, endLine: 0, endCharacter: 15 },
        boundA.identity.uri
      )
      const twinRes = await identity.syncReplaced(
        'p1',
        { text: twinText, version: 2, expectedUri: boundA.identity.uri, workspaceId: 'ws-parent' },
        () => [],
        undefined,
        [twinJump]
      )
      assert.equal(twinRes.action, 'unresolved')
      assert.equal(twinRes.status, 'ambiguous')
      assert.deepEqual(twinRes.candidates.map((c) => c.uri).sort(), [boundA.identity.uri, fileB.uri].sort())

      // 2. Opening Inner/Target.lean in a registered nested workspace (ws-inner) while ws-parent
      // is focused must rebind under ws-inner and preserve the pending jump.
      await identity.bindManually('p1', { workspaceId: 'ws-parent', relativePath: 'A.lean', text: twinText, version: 3 })
      const innerJump = identity.queueJump(
        fileInner,
        innerTargetText,
        { uri: fileInner.uri, line: 0, character: 4, endLine: 0, endCharacter: 15 },
        boundA.identity.uri
      )
      const innerRes = await identity.syncReplaced(
        'p1',
        { text: innerTargetText, version: 4, expectedUri: boundA.identity.uri, workspaceId: 'ws-parent' },
        () => [],
        undefined,
        [innerJump]
      )
      assert.equal(innerRes.action, 'rebound')
      assert.equal(innerRes.identity?.workspaceId, 'ws-inner')
      assert.equal(innerRes.identity?.relativePath, 'Target.lean')
      assert.equal(innerRes.identity?.resolutionTier, 'pending-open')
      assert.deepEqual(innerRes.pendingJump, { uri: fileInner.uri, line: 0, character: 4, endLine: 0, endCharacter: 15 })

      // 3. Bare CR line endings on disk match editor's LF-normalized replacement text.
      const crPkgDir = path.join(parentPath, '.lake/packages/crDep')
      await fs.mkdir(crPkgDir, { recursive: true })
      const crFilePath = path.join(crPkgDir, 'Cr.lean')
      await fs.writeFile(crFilePath, 'def crOne := 1\rdef crTwo := 2\r')
      await identity.bindManually('p1', { workspaceId: 'ws-parent', relativePath: 'A.lean', text: twinText, version: 5 })
      const crRes = await identity.syncReplaced(
        'p1',
        { text: 'def crOne := 1\ndef crTwo := 2\n', version: 6, expectedUri: boundA.identity.uri, workspaceId: 'ws-parent' },
        () => []
      )
      assert.equal(crRes.action, 'rebound')
      assert.equal(crRes.identity?.relativePath, '.lake/packages/crDep/Cr.lean')

      // 4. Saving an already-bound file B must NOT promote an unrelated unbound/ambiguous panel C
      // that happens to share byte-identical text.
      await identity.bindManually('bound-b', { workspaceId: 'ws-sibling', relativePath: 'B.lean', text: twinText, version: 1 })
      await identity.bindManually('ambig-c', { workspaceId: 'ws-parent', relativePath: 'A.lean', text: 'def before := 0\n', version: 1 })
      const ambigPanel = identity.panels.get('ambig-c')!
      ambigPanel.identity = null
      ambigPanel.text = twinText
      await identity.observeSave({ workspaceId: 'ws-sibling', path: 'B.lean', text: twinText }, () => {
        assert.fail('save of already-bound B.lean promoted an unrelated unbound panel')
      })
      assert.equal(identity.panels.get('ambig-c')?.identity, null)
    } finally {
      await worker.deactivate()
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('scanner never traverses parent symlinks escaping the workspace root', async () => {
  const outsideText = 'def escapedSecret := 42\n'
  await withFiles({ 'focused/Main.lean': 'def ok := 1\n' }, async (identity, root) => {
    const outsideDir = path.join(root, 'outside-secret')
    await fs.mkdir(outsideDir, { recursive: true })
    await fs.writeFile(path.join(outsideDir, 'Secret.lean'), outsideText)
    await fs.mkdir(path.join(root, 'focused/.lake'), { recursive: true })
    await fs.symlink(outsideDir, path.join(root, 'focused/.lake/packages'))

    const listed = await identity.listFiles('focused', '.lake')
    assert.deepEqual(listed, [])

    const { result, read } = await traceRegistration(identity, root, outsideText)
    assert.equal(result.identity, null)
    assert.equal(read.some((p) => p.includes('Secret.lean')), false)
  })
})
