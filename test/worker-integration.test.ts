import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from '../src/worker'

const mockServerPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'mock-lsp-server.mjs'
)

function mockServerCommand(): string {
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(mockServerPath)}`
}

describe('Gate 1 worker integration (mountWorker)', () => {
  test('resolves Tier 2 content-hash, ambiguity, Tier 3 save-hook, Tier 4 manual bind, and Tier 1 pending-open cross-file jump', async () => {
    const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'orca-lean4-worker-int-')))
    try {
      const aPath = path.join(tmp, 'Alpha.lean')
      const bPath = path.join(tmp, 'Beta.lean')
      const dup1 = path.join(tmp, 'Dup1.lean')
      const dup2 = path.join(tmp, 'Dup2.lean')
      const unsavedPath = path.join(tmp, 'Unsaved.lean')

      const alphaText = 'import Beta\ndef mainVal : Nat := helperVal\n'
      const betaText = 'def helperVal : Nat := 42\n'
      const dupText = '-- identical content\n'
      const unsavedDisk = '-- original disk\n'
      const unsavedEdited = '-- brand new edited buffer without matching header\n'

      writeFileSync(aPath, alphaText, 'utf8')
      writeFileSync(bPath, betaText, 'utf8')
      writeFileSync(dup1, dupText, 'utf8')
      writeFileSync(dup2, dupText, 'utf8')
      writeFileSync(unsavedPath, unsavedDisk, 'utf8')

      const host = mockHost({
        settings: { serverCommand: mockServerCommand() },
        results: {
          'editor.open': { opened: true },
          'workspace.list': {
            workspaces: [
              {
                id: 'ws-1',
                kind: 'folder',
                name: 'lean-ws',
                path: tmp,
                branch: null,
                hostId: 'local'
              }
            ],
            truncated: false
          },
          'workspace.readContext': {
            workspaceId: 'ws-1',
            branch: 'main',
            displayName: 'lean-ws',
            terminals: []
          }
        }
      })

      const worker = await mountWorker(workerModule, { host })
      try {
        // Tier 2 exact content-hash resolution
        const regAlpha = await worker.request(
          'lean.registerDocument',
          { text: alphaText, workspaceId: 'ws-1', version: 1 }
        )
        assert.equal(regAlpha.status, 'resolved')
        assert.equal(regAlpha.identity?.relativePath, 'Alpha.lean')
        assert.equal(regAlpha.identity?.resolutionTier, 'content-hash')

        assert.ok(regAlpha.identity)
        const { panelId } = regAlpha.identity

        // Hover & symbols via mock LSP
        const hover = await worker.request('lean.hover', { line: 1, character: 6 })
        assert.ok(hover !== null && hover.markdown.length > 0)

        const syms = await worker.request('lean.documentSymbols', {})
        assert.ok(syms.symbols.some((s) => s.name === 'mainVal'))

        // The kit has one caller instance. Close each document before registering a different file.
        await worker.request('lean.didClose', {})

        // Ambiguous duplicate files
        const regDup = await worker.request(
          'lean.registerDocument',
          { text: dupText, workspaceId: 'ws-1', version: 1 }
        )
        assert.equal(regDup.status, 'ambiguous')
        assert.equal(regDup.identity, null)
        assert.deepEqual(regDup.candidates.map(file => file.relativePath).sort(), ['Dup1.lean', 'Dup2.lean'])

        // Tier 4 manual bind
        const bound = await worker.request(
          'lean.bindDocument',
          { workspaceId: 'ws-1', relativePath: 'Dup1.lean', text: dupText, version: 1 }
        )
        assert.equal(bound.identity.relativePath, 'Dup1.lean')
        assert.equal(bound.identity.resolutionTier, 'manual')

        await worker.request('lean.didClose', {})

        // Unresolved buffer resolved by Tier 3 editor.save.before observe-only hook
        const regUnresolved = await worker.request(
          'lean.registerDocument',
          { text: unsavedEdited, workspaceId: 'ws-1', version: 1 }
        )
        assert.equal(regUnresolved.status, 'unresolved')

        const hookDecision = await worker.hooks.fire('editor.save.before', {
          workspaceId: 'ws-1',
          path: 'Unsaved.lean',
          text: unsavedEdited
        })
        assert.equal(hookDecision.kind, 'continue')
        assert.equal(hookDecision.event.text, unsavedEdited)
        // Wait briefly for detached non-blocking save observation to post lean.identityUpdated
        for (let i = 0; i < 40 && !worker.posts.some((p) => p.event === 'lean.identityUpdated' && p.panel === panelId); i++) {
          await new Promise((r) => setTimeout(r, 25))
        }
        const idPost = worker.posts.find(
          (p) => p.event === 'lean.identityUpdated' && p.panel === panelId
        )
        assert.ok(idPost, 'Expected save-hook to post lean.identityUpdated')

        // Cross-file openLocation -> editor.open + Tier 1 pending-open jump
        const openRes = await worker.request(
          'lean.openLocation',
          { uri: pathToFileURL(bPath).href, line: 0, character: 4 }
        )
        assert.equal(openRes.kind, 'opened-workspace-file')
        assert.equal(host.callsOf('editor.open').length, 1)

        await worker.request('lean.didClose', {})
        const regBeta = await worker.request(
          'lean.registerDocument',
          { text: betaText, workspaceId: 'ws-1', version: 1 }
        )
        assert.equal(regBeta.status, 'resolved')
        assert.equal(regBeta.identity?.resolutionTier, 'pending-open')
        assert.deepEqual(regBeta.pendingJump, {
          uri: pathToFileURL(bPath).href,
          line: 0,
          character: 4,
          endLine: 0,
          endCharacter: 4
        })

        // Commands & events
        await worker.command('lean4.toggleInfoView', { panelId })
        assert.ok(worker.posts.some((p) => p.event === 'lean.toggleInfoView' && p.panel === panelId))

        const restartMsg = await worker.command('lean4.restartFile', { panelId })
        assert.match(String(restartMsg), /restarted/i)

        await worker.emit('workspace.removed', { workspaceId: 'ws-1', kind: 'folder', path: tmp })
        assert.deepEqual(worker.refusals, [])
      } finally {
        await worker.deactivate()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('executes real Lean 4.35.0 cross-file definition, plainGoal, and external file peek through mountWorker', async () => {
    const fixtureSrc = path.resolve(process.cwd(), 'test', 'fixtures', 'lean-sample')
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'orca-lean4-worker-real-'))
    const externalFile = path.join(os.tmpdir(), `orca-lean4-ext-${Date.now()}.lean`)
    try {
      cpSync(fixtureSrc, tmp, { recursive: true })
      const buildRes = spawnSync('lake', ['build'], { cwd: tmp, encoding: 'utf8' })
      assert.equal(buildRes.status, 0, buildRes.stderr)

      writeFileSync(externalFile, '-- external Lean core file\ndef externalCore : Nat := 1\n', 'utf8')
      const samplePath = path.join(tmp, 'Sample.lean')
      const sampleText = readFileSync(samplePath, 'utf8')
      const lines = sampleText.split('\n')
      const swapLine = lines.findIndex((l) => l.includes('Pair.swap_swap examplePair'))
      const swapChar = lines[swapLine].indexOf('swap_swap') + 2
      const tacticLine = lines.findIndex((l) => l.includes('exact hP'))
      const tacticChar = lines[tacticLine].indexOf('exact')

      const host = mockHost({
        results: {
          'editor.open': { opened: true },
          'workspace.list': {
            workspaces: [
              { id: 'ws-lean', kind: 'folder', name: 'lean-sample', path: tmp, branch: null, hostId: 'local' }
            ],
            truncated: false
          },
          'workspace.readContext': {
            workspaceId: 'ws-lean',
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
          { text: sampleText, workspaceId: 'ws-lean', version: 1 },
          { panel: 'ed-sample' }
        )
        assert.equal(reg.status, 'resolved')
        assert.equal(reg.identity?.relativePath, 'Sample.lean')

        // Poll briefly for Lean elaboration to settle
        let defRes = await worker.request(
          'lean.definition',
          { line: swapLine, character: swapChar, openIfCrossFile: true },
          { panel: 'ed-sample' }
        )
        for (let i = 0; i < 40 && defRes.kind === 'none'; i++) {
          await new Promise((r) => setTimeout(r, 150))
          defRes = await worker.request(
            'lean.definition',
            { line: swapLine, character: swapChar, openIfCrossFile: true },
            { panel: 'ed-sample' }
          )
        }
        assert.equal(defRes.kind, 'opened-workspace-file')
        assert.equal(defRes.location?.relativePath, 'Sample/Helper.lean')
        assert.equal(host.callsOf('editor.open').length, 1)

        const goal = await worker.request(
          'lean.plainGoal',
          { line: tacticLine, character: tacticChar },
          { panel: 'ed-sample' }
        )
        assert.ok(goal !== null && goal.goals.length > 0)

        // Unissued arbitrary external file URI must be refused by lean.readExternalFile and lean.openLocation
        const unissuedPeek = await worker.request(
          'lean.readExternalFile',
          { uri: pathToFileURL(externalFile).href, line: 1, contextLines: 5 },
          { panel: 'ed-sample' }
        )
        assert.equal(unissuedPeek, null, 'Expected arbitrary unissued external URI to be refused')

        // Real Lean core definition (Nat -> Init/Prelude.lean) issues external peek token and allows follow-up expand
        const natLine = lines.findIndex((l) => l.includes('def examplePair : Pair Nat'))
        const natChar = lines[natLine].indexOf('Nat') + 1
        const extDef = await worker.request(
          'lean.definition',
          { line: natLine, character: natChar, openIfCrossFile: true },
          { panel: 'ed-sample' }
        )
        assert.equal(extDef.kind, 'external-file')
        assert.ok(extDef.peek && extDef.peek.lines.length > 0, 'Expected read-only peek snippet for Lean core Nat')

        const expandedPeek = await worker.request(
          'lean.readExternalFile',
          { uri: extDef.peek.uri, line: extDef.peek.line, contextLines: 20 },
          { panel: 'ed-sample' }
        )
        assert.ok(expandedPeek !== null && expandedPeek.lines.length > 0)
        assert.deepEqual(worker.refusals, [])
      } finally {
        await worker.deactivate()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
      rmSync(externalFile, { force: true })
    }
  })
})
