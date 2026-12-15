import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { assert, describe, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { FileIdentity } from '../src/file-identity'
import { LspManager } from '../src/lsp-manager'
import type { LeanDefinitionResult, LeanLocation } from '../src/protocol'
import * as workerModule from '../src/worker'

const workspaceId = 'navigation'
const fixture = path.resolve('test/fixtures/lean-sample')
const depPath = '.lake/packages/dep_pkg/DepPkg/Core.lean'

function tempDir() {
  return mkdtempSync(path.join(realpathSync(os.tmpdir()), 'orca-lean4-navigation-'))
}

function workspaceList(root: string) {
  return { workspaces: [{ id: workspaceId, name: 'Navigation', kind: 'folder', hostId: 'local', branch: null, path: root }], truncated: false }
}

function navigationHost(root: string, serverCommand: string) {
  return mockHost({ settings: { serverCommand }, results: {
    'workspace.list': workspaceList(root),
    'editor.open': { opened: true }
  } })
}

type HostCallInterceptor = (
  method: string,
  params: unknown,
  next: () => Promise<unknown>
) => Promise<unknown>

function wrapOrcaHost(orca: OrcaWorkerApi, intercept: () => HostCallInterceptor | undefined): OrcaWorkerApi {
  const host: OrcaWorkerApi['host'] = {
    call: ((method: string, params?: unknown) => {
      const next = () => (orca.host.call as (m: string, p?: unknown) => Promise<unknown>)(method, params)
      const fn = intercept()
      return fn ? fn(method, params, next) : next()
    }) as OrcaWorkerApi['host']['call'],
    has: (method) => orca.host.has(method)
  }
  return {
    get api() { return orca.api },
    get commands() { return orca.commands },
    get events() { return orca.events },
    get hooks() { return orca.hooks },
    host,
    get panels() { return orca.panels },
    get storage() { return orca.storage },
    get settings() { return orca.settings },
    get secrets() { return orca.secrets },
    get grantedCapabilities() { return orca.grantedCapabilities },
    log: (message) => orca.log(message)
  }
}

function mockCommand(repliesPath?: string) {
  const args = [process.execPath, path.resolve('test/mock-lsp-server.mjs')]
  if (repliesPath) args.push('--navigation-replies', repliesPath)
  return args.map((arg) => JSON.stringify(arg)).join(' ')
}

function range(line: number, start: number, end: number) {
  return { start: { line, character: start }, end: { line, character: end } }
}

function openInput({ uri, range: { start, end } }: LeanLocation) {
  return { uri, ...start, endLine: end.line, endCharacter: end.character }
}

function target(result: LeanDefinitionResult, kind: LeanDefinitionResult['kind']) {
  assert.equal(result.kind, kind, JSON.stringify(result))
  assert.ok(result.location)
  return result.location
}

const main = [
  'import Sample.Helper',
  'import DepPkg.Core',
  'open Sample',
  'def localDef : Pair Nat := ⟨1, 2⟩',
  'def useLocal := localDef',
  'def swapLocal (qPullback : Pair Nat) :=',
  '  Pair.swap qPullback',
  'def boxValue (b : Box) := Box.get b',
  ''
].join('\n')

function at(lineMarker: string, token: string) {
  const lines = main.split('\n')
  const line = lines.findIndex((text) => text.includes(lineMarker))
  assert.ok(line >= 0)
  const character = lines[line].indexOf(token)
  assert.ok(character >= 0)
  return { line, character: character + 1 }
}

function buildProject(root: string) {
  cpSync(fixture, root, { recursive: true })
  rmSync(path.join(root, '.lake'), { recursive: true, force: true })
  rmSync(path.join(root, 'lake-manifest.json'), { force: true })
  const pkg = path.join(root, '.lake/packages/dep_pkg')
  mkdirSync(path.join(pkg, 'DepPkg'), { recursive: true })
  writeFileSync(path.join(pkg, 'lakefile.toml'), 'name = "dep_pkg"\n[[lean_lib]]\nname = "DepPkg"\n')
  writeFileSync(path.join(root, depPath), 'structure Box where\n  val : Nat\n\ndef Box.get (b : Box) := b.val\n')
  writeFileSync(path.join(root, 'lakefile.toml'), '\n[[require]]\nname = "dep_pkg"\npath = ".lake/packages/dep_pkg"\n', { flag: 'a' })
  writeFileSync(path.join(root, 'Sample.lean'), main)
  const update = spawnSync('lake', ['update'], { cwd: root, encoding: 'utf8', timeout: 60_000 })
  assert.equal(update.status, 0, `${update.error ?? ''}\n${update.stdout}\n${update.stderr}`)
  const build = spawnSync('lake', ['build'], { cwd: root, encoding: 'utf8', timeout: 60_000 })
  assert.equal(build.status, 0, `${build.error ?? ''}\n${build.stdout}\n${build.stderr}`)
}

async function assertServerStopped(root: string) {
  if (process.platform === 'win32') return
  const pid = Number(readFileSync(path.join(root, 'navigation.pid'), 'utf8').trim())
  assert.ok(Number.isSafeInteger(pid) && pid > 1)
  const deadline = Date.now() + 2000
  while (true) {
    try {
      process.kill(-pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
    assert.ok(Date.now() < deadline, `Lean process group ${pid} survived worker deactivation`)
    await delay(25)
  }
}

describe('Lean navigation', () => {
  test('normalizes singleton and mixed replies, deduplicates canonical ranges, and scopes external grants to a binding', async () => {
    const dir = tempDir()
    try {
      const root = path.join(dir, 'workspace')
      mkdirSync(root)
      const text = 'structure Pair where\n  val : Nat\ndef pair : Pair Nat := ⟨1⟩\n#check pair\n#check choices\n#check self\n#check other\n'
      const sourceFile = path.join(root, 'Main.lean')
      writeFileSync(sourceFile, text)
      const sourceUri = pathToFileURL(sourceFile).href
      const external = path.join(dir, 'Prelude.lean')
      const alias = path.join(dir, 'Alias.lean')
      const privateFile = path.join(dir, 'Unissued.lean')
      writeFileSync(external, '  inductive Nat  \n')
      writeFileSync(privateFile, '-- unissued\n')
      symlinkSync(external, alias)
      const externalUri = pathToFileURL(external).href
      const aliasUri = pathToFileURL(alias).href
      const privateUri = pathToFileURL(privateFile).href
      const selection = range(0, 12, 15)
      const originRange = range(4, 7, 14)
      const selfRange = range(5, 0, 11)
      const replies = path.join(dir, 'replies.json')
      writeFileSync(replies, JSON.stringify({
        definition: { self: [{ uri: sourceUri, range: range(5, 0, 1) },
          { targetUri: sourceUri, targetRange: selfRange, targetSelectionRange: range(5, 0, 1) }] },
        typeDefinition: { other: { targetUri: sourceUri, targetRange: range(0, 0, 20), targetSelectionRange: range(0, 10, 14) } },
        declaration: { choices: [
          { targetUri: aliasUri, targetRange: range(0, 0, 17), targetSelectionRange: selection, originSelectionRange: originRange },
          { uri: externalUri, range: selection },
          { targetUri: externalUri, targetRange: range(0, 12, 16) }
        ] }
      }))
      const host = navigationHost(root, mockCommand(replies))
      const worker = await mountWorker(workerModule, { host })
      try {
        const bind = () => worker.request('lean.bindDocument', { workspaceId, relativePath: 'Main.lean', text, version: 1 })
        await bind()
        const self = await worker.request('lean.definition', { line: 5, character: 9 })
        assert.deepEqual(self, { kind: 'none', source: 'definition', message: 'Already at definition' })
        const fallback = await worker.request('lean.definition', { line: 6, character: 8 })
        assert.deepEqual(target(fallback, 'same-file').range, range(0, 10, 14))
        assert.equal(fallback.source, 'typeDefinition')
        const explicit = await worker.request('lean.openLocation', {
          uri: sourceUri, line: 0, character: 10, endLine: 1, endCharacter: 11, peekOnly: true
        })
        assert.deepEqual(target(explicit, 'external-file').range.end, { line: 1, character: 11 })
        const missing = { line: 90, character: 0 }
        assert.deepEqual(await worker.request('lean.definition', missing),
          { kind: 'none', source: 'definition', message: 'No definition found' })
        assert.deepEqual(await worker.request('lean.typeDefinition', missing),
          { kind: 'none', source: 'typeDefinition', message: 'No type definition found' })
        for (const method of ['lean.definition', 'lean.typeDefinition', 'lean.declaration', 'lean.peekDefinition'] as const) {
          await assert.rejects(worker.request(method, { line: -1, character: 0 }), /nonnegative/)
        }
        const use = { line: 3, character: 8 }
        const decl = await worker.request('lean.declaration', use)
        assert.deepEqual(target(decl, 'same-file').range, range(2, 4, 8))
        assert.deepEqual(decl.location?.originSelectionRange, range(3, 7, 11))
        assert.equal(decl.source, 'declaration')
        const multiple = await worker.request('lean.typeDefinition', use)
        assert.equal(multiple.kind, 'multiple')
        assert.deepEqual(multiple.locations?.map((loc) => loc.targetKind), ['workspace', 'external'])
        assert.equal(multiple.locations?.[0].preview, 'structure Pair where')
        assert.deepEqual(multiple.locations?.[0].targetRange?.end, { line: 1, character: 11 })
        const choices = { line: 4, character: 8 }
        const result = await worker.request('lean.declaration', choices)
        assert.equal(result.kind, 'multiple')
        assert.deepEqual(result.locations?.map((loc) => loc.uri), [externalUri, externalUri])
        assert.deepEqual(result.locations?.map((loc) => loc.range), [selection, range(0, 12, 16)])
        assert.deepEqual(result.locations?.[0].originSelectionRange, originRange)
        assert.deepEqual(result.locations?.map((loc) => loc.preview), ['inductive Nat', 'inductive Nat'])
        assert.equal((await worker.request('lean.readExternalFile', { uri: aliasUri }))?.targetKind, 'external')
        const opened = await worker.request('lean.openLocation', { ...openInput(result.locations![1]), peekOnly: true })
        assert.deepEqual(target(opened, 'external-file').range, range(0, 12, 16))
        assert.equal(opened.peek?.character, 12)
        rmSync(alias)
        symlinkSync(privateFile, alias)
        assert.equal(await worker.request('lean.readExternalFile', { uri: aliasUri }), null)
        assert.equal((await worker.request('lean.openLocation', { uri: aliasUri, ...use, peekOnly: true })).kind, 'none')
        assert.equal((await worker.request('lean.openLocation', { uri: privateUri, ...use })).kind, 'none')
        assert.equal(await worker.request('lean.readExternalFile', { uri: privateUri }), null)

        assert.deepEqual(host.callsOf('editor.open'), [])
        assert.deepEqual(worker.refusals, [])
      } finally {
        await worker.deactivate()
      }

      // Pause classification after the LSP reply and rebind the same panel to the same URI.
      // Drive FileIdentity and LspManager directly so no mockHost call is held open across concurrent worker.request calls.
      const raceHost = navigationHost(root, mockCommand(replies))
      let intercept: HostCallInterceptor | undefined
      let manager!: LspManager
      let identity!: FileIdentity
      const raceWorker = await mountWorker({
        default(orca) {
          const wrapped = wrapOrcaHost(orca, () => intercept)
          identity = new FileIdentity(wrapped)
          manager = new LspManager(wrapped, identity)
        },
        deactivate: () => manager.disposeAll()
      }, { host: raceHost })
      try {
        const bindPanel = async () => {
          const bound = await identity.bindManually('panel', { workspaceId, relativePath: 'Main.lean', text, version: 1 })
          manager.bind(bound.identity, text, 1)
        }
        await bindPanel()
        const choices = { line: 4, character: 8 }
        const granted = await manager.navigate('panel', choices, 'declaration')
        assert.equal(granted.kind, 'multiple')
        assert.equal((await manager.readExternalFileForPanel('panel', externalUri))?.targetKind, 'external')

        let entered!: () => void
        let release!: () => void
        const waiting = new Promise<void>((resolve) => { entered = resolve })
        const gate = new Promise<void>((resolve) => { release = resolve })
        intercept = (method, _params, next) => {
          if (method !== 'workspace.list') return next()
          intercept = undefined
          entered()
          return gate.then(next)
        }
        const old = manager.navigate('panel', choices, 'declaration')
        try {
          await Promise.race([waiting, old.then(() => { throw new Error('Lookup finished before workspace classification') })])
          await bindPanel()
        } finally {
          release()
        }
        assert.equal((await old).kind, 'none')
        assert.equal(await manager.readExternalFileForPanel('panel', externalUri), null)
        assert.equal(await manager.readExternalFileForPanel('panel', privateUri), null)
        assert.deepEqual(raceHost.callsOf('editor.open'), [])
        assert.deepEqual(raceWorker.refusals, [])
      } finally {
        await raceWorker.deactivate()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('peeks unsaved text in another editor and sends the full selection when opening it', async () => {
    const root = tempDir()
    try {
      const text = '#check helper\n#check choices\n'
      const helper = 'def helper := 0\n'
      const edited = 'def helper := 42 -- unsaved\n'
      const library = 'def library := 1\n'
      const helperUri = pathToFileURL(path.join(root, 'Helper.lean')).href
      const depUri = pathToFileURL(path.join(root, depPath)).href
      mkdirSync(path.dirname(path.join(root, depPath)), { recursive: true })
      writeFileSync(path.join(root, 'Main.lean'), text)
      writeFileSync(path.join(root, 'Helper.lean'), helper)
      writeFileSync(path.join(root, depPath), library)
      const replies = path.join(root, 'replies.json')
      writeFileSync(replies, JSON.stringify({
        typeDefinition: { choices: [{ uri: helperUri, range: range(0, 4, 10) }, { uri: depUri, range: range(0, 4, 11) }] },
        declaration: { helper: { uri: helperUri, range: range(0, 4, 10) } }
      }))
      const host = navigationHost(root, mockCommand(replies))
      // The kit exposes one editor instance. Bind two panels to the same worker manager.
      let manager!: LspManager
      let identity!: FileIdentity
      const worker = await mountWorker({
        default(orca) {
          identity = new FileIdentity(orca)
          manager = new LspManager(orca, identity)
        },
        deactivate: () => manager.disposeAll()
      }, { host })
      try {
        const bind = async (panel: string, relativePath: string, text: string) => {
          const result = await identity.bindManually(panel, { workspaceId, relativePath, text, version: 1 })
          manager.bind(result.identity, text, 1)
        }
        await bind('source', 'Main.lean', text)
        await bind('destination', 'Helper.lean', helper)
        manager.change('destination', edited, 2)
        const multi = await manager.navigate('source', { line: 1, character: 9 }, 'typeDefinition')
        assert.deepEqual(multi.locations?.map((loc) => [loc.targetKind, loc.preview]),
          [['workspace', edited.trim()], ['dependency', library.trim()]])
        const dependency = await manager.readExternalFileForPanel('source', depUri)
        assert.equal(dependency?.targetKind, 'dependency')
        assert.equal(await manager.readExternalFileForPanel('destination', depUri), null)
        const use = { line: 0, character: 9 }
        const peek = await manager.navigate('source', use, 'peekDefinition')
        assert.equal(target(peek, 'external-file').relativePath, 'Helper.lean')
        assert.equal(peek.peek?.lines[0], edited.trim())
        const expanded = await manager.readExternalFileForPanel('source', helperUri)
        assert.equal(expanded?.lines[0], edited.trim())
        const unopened = await manager.navigate('source', use, 'definition', { openIfCrossFile: false })
        assert.equal(unopened.kind, 'none')
        assert.deepEqual(host.callsOf('editor.open'), [])

        const loc = target(await manager.navigate('source', use, 'declaration'), 'opened-workspace-file')
        assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId, path: 'Helper.lean' }])
        assert.deepEqual(worker.posts.filter((post) => post.event === 'lean.jumpTo'), [
          { panel: 'destination', event: 'lean.jumpTo', payload: openInput(loc) }
        ])
        assert.deepEqual(worker.refusals, [])
      } finally {
        await worker.deactivate()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('navigates real Lean 4.35.0 binders, workspace definitions, Lake dependencies, and core', async () => {
    const root = tempDir()
    try {
      buildProject(root)
      // StdioLspClient gives the launcher its own process group. Check the entire group after shutdown.
      const serverCommand = process.platform === 'win32' ? '' : `sh -c 'echo $$ > navigation.pid && exec lake env lean --server'`
      const host = navigationHost(root, serverCommand)
      const worker = await mountWorker(workerModule, { host })
      try {
        const reg = await worker.request('lean.registerDocument', { workspaceId, text: main, version: 1 })
        assert.equal(reg.identity?.relativePath, 'Sample.lean')
        const binder = at('def swapLocal', 'qPullback')
        const use = at('  Pair.swap', 'qPullback')
        const decl = at('def localDef', 'localDef')
        const localUse = at('def useLocal', 'localDef')
        const swap = at('  Pair.swap', 'swap')
        const box = at('def boxValue', 'Box')
        const get = at('def boxValue', 'get')
        const nat = at('def localDef', 'Nat')
        for (const [method, pos, source] of [
          ['lean.definition', binder, 'typeDefinition'], ['lean.typeDefinition', use, 'typeDefinition'],
          ['lean.definition', decl, 'typeDefinition'], ['lean.peekDefinition', binder, 'peekDefinition']
        ] as const) {
          const result = await worker.request(method, pos)
          assert.equal(result.kind, 'multiple', JSON.stringify(result))
          assert.equal(result.source, source)
          assert.equal(result.locations?.length, 2)
          const pair = result.locations?.find((loc) => loc.targetKind === 'workspace')
          const core = result.locations?.find((loc) => loc.targetKind === 'external')
          assert.equal(pair?.relativePath, 'Sample/Helper.lean')
          assert.equal(pair?.workspaceId, workspaceId)
          assert.equal(pair?.isExternal, false)
          assert.match(pair?.preview ?? '', /structure Pair/)
          assert.match(core?.uri ?? '', /Init\/Prelude\.lean$/)
          assert.equal(core?.isExternal, true)
          assert.match(core?.preview ?? '', /inductive Nat/)
        }
        const same = target(await worker.request('lean.definition', use), 'same-file')
        assert.equal(same.range.start.line, binder.line)
        assert.equal(same.range.start.character, binder.character - 1)
        assert.deepEqual(same.originSelectionRange?.start, { ...use, character: use.character - 1 })
        // Trailing caret right after the final character of `qPullback` binder also falls back to typeDefinition
        const binderEnd = { line: binder.line, character: same.range.end.character }
        const trailingTypeDefs = await worker.request('lean.definition', binderEnd)
        assert.equal(trailingTypeDefs.kind, 'multiple')
        assert.equal(trailingTypeDefs.source, 'typeDefinition')
        const local = target(await worker.request('lean.definition', localUse), 'same-file')
        assert.equal(local.range.start.line, decl.line)
        assert.ok(local.targetRange)
        assert.deepEqual(target(await worker.request('lean.declaration', localUse), 'same-file').range, local.range)
        assert.deepEqual(await worker.request('lean.declaration', { line: 8, character: 0 }),
          { kind: 'none', source: 'declaration', message: 'No declaration found' })

        const edited = main.replace('Pair.swap qPullback', 'Pair.swap qPullback -- unsaved')
        await worker.request('lean.didChange', { text: edited, version: 2 })
        for (const [pos, kind, content] of [
          [use, 'workspace', 'qPullback -- unsaved'], [swap, 'workspace', 'def Pair.swap'],
          [box, 'dependency', 'structure Box'], [nat, 'external', 'inductive Nat']
        ] as const) {
          const result = await worker.request('lean.peekDefinition', pos)
          const location = target(result, 'external-file')
          assert.equal(result.source, 'peekDefinition')
          assert.equal(location.targetKind, kind)
          assert.equal(result.peek?.targetKind, kind)
          assert.equal(result.peek?.relativePath, location.relativePath)
          assert.equal(result.peek?.workspaceId, location.workspaceId)
          assert.ok(result.peek?.lines.some((line) => line.includes(content)), JSON.stringify(result))
          const expanded = await worker.request('lean.readExternalFile', { uri: location.uri, line: location.range.start.line, contextLines: 60 })
          assert.ok(expanded?.lines.some((line) => line.includes(content)))
        }
        assert.deepEqual(host.callsOf('editor.open'), [])

        const external = await worker.request('lean.definition', nat)
        assert.equal(target(external, 'external-file').targetKind, 'external')
        assert.ok(external.peek?.lines.length)
        // Dependency targets open in the read-only peek by default with no editor.open call.
        const dependency = await worker.request('lean.definition', box)
        const depLoc = target(dependency, 'external-file')
        assert.equal(depLoc.targetKind, 'dependency')
        assert.equal(depLoc.relativePath, depPath)
        assert.equal(dependency.peek?.targetKind, 'dependency')
        assert.ok(dependency.peek?.lines.some((line) => line.includes('structure Box')))
        assert.deepEqual(host.callsOf('editor.open'), [])
        // Explicit openInEditor: true opens a dependency via editor.open.
        const openedDep = await worker.request('lean.openLocation', { ...openInput(depLoc), openInEditor: true })
        assert.equal(target(openedDep, 'opened-workspace-file').targetKind, 'dependency')
        const getPeek = await worker.request('lean.definition', get)
        const getLoc = target(getPeek, 'external-file')
        assert.equal(getLoc.targetKind, 'dependency')
        assert.equal(host.callsOf('editor.open').length, 1)
        // Explicit openInEditor: true falls back to the read-only peek when editor.open rejects.
        host.respond('editor.open', () => { throw hostError('unavailable', 'Cannot open a hidden .lake path') })
        const fallback = await worker.request('lean.openLocation', { ...openInput(getLoc), openInEditor: true })
        assert.equal(target(fallback, 'external-file').relativePath, depPath)
        assert.equal(fallback.peek?.targetKind, 'dependency')
        assert.equal(fallback.message, 'Opened dependency in read-only peek')
        assert.ok(fallback.peek?.lines.some((line) => line.includes('def Box.get')))
        const depText = readFileSync(path.join(root, depPath), 'utf8')
        const dep = await worker.request('lean.bindDocument', { workspaceId, relativePath: depPath, text: depText, version: 3 })
        assert.equal(dep.pendingJump, null)

        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'Sample.lean', text: edited, version: 4 })
        host.respond('editor.open', { opened: true })
        const workspace = target(await worker.request('lean.definition', swap), 'opened-workspace-file')
        assert.equal(workspace.targetKind, 'workspace')
        assert.deepEqual(host.callsOf('editor.open'), [
          { workspaceId, path: depPath }, { workspaceId, path: depPath }, { workspaceId, path: 'Sample/Helper.lean' }
        ])
        // Same-frame navigation reuse: replacing Sample.lean in the same panel with Sample/Helper.lean
        // must preserve and consume the queued destination pendingJump.
        const helperText = readFileSync(path.join(root, 'Sample/Helper.lean'), 'utf8')
        const sampleUri = pathToFileURL(path.join(root, 'Sample.lean')).href
        const sameFrameJump = await worker.request('lean.syncReplacedDocument', {
          text: helperText,
          version: 5,
          expectedUri: sampleUri,
          workspaceId
        })
        assert.equal(sameFrameJump.action, 'rebound')
        assert.equal(sameFrameJump.identity?.relativePath, 'Sample/Helper.lean')
        assert.equal(sameFrameJump.identity?.resolutionTier, 'pending-open')
        assert.deepEqual(sameFrameJump.pendingJump, openInput(workspace))

        // Real Lean 4.35.0 regression: bind to dependency file A (DepPkg/Core.lean), replace with
        // workspace file B (Sample.lean, which imports DepPkg.Core). Lean must rebind cleanly,
        // never report "module imports itself", and publish diagnostics under Sample.lean's URI.
        const depUri = pathToFileURL(path.join(root, depPath)).href
        await worker.request('lean.bindDocument', { workspaceId, relativePath: depPath, text: depText, version: 6 })
        const rebound = await worker.request('lean.syncReplacedDocument', {
          text: main,
          version: 7,
          expectedUri: depUri,
          workspaceId
        })
        assert.equal(rebound.action, 'rebound')
        assert.equal(rebound.identity?.relativePath, 'Sample.lean')
        assert.equal(rebound.identity?.uri, sampleUri)
        // A stale didChange carrying the old dependency URI must be ignored.
        const staleEdit = await worker.request('lean.didChange', {
          text: main + '\n#check stale_old_uri_error\n',
          version: 8,
          expectedUri: depUri
        })
        assert.equal(staleEdit.ok, false)
        // Navigation still works on Sample.lean after rebind (no fatal self-import abort).
        const afterRebind = await worker.request('lean.definition', box)
        assert.equal(target(afterRebind, 'external-file').relativePath, depPath)
        // An error edited under Sample.lean's URI produces diagnostics for Sample.lean, never DepPkg/Core.lean.
        const postStart = worker.posts.length
        const brokenSample = main + '\ndef brokenDiag : Nat := "not a nat"\n'
        const applied = await worker.request('lean.didChange', {
          text: brokenSample,
          version: 9,
          expectedUri: sampleUri
        })
        assert.equal(applied.ok, true)
        const deadline = Date.now() + 8_000
        let sampleErrorSeen = false
        while (Date.now() < deadline) {
          const recentDiagPosts = worker.posts
            .slice(postStart)
            .filter((post) => post.event === 'lean.diagnostics')
            .map((post) => post.payload as { uri: string; diagnostics: { severity: string; message: string }[] })
          for (const payload of recentDiagPosts) {
            for (const diag of payload.diagnostics) {
              assert.ok(!/module imports itself/i.test(diag.message), diag.message)
            }
            if (payload.uri === sampleUri && payload.diagnostics.some((d) => d.severity === 'error')) {
              sampleErrorSeen = true
            }
            assert.notEqual(payload.uri, depUri, 'Diagnostics for Sample.lean must never appear under DepPkg/Core.lean')
          }
          if (sampleErrorSeen) break
          await delay(50)
        }
        assert.equal(sampleErrorSeen, true, 'Expected Lean error diagnostic under Sample.lean URI')
        assert.deepEqual(worker.refusals, [])
      } finally {
        await worker.deactivate()
      }
      await assertServerStopped(root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('cancels in-flight cross-file pending jump when source panel closes or a newer navigation supersedes it', async () => {
    const root = tempDir()
    try {
      const mainPath = path.join(root, 'Main.lean')
      const helperPath = path.join(root, 'Helper.lean')
      const otherPath = path.join(root, 'Other.lean')
      const mainText = 'import Helper\ndef main := helperVal\n'
      const helperText = 'def helperVal : Nat := 1\n'
      const otherText = 'def otherVal : Nat := 2\n'
      writeFileSync(mainPath, mainText, 'utf8')
      writeFileSync(helperPath, helperText, 'utf8')
      writeFileSync(otherPath, otherText, 'utf8')
      const helperUri = pathToFileURL(helperPath).href
      const otherUri = pathToFileURL(otherPath).href

      const host = navigationHost(root, mockCommand())
      let intercept: HostCallInterceptor | undefined
      let identity!: FileIdentity
      let manager!: LspManager
      const worker = await mountWorker({
        default(orca) {
          const wrapped = wrapOrcaHost(orca, () => intercept)
          identity = new FileIdentity(wrapped)
          manager = new LspManager(wrapped, identity)
        },
        deactivate: () => manager.disposeAll()
      }, { host })
      try {
        const registerPanel = async (panelId: string, text: string) => {
          const reg = await identity.register(panelId, { text, workspaceId, version: 1 })
          assert.equal(reg.status, 'resolved')
          assert.ok(reg.identity)
          manager.bind(reg.identity, text, 1)
          return reg
        }
        const closePanel = (panelId: string) => {
          identity.panels.delete(panelId)
          manager.close(panelId)
        }
        const pauseNextOpen = () => {
          let started!: () => void
          let release!: () => void
          const startedPromise = new Promise<void>((resolve) => { started = resolve })
          const gate = new Promise<void>((resolve) => { release = resolve })
          intercept = (method, _params, next) => {
            if (method !== 'editor.open') return next()
            intercept = undefined
            started()
            return gate.then(next)
          }
          return { startedPromise, release }
        }

        // Case 1: source panel closes while editor.open is still in flight.
        await registerPanel('src-panel', mainText)
        const closePause = pauseNextOpen()
        const closePendingOpen = manager.openLocation('src-panel', helperUri, range(0, 4, 13))
        try {
          await Promise.race([
            closePause.startedPromise,
            closePendingOpen.then((res) => { throw new Error(`openLocation finished before editor.open: ${JSON.stringify(res)}`) })
          ])
          closePanel('src-panel')
          const destReg = await identity.register('dest-panel', { text: helperText, workspaceId, version: 1 })
          assert.equal(destReg.status, 'resolved')
          assert.equal(destReg.identity?.resolutionTier, 'content-hash')
          assert.equal(destReg.pendingJump, null, 'Expected stale pending jump to be cancelled synchronously on source close')
        } finally {
          closePause.release()
        }
        const closeStaleResult = await closePendingOpen
        assert.equal(closeStaleResult.kind, 'none')
        closePanel('dest-panel')

        // Case 2: a newer navigation on the same source panel supersedes the in-flight editor.open.
        await registerPanel('src-panel', mainText)
        const supersedePause = pauseNextOpen()
        const supersededOpen = manager.openLocation('src-panel', helperUri, range(0, 4, 13))
        try {
          await Promise.race([
            supersedePause.startedPromise,
            supersededOpen.then((res) => { throw new Error(`openLocation finished before editor.open: ${JSON.stringify(res)}`) })
          ])
          const newerRange = range(0, 4, 12)
          const newerOpen = await manager.openLocation('src-panel', otherUri, newerRange)
          assert.equal(newerOpen.kind, 'opened-workspace-file')
          const helperReg = await identity.register('dest-helper', { text: helperText, workspaceId, version: 1 })
          assert.equal(helperReg.status, 'resolved')
          assert.equal(helperReg.identity?.resolutionTier, 'content-hash')
          assert.equal(helperReg.pendingJump, null, 'Expected superseded pending jump to be cancelled synchronously')
          const otherReg = await identity.register('dest-other', { text: otherText, workspaceId, version: 1 })
          assert.equal(otherReg.status, 'resolved')
          assert.equal(otherReg.identity?.resolutionTier, 'pending-open')
          assert.deepEqual(otherReg.pendingJump, { uri: otherUri, line: 0, character: 4, endLine: 0, endCharacter: 12 })
        } finally {
          supersedePause.release()
        }
        const supersededResult = await supersededOpen
        assert.equal(supersededResult.kind, 'none')
        assert.deepEqual(host.callsOf('editor.open'), [
          { workspaceId, path: 'Helper.lean' },
          { workspaceId, path: 'Other.lean' },
          { workspaceId, path: 'Helper.lean' }
        ])
        assert.deepEqual(worker.refusals, [])
      } finally {
        await worker.deactivate()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('rebinds on replaced cross-file text, keeps same-file outside edits, and guards didChange with expectedUri', async () => {
    const root = tempDir()
    try {
      const fileAPath = path.join(root, 'FileA.lean')
      const fileBPath = path.join(root, 'FileB.lean')
      const depFilePath = path.join(root, depPath)
      const textA = 'import FileB\ndef alpha := 1\n'
      const textB = 'def beta := 2\n'
      const textDep = 'structure DepBox where\n  val : Nat\n'
      mkdirSync(path.dirname(depFilePath), { recursive: true })
      writeFileSync(fileAPath, textA, 'utf8')
      writeFileSync(fileBPath, textB, 'utf8')
      writeFileSync(depFilePath, textDep, 'utf8')
      const uriA = pathToFileURL(fileAPath).href
      const uriB = pathToFileURL(fileBPath).href
      const uriDep = pathToFileURL(depFilePath).href

      // 1. Worker-level checks: expectedUri guard, same-file outside edit, cross-file rebind, dependency rebind.
      const host = navigationHost(root, mockCommand())
      const worker = await mountWorker(workerModule, { host })
      try {
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileA.lean', text: textA, version: 1 })
        // Mismatched expectedUri is rejected without mutating the bound document.
        const ignored = await worker.request('lean.didChange', { text: textB, version: 2, expectedUri: uriB })
        assert.equal(ignored.ok, false)
        assert.equal(ignored.version, 1)
        const matching = await worker.request('lean.didChange', {
          text: 'import FileB\ndef alpha := 10\n',
          version: 2,
          expectedUri: uriA
        })
        assert.equal(matching.ok, true)

        // Outside edit of FileA.lean on disk keeps the binding on FileA.lean.
        const outsideA = 'import FileB\ndef alpha := 99\n'
        writeFileSync(fileAPath, outsideA, 'utf8')
        const keptDisk = await worker.request('lean.syncReplacedDocument', {
          text: outsideA,
          version: 3,
          expectedUri: uriA,
          workspaceId
        })
        assert.equal(keptDisk.action, 'kept')
        assert.equal(keptDisk.identity?.uri, uriA)

        // Three-way merged outside edit of FileA.lean (differs from disk, keeps header) stays bound to FileA.lean.
        const mergedA = 'import FileB\ndef alpha := 99\ndef extraLocal := 1\n'
        const keptMerged = await worker.request('lean.syncReplacedDocument', {
          text: mergedA,
          version: 4,
          expectedUri: uriA,
          workspaceId
        })
        assert.equal(keptMerged.action, 'kept')
        assert.equal(keptMerged.identity?.uri, uriA)

        // Replacing with FileB.lean's exact text rebinds to FileB.lean instead of sending it under FileA.lean.
        const reboundB = await worker.request('lean.syncReplacedDocument', {
          text: textB,
          version: 5,
          expectedUri: uriA,
          workspaceId
        })
        assert.equal(reboundB.action, 'rebound')
        assert.equal(reboundB.identity?.uri, uriB)
        assert.equal(reboundB.identity?.relativePath, 'FileB.lean')
        // Verify LSP document symbols reflect FileB.lean (`beta`), not FileA.lean (`alpha`).
        const symsB = await worker.request('lean.documentSymbols', {})
        assert.ok(symsB.symbols.some((s) => s.name === 'beta'), JSON.stringify(symsB))
        assert.ok(!symsB.symbols.some((s) => s.name === 'alpha'), JSON.stringify(symsB))

        // Replacing with a .lake/packages dependency file's exact text rebinds to the dependency.
        const reboundDep = await worker.request('lean.syncReplacedDocument', {
          text: textDep,
          version: 6,
          expectedUri: uriB,
          workspaceId
        })
        assert.equal(reboundDep.action, 'rebound')
        assert.equal(reboundDep.identity?.uri, uriDep)
        assert.equal(reboundDep.identity?.relativePath, depPath)

        // Obsolete sync requests (stale version or mismatched expectedUri) must not rebind the panel.
        const obsoleteVersion = await worker.request('lean.syncReplacedDocument', {
          text: textB,
          version: 2,
          expectedUri: uriDep,
          workspaceId
        })
        assert.equal(obsoleteVersion.action, 'kept')
        assert.equal(obsoleteVersion.identity?.uri, uriDep)
        const obsoleteUri = await worker.request('lean.syncReplacedDocument', {
          text: textB,
          version: 7,
          expectedUri: uriA,
          workspaceId
        })
        assert.equal(obsoleteUri.action, 'kept')
        assert.equal(obsoleteUri.identity?.uri, uriDep)

        // Ambiguous two-copy replacement text must unbind instead of forwarding under the old URI.
        const dupText = 'public import DepPkg.Core\ndef duplicateDef := 7\n'
        writeFileSync(path.join(root, 'Copy1.lean'), dupText, 'utf8')
        writeFileSync(path.join(root, 'Copy2.lean'), dupText, 'utf8')
        const ambiguous = await worker.request('lean.syncReplacedDocument', {
          text: dupText,
          version: 8,
          expectedUri: uriDep,
          workspaceId
        })
        assert.equal(ambiguous.action, 'unresolved')
        assert.equal(ambiguous.status, 'ambiguous')
        assert.equal(ambiguous.identity, null)
        assert.equal(ambiguous.candidates.length, 2)
        // Old URI was closed in LSP (no symbols under DepPkg/Core.lean).
        assert.deepEqual((await worker.request('lean.documentSymbols', {})).symbols, [])

        // Unidentified replacement text sharing only multiline license comments or boilerplate,
        // or self-importing across newlines / block comments / quoted module names («FileA»),
        // must unbind instead of forwarding.
        const boilerA = '/-\nCopyright (c) 2026 Example.\nAll rights reserved.\n-/\nimport Init\nnamespace Shared\ndef alpha := 99\nend Shared\n'
        writeFileSync(fileAPath, boilerA, 'utf8')
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileA.lean', text: boilerA, version: 9 })
        const unknown = await worker.request('lean.syncReplacedDocument', {
          text: '/-\nCopyright (c) 2026 Example.\nAll rights reserved.\n-/\npublic import/-c-/«FileA»\nimport Init\nnamespace Shared\ndef completelyUnrelated := 999\nend Shared\n',
          version: 10,
          expectedUri: uriA,
          workspaceId
        })
        assert.equal(unknown.action, 'unresolved')
        assert.equal(unknown.status, 'unresolved')
        assert.equal(unknown.identity, null)
        assert.deepEqual((await worker.request('lean.documentSymbols', {})).symbols, [])

        // Multiline `import\nFileA` self-import must also unbind even if another line matches.
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileA.lean', text: boilerA, version: 11 })
        const multilineSelfImport = await worker.request('lean.syncReplacedDocument', {
          text: 'import\nFileA\ndef alpha := 99\n',
          version: 12,
          expectedUri: uriA,
          workspaceId
        })
        assert.equal(multilineSelfImport.action, 'unresolved')
        assert.equal(multilineSelfImport.identity, null)

        // Lake srcDir self-import (`LeanSrc/SubOld.lean` imported as `Old` / `SubOld` with bare
        // `module` line) must unbind instead of forwarding under LeanSrc/SubOld.lean.
        const srcDirFile = path.join(root, 'LeanSrc/SubOld.lean')
        mkdirSync(path.dirname(srcDirFile), { recursive: true })
        const srcDirText = 'module\ndef oldDecl := 1\n'
        writeFileSync(srcDirFile, srcDirText, 'utf8')
        const uriSrcDir = pathToFileURL(srcDirFile).href
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'LeanSrc/SubOld.lean', text: srcDirText, version: 13 })
        const srcDirSelfImport = await worker.request('lean.syncReplacedDocument', {
          text: 'module\nimport SubOld\ndef otherDecl := 2\n',
          version: 14,
          expectedUri: uriSrcDir,
          workspaceId
        })
        assert.equal(srcDirSelfImport.action, 'unresolved')
        assert.equal(srcDirSelfImport.identity, null)

        // Quoted keyword-named module (`public import «all»` against `all.lean`) must unbind.
        const allModPath = path.join(root, 'all.lean')
        const allModText = 'def allVal := 1\n'
        writeFileSync(allModPath, allModText, 'utf8')
        const uriAllMod = pathToFileURL(allModPath).href
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'all.lean', text: allModText, version: 15 })
        const quotedAllSelfImport = await worker.request('lean.syncReplacedDocument', {
          text: 'public import «all»\ndef allVal := 1\n',
          version: 16,
          expectedUri: uriAllMod,
          workspaceId
        })
        assert.equal(quotedAllSelfImport.action, 'unresolved')
        assert.equal(quotedAllSelfImport.identity, null)

        // Quoted module name containing `--` (`public import «Old--Copy»` against `Old--Copy.lean`)
        // must not have `--` stripped as a line comment and must unbind.
        const dashModPath = path.join(root, 'Old--Copy.lean')
        const dashModText = 'def dashVal := 1\n'
        writeFileSync(dashModPath, dashModText, 'utf8')
        const uriDashMod = pathToFileURL(dashModPath).href
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'Old--Copy.lean', text: dashModText, version: 17 })
        const quotedDashSelfImport = await worker.request('lean.syncReplacedDocument', {
          text: 'public import «Old--Copy»\ndef dashVal := 1\n',
          version: 18,
          expectedUri: uriDashMod,
          workspaceId
        })
        assert.equal(quotedDashSelfImport.action, 'unresolved')
        assert.equal(quotedDashSelfImport.identity, null)

        // Distinct quoted module segment (`import Foo.«A.B»` inside `Foo/A/B.lean`) must NOT be
        // misclassified as a self-import during a same-file merge.
        const segPath = path.join(root, 'Foo/A/B.lean')
        mkdirSync(path.dirname(segPath), { recursive: true })
        const segDisk = 'def segDef := 1\n'
        writeFileSync(segPath, segDisk, 'utf8')
        const uriSeg = pathToFileURL(segPath).href
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'Foo/A/B.lean', text: segDisk, version: 19 })
        const segMerge = await worker.request('lean.syncReplacedDocument', {
          text: 'import Foo.«A.B»\ndef segDef := 1\ndef segExtra := 2\n',
          version: 20,
          expectedUri: uriSeg,
          workspaceId
        })
        assert.equal(segMerge.action, 'kept')
        assert.equal(segMerge.identity?.uri, uriSeg)

        // String literal containing "import Wording" in a same-file merge must NOT trigger self-import.
        const wordingPath = path.join(root, 'Wording.lean')
        const wordingDisk = 'def intro := "hello"\n'
        writeFileSync(wordingPath, wordingDisk, 'utf8')
        const uriWording = pathToFileURL(wordingPath).href
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'Wording.lean', text: wordingDisk, version: 21 })
        const wordingMerge = await worker.request('lean.syncReplacedDocument', {
          text: 'def intro := "hello"\ndef prompt := "Please import Wording before continuing"\n',
          version: 22,
          expectedUri: uriWording,
          workspaceId
        })
        assert.equal(wordingMerge.action, 'kept')
        assert.equal(wordingMerge.identity?.uri, uriWording)

        // Initial registration with inline comment in header matches candidate of equal byte length.
        const inlineCommentPath = path.join(root, 'InlineComment.lean')
        const inlineCommentDisk = 'import Init /- c -/\ndef inlineDef := 100\n'
        const inlineCommentEdited = 'import Init /- c -/\ndef inlineDef := 200\n'
        writeFileSync(inlineCommentPath, inlineCommentDisk, 'utf8')
        await worker.request('lean.didClose', {})
        const inlineReg = await worker.request('lean.registerDocument', {
          workspaceId,
          text: inlineCommentEdited,
          version: 1
        })
        assert.equal(inlineReg.status, 'resolved')
        assert.equal(inlineReg.identity?.relativePath, 'InlineComment.lean')
        assert.equal(inlineReg.identity?.resolutionTier, 'fuzzy-header')

        // Colliding byte-identical outside edit + pending jump from the same source URI:
        // when BOTH FileA.lean on disk AND an active pending jump from FileA.lean to FileB.lean
        // match the replacement text, refuse to guess between them (unbind as ambiguous so edits
        // can never leak to the wrong URI), while leaving FileB's pending jump available.
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileA.lean', text: boilerA, version: 23 })
        const openedOtherTab = await worker.request('lean.openLocation', { uri: uriB, line: 0, character: 4 })
        assert.equal(openedOtherTab.kind, 'opened-workspace-file')
        writeFileSync(fileAPath, textB, 'utf8')
        const ambiguousCollision = await worker.request('lean.syncReplacedDocument', {
          text: textB,
          version: 24,
          expectedUri: uriA,
          workspaceId
        })
        assert.equal(ambiguousCollision.action, 'unresolved')
        assert.equal(ambiguousCollision.status, 'ambiguous')
        assert.equal(ambiguousCollision.identity, null)
        assert.deepEqual(
          ambiguousCollision.candidates.map((c) => c.uri).sort(),
          [uriA, uriB].sort()
        )
        // Picking FileB.lean manually still consumes the preserved pending jump.
        const pickedB = await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileB.lean', text: textB, version: 25 })
        assert.deepEqual(pickedB.pendingJump, { uri: uriB, line: 0, character: 4, endLine: 0, endCharacter: 4 })

        // A completed jump originated by FileA must NOT hijack FileC's three-way merge even if
        // FileB's disk has changed since FileA queued the jump.
        const fileCPath = path.join(root, 'FileC.lean')
        const textC = 'def gammaC := 3\n'
        const mergeC = 'def gammaC := 3\ndef mergedLine := 4\n'
        writeFileSync(fileAPath, boilerA, 'utf8')
        writeFileSync(fileBPath, mergeC, 'utf8')
        writeFileSync(fileCPath, textC, 'utf8')
        const uriC = pathToFileURL(fileCPath).href
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileA.lean', text: boilerA, version: 26 })
        const openedBFromA = await worker.request('lean.openLocation', { uri: uriB, line: 0, character: 4 })
        assert.equal(openedBFromA.kind, 'opened-workspace-file')
        // FileB changes on disk so the detached jump's contentHash is now stale.
        writeFileSync(fileBPath, textB, 'utf8')
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileC.lean', text: textC, version: 27 })
        const keptCMerge = await worker.request('lean.syncReplacedDocument', {
          text: mergeC,
          version: 28,
          expectedUri: uriC,
          workspaceId
        })
        assert.equal(keptCMerge.action, 'kept')
        assert.equal(keptCMerge.identity?.uri, uriC)

        // Three-way merge on FileC combining an unsaved import + declaration edit (differing from
        // disk) with an outside import edit must still be recognized as a plausible same-file merge
        // via previousText and unbind as ambiguous rather than hijacking to a pending FileB jump.
        const prevDirtyC = 'import Init\ndef gammaLocal := 30\n'
        const mergedImportsC = 'import Init\nimport Std\ndef gammaLocal := 30\n'
        writeFileSync(fileCPath, 'import Std\ndef gammaC := 3\n', 'utf8')
        writeFileSync(fileBPath, mergedImportsC, 'utf8')
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileC.lean', text: prevDirtyC, version: 29 })
        const openedBFromC = await worker.request('lean.openLocation', { uri: uriB, line: 0, character: 4 })
        assert.equal(openedBFromC.kind, 'opened-workspace-file')
        const ambiguousMerge = await worker.request('lean.syncReplacedDocument', {
          text: mergedImportsC,
          version: 30,
          expectedUri: uriC,
          workspaceId
        })
        assert.equal(ambiguousMerge.action, 'unresolved')
        assert.equal(ambiguousMerge.status, 'ambiguous')
        assert.equal(ambiguousMerge.identity, null)
        assert.deepEqual(ambiguousMerge.candidates.map((c) => c.uri).sort(), [uriB, uriC].sort())

        // Same three-way merge arriving before the editor's 120ms didChange debounce fires:
        // worker only holds the pre-edit FileC text, while the editor supplies previousText +
        // previousUri from its unsent local draft; worker must still fail closed as ambiguous.
        const initialC = 'import Init\ndef gammaC := 3\n'
        writeFileSync(fileCPath, 'import Std\ndef gammaC := 3\n', 'utf8')
        writeFileSync(fileBPath, mergedImportsC, 'utf8')
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileC.lean', text: initialC, version: 31 })
        const openedBFromDebouncedC = await worker.request('lean.openLocation', { uri: uriB, line: 0, character: 4 })
        assert.equal(openedBFromDebouncedC.kind, 'opened-workspace-file')
        const debouncedMerge = await worker.request('lean.syncReplacedDocument', {
          text: mergedImportsC,
          previousText: prevDirtyC,
          previousUri: uriC,
          version: 32,
          expectedUri: uriC,
          workspaceId
        })
        assert.equal(debouncedMerge.action, 'unresolved')
        assert.equal(debouncedMerge.status, 'ambiguous')
        assert.equal(debouncedMerge.identity, null)
        assert.deepEqual(debouncedMerge.candidates.map((c) => c.uri).sort(), [uriB, uriC].sort())
        const rejectedUnderB = await worker.request('lean.didChange', {
          text: mergedImportsC + '-- follow-up edit\n',
          version: 33,
          expectedUri: uriB
        })
        assert.equal(rejectedUnderB.ok, false)

        // Overlapping same-file replacements: worker already kept an outside edit (rev1C), user
        // typed a local draft (draftAfterRev1C) before rev1C's reply returned, and a second
        // outside merge (mergedAfterRev1C) matches FileB.lean on disk. previousDrafts must link
        // draftAfterRev1C to rev1C so the worker fails closed as ambiguous instead of rebinding to B.
        const rev1C = 'import Init\ndef gammaRev1 := 31\n'
        const draftAfterRev1C = 'import Init\ndef gammaLocalRev2 := 32\n'
        const mergedAfterRev1C = 'import Init\nimport Std\ndef gammaLocalRev2 := 32\n'
        writeFileSync(fileCPath, 'import Std\ndef gammaRev1 := 31\n', 'utf8')
        writeFileSync(fileBPath, mergedAfterRev1C, 'utf8')
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileC.lean', text: rev1C, version: 34 })
        const overlappingMerge = await worker.request('lean.syncReplacedDocument', {
          text: mergedAfterRev1C,
          previousText: initialC,
          previousUri: uriC,
          previousDrafts: [{ base: rev1C, text: draftAfterRev1C }],
          version: 35,
          workspaceId
        })
        assert.equal(overlappingMerge.action, 'unresolved')
        assert.equal(overlappingMerge.status, 'ambiguous')
        assert.equal(overlappingMerge.identity, null)
        assert.deepEqual(overlappingMerge.candidates.map((c) => c.uri).sort(), [uriB, uriC].sort())

        // Same overlapping merge when the first replacement (rev1C) was paused BEFORE worker
        // confirmation (worker still holds initialC): the unconfirmed draft must still block
        // rebinding to FileB.lean and fail closed as ambiguous.
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileC.lean', text: initialC, version: 36 })
        const pausedOverlappingMerge = await worker.request('lean.syncReplacedDocument', {
          text: mergedAfterRev1C,
          previousText: initialC,
          previousUri: uriC,
          previousDrafts: [{ base: rev1C, text: draftAfterRev1C }],
          version: 37,
          workspaceId
        })
        assert.equal(pausedOverlappingMerge.action, 'unresolved')
        assert.equal(pausedOverlappingMerge.status, 'ambiguous')
        assert.equal(pausedOverlappingMerge.identity, null)
        assert.deepEqual(pausedOverlappingMerge.candidates.map((c) => c.uri).sort(), [uriB, uriC].sort())

        // Unconfirmed cross-file draft whose base shares a declaration with FileC (but does NOT
        // match worker's confirmed previous.text) must NOT authorize keeping FileC.
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileC.lean', text: initialC, version: 38 })
        const unconfirmedCrossFileBase = 'def gammaC := 3\ndef otherFileOnly := 9\n'
        const editedCrossFile = 'def editedOtherFile := 10\ndef otherFileOnly := 9\n'
        const secondCrossFile = 'def editedOtherFile := 10\ndef brandNew := 11\n'
        const unconfirmedDraftRes = await worker.request('lean.syncReplacedDocument', {
          text: secondCrossFile,
          previousText: initialC,
          previousUri: uriC,
          previousDrafts: [{ base: unconfirmedCrossFileBase, text: editedCrossFile }],
          version: 39,
          workspaceId
        })
        assert.equal(unconfirmedDraftRes.action, 'unresolved')
        assert.equal(unconfirmedDraftRes.identity, null)

        // Unbound edit with expectedUri: null updates worker's unbound panel.text so save-hook
        // promotes it (and rejects if the panel is bound).
        const unboundEditText = secondCrossFile + '-- typed before save\n'
        const unboundEditOk = await worker.request('lean.didChange', {
          text: unboundEditText,
          version: 40,
          expectedUri: null
        })
        assert.equal(unboundEditOk.ok, true)
        const prevIdPosts = worker.posts.filter((p) => p.event === 'lean.identityUpdated').length
        await worker.hooks.fire('editor.save.before', {
          workspaceId,
          path: 'FileC.lean',
          text: unboundEditText
        })
        for (let i = 0; i < 40 && worker.posts.filter((p) => p.event === 'lean.identityUpdated').length === prevIdPosts; i++) {
          await new Promise((r) => setTimeout(r, 15))
        }
        const identityPost = worker.posts.filter((p) => p.event === 'lean.identityUpdated').at(-1)
        assert.equal((identityPost?.payload as { identity?: { uri?: string } })?.identity?.uri, uriC)
        const rejectedNullOnBound = await worker.request('lean.didChange', {
          text: unboundEditText + '-- rejected\n',
          version: 41,
          expectedUri: null
        })
        assert.equal(rejectedNullOnBound.ok, false)

        // Bare import-only header or shared declaration name (e.g. dirty dependency C with
        // `def main := 3` vs project B with `def main := 1`) must NOT fuzzy-bind B during syncReplaced.
        writeFileSync(fileBPath, 'import Std\nexample : Nat := 0\n', 'utf8')
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileA.lean', text: textA, version: 42 })
        const noImportOnlyFuzzy = await worker.request('lean.syncReplacedDocument', {
          text: 'import Std\nexample : True := trivial\n',
          version: 43,
          expectedUri: uriA,
          workspaceId
        })
        assert.equal(noImportOnlyFuzzy.action, 'unresolved')
        assert.equal(noImportOnlyFuzzy.identity, null)
        writeFileSync(fileBPath, 'def main := 1\n', 'utf8')
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileA.lean', text: textA, version: 44 })
        const noDeclFuzzy = await worker.request('lean.syncReplacedDocument', {
          text: 'def main := 3\n',
          version: 45,
          expectedUri: uriA,
          workspaceId
        })
        assert.equal(noDeclFuzzy.action, 'unresolved')
        assert.equal(noDeclFuzzy.identity, null)

        // Repeating the same replacement when a project file and a .lake/packages dependency copy
        // are byte-identical must stay ambiguous (not rebind on the second attempt via register()).
        const pkgDupDir = path.join(root, '.lake/packages/dupPkg')
        mkdirSync(pkgDupDir, { recursive: true })
        const dupProjectAndPkg = 'def identicalProjectAndPkg := 909\n'
        writeFileSync(fileBPath, dupProjectAndPkg, 'utf8')
        writeFileSync(path.join(pkgDupDir, 'Copy.lean'), dupProjectAndPkg, 'utf8')
        await worker.request('lean.bindDocument', { workspaceId, relativePath: 'FileA.lean', text: textA, version: 46 })
        const firstDup = await worker.request('lean.syncReplacedDocument', {
          text: dupProjectAndPkg,
          version: 47,
          expectedUri: uriA,
          workspaceId
        })
        assert.equal(firstDup.action, 'unresolved')
        assert.equal(firstDup.status, 'ambiguous')
        const secondDup = await worker.request('lean.syncReplacedDocument', {
          text: dupProjectAndPkg,
          version: 48,
          workspaceId
        })
        assert.equal(secondDup.action, 'unresolved')
        assert.equal(secondDup.status, 'ambiguous')
        assert.equal(secondDup.identity, null)
        rmSync(pkgDupDir, { recursive: true, force: true })

        writeFileSync(fileBPath, textB, 'utf8')
        assert.deepEqual(worker.refusals, [])
      } finally {
        await worker.deactivate()
      }

      // 2. Replacing a panel with another bound panel's unsaved buffer text rebinds without
      // overwriting the other panel's live unsaved LSP buffer.
      const multiHost = navigationHost(root, mockCommand())
      let identity!: FileIdentity
      let manager!: LspManager
      const multiWorker = await mountWorker({
        default(orca) {
          identity = new FileIdentity(orca)
          manager = new LspManager(orca, identity)
        },
        deactivate: () => manager.disposeAll()
      }, { host: multiHost })
      try {
        const boundA = await identity.bindManually('panel-a', { workspaceId, relativePath: 'FileA.lean', text: textA, version: 1 })
        manager.bind(boundA.identity, textA, 1)
        const boundB = await identity.bindManually('panel-b', { workspaceId, relativePath: 'FileB.lean', text: textB, version: 1 })
        manager.bind(boundB.identity, textB, 1)
        const unsavedB = 'def beta := 4242 -- unsaved in panel-b\n'
        const panelB = identity.panels.get('panel-b')!
        panelB.text = unsavedB
        panelB.version = 2
        manager.change('panel-b', unsavedB, 2)

        // Attaching a third panel with FileB.lean's saved snapshot must not clobber panel-b's unsaved LSP text.
        const boundC = await identity.bindManually('panel-c', { workspaceId, relativePath: 'FileB.lean', text: textB, version: 1 })
        manager.bind(boundC.identity, textB, 1)
        assert.equal(manager.openDocuments().find((d) => d.identity.uri === uriB)?.text, unsavedB)

        const synced = await identity.syncReplaced(
          'panel-a',
          { text: unsavedB, version: 2, expectedUri: uriA, workspaceId },
          manager.openDocuments()
        )
        assert.equal(synced.stale, false)
        assert.equal(synced.action, 'rebound')
        assert.equal(synced.identity?.uri, uriB)
        manager.bind(synced.identity!, unsavedB, 2)
        // FileA.lean must not receive panel-b's unsaved text.
        const docs = manager.openDocuments()
        assert.ok(docs.every((d) => d.identity.uri !== uriA || d.text !== unsavedB))

        // When panel-a is replaced with text that matches BOTH panel-b's unsaved open buffer AND
        // FileC.lean on disk, syncReplaced must detect the conflict and unbind as ambiguous rather
        // than letting openMatches shadow FileC.lean.
        await identity.bindManually('panel-a', { workspaceId, relativePath: 'FileA.lean', text: textA, version: 3 })
        const conflictDiskPath = path.join(root, 'FileC.lean')
        const uriConflictDisk = pathToFileURL(conflictDiskPath).href
        const sharedUnsavedAndDisk = 'def sharedOpenAndDisk := 555\n'
        writeFileSync(conflictDiskPath, sharedUnsavedAndDisk, 'utf8')
        panelB.text = sharedUnsavedAndDisk
        panelB.version = 3
        manager.change('panel-b', sharedUnsavedAndDisk, 3)
        const conflictOpenDisk = await identity.syncReplaced(
          'panel-a',
          { text: sharedUnsavedAndDisk, version: 4, expectedUri: uriA, workspaceId },
          () => manager.openDocuments()
        )
        assert.equal(conflictOpenDisk.stale, false)
        assert.equal(conflictOpenDisk.action, 'unresolved')
        assert.equal(conflictOpenDisk.status, 'ambiguous')
        assert.equal(conflictOpenDisk.identity, null)
        assert.deepEqual(conflictOpenDisk.candidates.map((c) => c.uri).sort(), [uriB, uriConflictDisk].sort())

        // Same open/disk collision even when panel-a also has a pending jump targeting FileB.lean:
        // ownPending must NOT bypass unified exact candidate detection.
        await identity.bindManually('panel-a', { workspaceId, relativePath: 'FileA.lean', text: textA, version: 5 })
        manager.bind(identity.panels.get('panel-a')!.identity!, textA, 5)
        const pendingOpenB = await manager.openLocation('panel-a', uriB, range(0, 4, 10))
        assert.equal(pendingOpenB.kind, 'opened-workspace-file')
        const rep = manager.prepareForReplacement('panel-a')
        try {
          const conflictPendingOpenDisk = await identity.syncReplaced(
            'panel-a',
            { text: sharedUnsavedAndDisk, version: 6, expectedUri: uriA, workspaceId },
            () => manager.openDocuments(),
            undefined,
            rep.jumps
          )
          assert.equal(conflictPendingOpenDisk.stale, false)
          assert.equal(conflictPendingOpenDisk.action, 'unresolved')
          assert.equal(conflictPendingOpenDisk.status, 'ambiguous')
          assert.equal(conflictPendingOpenDisk.identity, null)
          assert.deepEqual(conflictPendingOpenDisk.candidates.map((c) => c.uri).sort(), [uriB, uriConflictDisk].sort())
        } finally {
          rep.release()
        }

        assert.deepEqual(multiWorker.refusals, [])
      } finally {
        await multiWorker.deactivate()
      }

      // 3. Same-frame replacement arriving BEFORE editor.open's reply resolves (with the reply
      // arriving mid-scan inside workspace.list) preserves and consumes pendingJump when the
      // target differs from source, and unbinds as ambiguous when source and twin are byte-identical.
      const targetPath = path.join(root, 'Target.lean')
      const sourceText = 'def sourceDef := 1\n'
      const targetText = 'def targetDef := 2\n'
      writeFileSync(fileAPath, sourceText, 'utf8')
      writeFileSync(targetPath, targetText, 'utf8')
      const uriTarget = pathToFileURL(targetPath).href
      const twinPath = path.join(root, 'Twin.lean')
      const twinText = 'def identical := 1\n'
      writeFileSync(twinPath, twinText, 'utf8')
      const uriTwin = pathToFileURL(twinPath).href
      const raceHost = navigationHost(root, mockCommand())
      let intercept: HostCallInterceptor | undefined
      let raceIdentity!: FileIdentity
      let raceManager!: LspManager
      const raceWorker = await mountWorker({
        default(orca) {
          const wrapped = wrapOrcaHost(orca, () => intercept)
          raceIdentity = new FileIdentity(wrapped)
          raceManager = new LspManager(wrapped, raceIdentity)
        },
        deactivate: () => raceManager.disposeAll()
      }, { host: raceHost })
      try {
        const boundA = await raceIdentity.bindManually('same-panel', { workspaceId, relativePath: 'FileA.lean', text: sourceText, version: 1 })
        raceManager.bind(boundA.identity, sourceText, 1)
        let openStarted!: () => void
        let releaseOpen!: () => void
        const openStartedPromise = new Promise<void>((resolve) => { openStarted = resolve })
        const openGate = new Promise<void>((resolve) => { releaseOpen = resolve })
        intercept = (method, _params, next) => {
          if (method !== 'editor.open') return next()
          intercept = undefined
          openStarted()
          return openGate.then(next)
        }
        const openReq = raceManager.openLocation('same-panel', uriTarget, range(0, 4, 13))
        try {
          await Promise.race([
            openStartedPromise,
            openReq.then((res) => { throw new Error(`openLocation finished before editor.open: ${JSON.stringify(res)}`) })
          ])
          const replacement = raceManager.prepareForReplacement('same-panel')
          // Deliver the successful editor.open reply WHILE syncReplaced is awaiting workspace.list.
          intercept = (method, _params, next) => {
            if (method !== 'workspace.list') return next()
            intercept = undefined
            releaseOpen()
            return openReq.then(() => next())
          }
          try {
            const synced = await raceIdentity.syncReplaced(
              'same-panel',
              { text: targetText, version: 2, expectedUri: uriA, workspaceId },
              raceManager.openDocuments(),
              undefined,
              replacement.jumps
            )
            assert.equal(synced.stale, false)
            assert.equal(synced.action, 'rebound')
            assert.equal(synced.identity?.uri, uriTarget)
            assert.equal(synced.identity?.resolutionTier, 'pending-open')
            assert.deepEqual(synced.pendingJump, { uri: uriTarget, line: 0, character: 4, endLine: 0, endCharacter: 13 })
            raceManager.bind(synced.identity!, targetText, 2)
          } finally {
            replacement.release()
          }
        } finally {
          releaseOpen()
        }
        assert.equal((await openReq).kind, 'none')

        // Byte-identical source and twin with a pending open must unbind as ambiguous rather than
        // guessing between the two files.
        writeFileSync(fileAPath, twinText, 'utf8')
        const boundIdentical = await raceIdentity.bindManually('same-panel', { workspaceId, relativePath: 'FileA.lean', text: twinText, version: 3 })
        raceManager.bind(boundIdentical.identity, twinText, 3)
        const openedTwin = await raceManager.openLocation('same-panel', uriTwin, range(0, 4, 13))
        assert.equal(openedTwin.kind, 'opened-workspace-file')
        const twinRep = raceManager.prepareForReplacement('same-panel')
        try {
          const twinSync = await raceIdentity.syncReplaced(
            'same-panel',
            { text: twinText, version: 4, expectedUri: uriA, workspaceId },
            raceManager.openDocuments(),
            undefined,
            twinRep.jumps
          )
          assert.equal(twinSync.stale, false)
          assert.equal(twinSync.action, 'unresolved')
          assert.equal(twinSync.status, 'ambiguous')
          assert.equal(twinSync.identity, null)
          assert.deepEqual(twinSync.candidates.map((c) => c.uri).sort(), [uriA, uriTwin].sort())
        } finally {
          twinRep.release()
        }

        // Same-frame twin switch where Twin.lean changes on disk AFTER editor.open read its
        // open-time bytes (twinText) and BEFORE syncReplaced arrives: the worker must still
        // refuse to keep FileA.lean and fail closed as ambiguous.
        writeFileSync(twinPath, twinText, 'utf8')
        const boundIdentical2 = await raceIdentity.bindManually('same-panel', { workspaceId, relativePath: 'FileA.lean', text: twinText, version: 5 })
        raceManager.bind(boundIdentical2.identity, twinText, 5)
        const openedTwin2 = await raceManager.openLocation('same-panel', uriTwin, range(0, 4, 13))
        assert.equal(openedTwin2.kind, 'opened-workspace-file')
        writeFileSync(twinPath, 'def identicalChangedAfterOpen := 2\n', 'utf8')
        const twinRep2 = raceManager.prepareForReplacement('same-panel')
        try {
          const twinSyncChanged = await raceIdentity.syncReplaced(
            'same-panel',
            { text: twinText, version: 6, expectedUri: uriA, workspaceId },
            () => raceManager.openDocuments(),
            undefined,
            twinRep2.jumps
          )
          assert.equal(twinSyncChanged.stale, false)
          assert.equal(twinSyncChanged.action, 'unresolved')
          assert.equal(twinSyncChanged.status, 'ambiguous')
          assert.equal(twinSyncChanged.identity, null)
          assert.deepEqual(twinSyncChanged.candidates.map((c) => c.uri).sort(), [uriA, uriTwin].sort())
        } finally {
          twinRep2.release()
        }

        // Opening an already-bound byte-identical Twin.lean from FileA.lean, letting FileA send
        // a local edit while the host replacement is delayed, and then delivering onReplace(twinText)
        // must STILL fail closed as ambiguous rather than keeping FileA.lean.
        writeFileSync(twinPath, twinText, 'utf8')
        const boundTwinOtherTab = await raceIdentity.bindManually('other-twin-panel', { workspaceId, relativePath: 'Twin.lean', text: twinText, version: 1 })
        raceManager.bind(boundTwinOtherTab.identity, twinText, 1)
        const boundIdentical3 = await raceIdentity.bindManually('same-panel', { workspaceId, relativePath: 'FileA.lean', text: twinText, version: 7 })
        raceManager.bind(boundIdentical3.identity, twinText, 7)
        const openedBoundTwin = await raceManager.openLocation('same-panel', uriTwin, range(0, 4, 13))
        assert.equal(openedBoundTwin.kind, 'opened-workspace-file')
        raceManager.change('same-panel', twinText + '-- edit before delayed replace\n', 8)
        // Peeking at another location while Twin's replacement is delayed must NOT clear Twin's jump.
        const peekedTarget = await raceManager.openLocation('same-panel', uriTarget, range(0, 0, 1), true)
        assert.equal(peekedTarget.kind, 'external-file')
        const twinRep3 = raceManager.prepareForReplacement('same-panel')
        try {
          const twinSyncBound = await raceIdentity.syncReplaced(
            'same-panel',
            { text: twinText, version: 9, expectedUri: uriA, workspaceId },
            () => raceManager.openDocuments(),
            undefined,
            twinRep3.jumps
          )
          assert.equal(twinSyncBound.stale, false)
          assert.equal(twinSyncBound.action, 'unresolved')
          assert.equal(twinSyncBound.status, 'ambiguous')
          assert.equal(twinSyncBound.identity, null)
          assert.deepEqual(twinSyncBound.candidates.map((c) => c.uri).sort(), [uriA, uriTwin].sort())
        } finally {
          twinRep3.release()
        }
        raceManager.close('other-twin-panel')
        raceIdentity.panels.delete('other-twin-panel')

        // Opening dependency C (openInEditor: true) with open-time bytes depBytes, then C changes
        // on disk while project B acquires depBytes: syncReplaced must fail closed as ambiguous
        // rather than binding B despite the matching ownPending jump to C.
        const depDirConflict = path.join(root, '.lake/packages/depConflict')
        mkdirSync(depDirConflict, { recursive: true })
        const depCPath = path.join(depDirConflict, 'DepC.lean')
        const uriDepC = pathToFileURL(depCPath).href
        const depOpenBytes = 'def depOpenSnapshot := 707\n'
        writeFileSync(fileAPath, sourceText, 'utf8')
        writeFileSync(depCPath, depOpenBytes, 'utf8')
        const boundADep = await raceIdentity.bindManually('same-panel', { workspaceId, relativePath: 'FileA.lean', text: sourceText, version: 10 })
        raceManager.bind(boundADep.identity, sourceText, 10)
        const openedDepC = await raceManager.openLocation('same-panel', uriDepC, range(0, 4, 19), false, true)
        assert.equal(openedDepC.kind, 'opened-workspace-file')
        // C changes on disk while project FileB acquires C's open-time bytes.
        writeFileSync(depCPath, 'def depChangedAfterOpen := 708\n', 'utf8')
        writeFileSync(fileBPath, depOpenBytes, 'utf8')
        const depConflictRep = raceManager.prepareForReplacement('same-panel')
        try {
          const depConflictRes = await raceIdentity.syncReplaced(
            'same-panel',
            { text: depOpenBytes, version: 11, expectedUri: uriA, workspaceId },
            () => raceManager.openDocuments(),
            undefined,
            depConflictRep.jumps
          )
          assert.equal(depConflictRes.stale, false)
          assert.equal(depConflictRes.action, 'unresolved')
          assert.equal(depConflictRes.status, 'ambiguous')
          assert.equal(depConflictRes.identity, null)
          assert.deepEqual(depConflictRes.candidates.map((c) => c.uri).sort(), [uriB, uriDepC].sort())
        } finally {
          depConflictRep.release()
          rmSync(depDirConflict, { recursive: true, force: true })
          writeFileSync(fileBPath, textB, 'utf8')
        }

        // Unrelated C -> B replacement must NOT consume A's pending jump to B, leaving A's
        // destination panel to receive the jump.
        const fileCPathJump = path.join(root, 'FileCJump.lean')
        const textCJump = 'def fileCJump := 100\n'
        const textTargetJump = 'def targetForJump := 200\n'
        writeFileSync(fileAPath, sourceText, 'utf8')
        writeFileSync(fileCPathJump, textCJump, 'utf8')
        writeFileSync(targetPath, textTargetJump, 'utf8')
        const boundAJump = await raceIdentity.bindManually('panel-jump-a', { workspaceId, relativePath: 'FileA.lean', text: sourceText, version: 1 })
        raceManager.bind(boundAJump.identity, sourceText, 1)
        const boundCJump = await raceIdentity.bindManually('panel-jump-c', { workspaceId, relativePath: 'FileCJump.lean', text: textCJump, version: 1 })
        raceManager.bind(boundCJump.identity, textCJump, 1)
        const queuedJumpA = await raceManager.openLocation('panel-jump-a', uriTarget, range(0, 4, 17))
        assert.equal(queuedJumpA.kind, 'opened-workspace-file')
        const unrelatedReplace = await raceIdentity.syncReplaced(
          'panel-jump-c',
          { text: textTargetJump, version: 2, expectedUri: boundCJump.identity.uri, workspaceId },
          () => raceManager.openDocuments()
        )
        assert.equal(unrelatedReplace.action, 'rebound')
        assert.equal(unrelatedReplace.identity?.uri, uriTarget)
        assert.equal(unrelatedReplace.pendingJump, null)
        // A's actual destination panel opening Target.lean still receives A's pending jump.
        const destReg = await raceIdentity.register('panel-jump-dest', { text: textTargetJump, version: 1, workspaceId })
        assert.equal(destReg.identity?.uri, uriTarget)
        assert.deepEqual(destReg.pendingJump, { uri: uriTarget, line: 0, character: 4, endLine: 0, endCharacter: 17 })

        assert.deepEqual(raceWorker.refusals, [])
      } finally {
        await raceWorker.deactivate()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
