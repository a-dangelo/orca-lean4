import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { pathToFileURL } from 'node:url'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from '../src/worker'
import { BeamManager } from '../src/beam-client'
import { FileIdentity } from '../src/file-identity'
import {
  buildSbxExecArgs, containerPathToHostPath, containerUriToHostUri, findLeanProjectRoot, hostPathToContainerPath,
  hostUriToContainerUri, isPathInsideSbx, parseMountSpec, parseSbxListJson, requiresSandbox, SandboxResolver,
  type SbxExecRunner
} from '../src/sandbox'

const execScript = 'PATH="$HOME/.local/bin:$HOME/.elan/bin:$PATH" exec "$@"'

// A fake `sbx`: `ls --json` answers from `list`; `exec` runs the `sh -c … -- …` part on this machine.
function fakeSbx(list: unknown[] | Error) {
  const calls: string[][] = []
  const execSbx: SbxExecRunner = async (args) => {
    calls.push([...args])
    if (args[0] === 'ls') {
      if (list instanceof Error) throw list
      return { stdout: JSON.stringify(list) }
    }
    assert.equal(args[0], 'exec')
    assert.ok(!args.includes('-t'))
    const shell = args.indexOf('sh')
    return new Promise((resolve, reject) => {
      const child = execFile('sh', args.slice(shell + 1), { encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve({ stdout }))
      child.stdin?.end()
    })
  }
  return { calls, resolver: new SandboxResolver({ execSbx }) }
}

const hasCode = (code: string, message?: string) => (error: unknown) =>
  (error as { code?: string }).code === code && (message === undefined || (error as Error).message === message)

const enoent = () => Object.assign(new Error('spawn sbx ENOENT'), { code: 'ENOENT' })

test('sandbox detection: non-local hosts and any .sbx path segment require a sandbox', () => {
  assert.equal(requiresSandbox('local', '/Users/a/proj'), false)
  assert.equal(requiresSandbox(null, '/Users/a/proj'), false)
  assert.equal(requiresSandbox(undefined, '/Users/a/proj'), false)
  assert.equal(requiresSandbox('ssh:box', '/Users/a/proj'), true)
  assert.equal(requiresSandbox('runtime:x', '/Users/a/proj'), true)
  assert.equal(requiresSandbox('local', '/Users/a/proj/.sbx/worktrees/w'), true)
  assert.equal(isPathInsideSbx('C:\\proj\\.sbx\\w'), true)
  assert.equal(isPathInsideSbx('/Users/a/proj/.sbx-old/w'), false)
})

test('parseMountSpec handles modes, spaces, colons and rejects malformed specs', () => {
  assert.deepEqual(parseMountSpec('/a/.sbx/repo:/a/.sbx/repo'), { hostPath: '/a/.sbx/repo', containerPath: '/a/.sbx/repo', readOnly: false })
  assert.deepEqual(parseMountSpec('/a/.git:/a/.git:ro'), { hostPath: '/a/.git', containerPath: '/a/.git', readOnly: true })
  assert.deepEqual(parseMountSpec('/x/:/y/:rw'), { hostPath: '/x', containerPath: '/y', readOnly: false })
  assert.equal(parseMountSpec('/x:/y:z,ro')?.readOnly, true)
  assert.deepEqual(
    parseMountSpec('/Users/dev/Library/Application Support/com.docker.sandboxes/sandboxes/agent-skills:/home/agent/.claude/skills:ro'),
    { hostPath: '/Users/dev/Library/Application Support/com.docker.sandboxes/sandboxes/agent-skills', containerPath: '/home/agent/.claude/skills', readOnly: true }
  )
  assert.deepEqual(parseMountSpec('/data/a:b:/data/a:b'), { hostPath: '/data/a:b', containerPath: '/data/a:b', readOnly: false })
  assert.deepEqual(parseMountSpec('/data/a:/x:/data/a:/x:ro'), { hostPath: '/data/a:/x', containerPath: '/data/a:/x', readOnly: true })
  assert.deepEqual(parseMountSpec('/h/a:b:/c'), { hostPath: '/h/a:b', containerPath: '/c', readOnly: false })
  for (const bad of ['', '/only', 'relative:/x', '/x:relative', '/h/a:/x:/c', '/a\0:/a', '/x:/y:bogus,ro']) {
    assert.equal(parseMountSpec(bad), null, bad)
  }
})

test('parseSbxListJson keeps well-formed sandboxes and drops malformed entries and mounts', () => {
  assert.deepEqual(parseSbxListJson('not json'), [])
  assert.deepEqual(parseSbxListJson('{"name":"x"}'), [])
  const parsed = parseSbxListJson(JSON.stringify([
    {
      name: 'demo-sandbox', id: 'a43f', status: 'running',
      mounts: ['/k/.sbx/repo:/k/.sbx/repo', '/k/.git:/k/.git:ro', 'garbage', 7],
      workspaces: ['/k/.sbx/repo', 3]
    },
    { name: 'old', status: 'stopped', mounts: ['/o:/o'] },
    { name: '-rf', status: 'running', mounts: ['/:/'] },
    { status: 'running' },
    null,
    'text',
    { name: 'nomounts', status: 'running', mounts: 'x' }
  ]))
  assert.deepEqual(parsed, [
    {
      name: 'demo-sandbox', id: 'a43f', status: 'running',
      mounts: [
        { hostPath: '/k/.sbx/repo', containerPath: '/k/.sbx/repo', readOnly: false },
        { hostPath: '/k/.git', containerPath: '/k/.git', readOnly: true }
      ],
      workspaces: ['/k/.sbx/repo']
    },
    { name: 'old', status: 'stopped', mounts: [{ hostPath: '/o', containerPath: '/o', readOnly: false }], workspaces: [] },
    { name: 'nomounts', status: 'running', mounts: [], workspaces: [] }
  ])
})

test('path and URI mapping works for identical and remapped mounts and never escapes a mount', () => {
  assert.equal(hostPathToContainerPath('/k/.sbx/w/A.lean', '/k/.sbx/w', '/k/.sbx/w'), '/k/.sbx/w/A.lean')
  assert.equal(hostPathToContainerPath('/k/.sbx/w', '/k/.sbx/w', '/work'), '/work')
  assert.equal(hostPathToContainerPath('/k/.sbx/w/s/A.lean', '/k/.sbx/w', '/work'), '/work/s/A.lean')
  assert.equal(hostPathToContainerPath('/k/.sbx/ww/A.lean', '/k/.sbx/w', '/work'), null)
  assert.equal(hostPathToContainerPath('/k/.sbx/w/../x/A.lean', '/k/.sbx/w', '/work'), null)
  assert.equal(containerPathToHostPath('/work/s/A.lean', '/k/.sbx/w', '/work'), '/k/.sbx/w/s/A.lean')
  assert.equal(containerPathToHostPath('/work2/A.lean', '/k/.sbx/w', '/work'), null)

  const identical = { hostMount: '/k/.sbx/w', containerMount: '/k/.sbx/w' }
  assert.equal(hostUriToContainerUri('file:///k/.sbx/w/A.lean', identical), 'file:///k/.sbx/w/A.lean')
  assert.equal(containerUriToHostUri('file:///k/.sbx/w/A.lean', identical), 'file:///k/.sbx/w/A.lean')
  const remapped = { hostMount: '/Users/me/My Proj/.sbx/w', containerMount: '/work' }
  assert.equal(hostUriToContainerUri('file:///Users/me/My%20Proj/.sbx/w/S/A.lean', remapped), 'file:///work/S/A.lean')
  assert.equal(containerUriToHostUri('file:///work/S/A.lean', remapped), 'file:///Users/me/My%20Proj/.sbx/w/S/A.lean')
  // Unmapped host URIs pass through; unmapped container URIs have no host file.
  assert.equal(hostUriToContainerUri('file:///elsewhere/A.lean', remapped), 'file:///elsewhere/A.lean')
  assert.equal(hostUriToContainerUri('untitled:1', remapped), 'untitled:1')
  assert.equal(containerUriToHostUri('file:///home/agent/.elan/Init.lean', remapped), null)
  assert.equal(containerUriToHostUri('file:///work/../etc/A.lean', remapped), null)
  assert.equal(containerUriToHostUri('https://work/A.lean', remapped), null)
})

test('SandboxResolver matches the deepest writable mount of a running sandbox and caches sbx ls', async () => {
  const { calls, resolver } = fakeSbx([
    { name: 'kv', status: 'running', mounts: ['/h/.sbx/worktrees:/h/.sbx/worktrees', '/h/.sbx/worktrees/spec:/ro-spec:ro'] },
    { name: 'wide', status: 'running', mounts: ['/h:/wide'] },
    { name: 'old', status: 'stopped', mounts: ['/h/.sbx/worktrees/spec:/old'] }
  ])
  const [first, second] = await Promise.all([resolver.listRunning(), resolver.listRunning()])
  assert.equal(first, second)
  assert.deepEqual(first.map(item => item.name), ['kv', 'wide'])
  assert.deepEqual(await resolver.matchHostPath('/h/.sbx/worktrees/spec/A.lean'), {
    name: 'kv', hostMount: '/h/.sbx/worktrees', containerMount: '/h/.sbx/worktrees', containerPath: '/h/.sbx/worktrees/spec/A.lean'
  })
  assert.deepEqual(await resolver.matchHostPath('/h/other/B.lean'), {
    name: 'wide', hostMount: '/h', containerMount: '/wide', containerPath: '/wide/other/B.lean'
  })
  assert.equal(await resolver.matchHostPath('/elsewhere/C.lean'), null)
  assert.deepEqual(await resolver.matchContainerPath('kv', '/h/.sbx/worktrees/spec/A.lean'), {
    hostPath: '/h/.sbx/worktrees/spec/A.lean', hostMount: '/h/.sbx/worktrees', containerMount: '/h/.sbx/worktrees', readOnly: false
  })
  assert.equal((await resolver.matchContainerPath('kv', '/ro-spec/A.lean'))?.readOnly, true)
  assert.equal(await resolver.matchContainerPath('old', '/old/A.lean'), null)
  assert.equal(await resolver.isSandboxRunning('kv'), true)
  assert.equal(await resolver.isSandboxRunning('old'), false)
  assert.equal(calls.length, 1)
  await resolver.listRunning(true)
  resolver.invalidateCache()
  await resolver.listRunning()
  assert.equal(calls.length, 3)
  assert.ok(calls.every(call => call.join(' ') === 'ls --json'))
})

test('SandboxResolver treats a missing or failing sbx as no running sandboxes', async () => {
  for (const failure of [enoent(), new Error('daemon down')]) {
    const { resolver } = fakeSbx(failure)
    assert.deepEqual(await resolver.listRunning(), [])
    assert.equal(await resolver.matchHostPath('/h/.sbx/worktrees/spec/A.lean'), null)
    assert.equal(await resolver.isCommandAvailable('kv', 'lake'), false)
  }
  const { resolver } = fakeSbx([])
  resolver.invalidateCache()
  assert.deepEqual(await new SandboxResolver({ execSbx: async () => ({ stdout: 'oops' }) }).listRunning(), [])
})

test('findLeanProjectRoot finds the nearest Lake marker without leaving the workspace', () => {
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'orca-lean4-sbx-root-')))
  try {
    const ws = path.join(tmp, 'ws')
    const write = (relative: string) => {
      mkdirSync(path.dirname(path.join(tmp, relative)), { recursive: true })
      writeFileSync(path.join(tmp, relative), '')
    }
    for (const file of ['lakefile.toml', 'ws/toml/lakefile.toml', 'ws/lean/lakefile.lean', 'ws/chain/lean-toolchain', 'ws/plain/X.lean']) write(file)
    assert.equal(findLeanProjectRoot(path.join(ws, 'toml/deep/A.lean'), ws), path.join(ws, 'toml'))
    assert.equal(findLeanProjectRoot(path.join(ws, 'lean/A.lean'), ws), path.join(ws, 'lean'))
    assert.equal(findLeanProjectRoot(path.join(ws, 'chain/x/y/A.lean'), ws), path.join(ws, 'chain'))
    // The marker above the workspace root is never used.
    assert.equal(findLeanProjectRoot(path.join(ws, 'plain/X.lean'), ws), ws)
    assert.equal(findLeanProjectRoot(path.join(tmp, 'Outside.lean'), ws), ws)
    write('ws/lean-toolchain')
    assert.equal(findLeanProjectRoot(path.join(ws, 'plain/X.lean'), ws + '/'), ws)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('buildSbxExecArgs uses -i without -t and passes every value as a positional argument', () => {
  const hostile = ['$(touch pwned)', '`id`', 'a b', '"; rm -rf / #', '$HOME']
  const args = buildSbxExecArgs('demo-sandbox', '/k/.sbx/worktrees/spec', 'lake', ['serve', ...hostile])
  assert.deepEqual(args, [
    'exec', '-i', '-w', '/k/.sbx/worktrees/spec', 'demo-sandbox', 'sh', '-c', execScript, '--', 'lake', 'serve', ...hostile
  ])
  assert.ok(!args.includes('-t') && !args.includes('-it'))
  // The fixed script expands only "$@", so hostile strings arrive verbatim.
  const echoed = execFileSync('sh', [...args.slice(6, 9), 'printf', '%s\\n', ...hostile], { encoding: 'utf8' })
  assert.deepEqual(echoed.trimEnd().split('\n'), hostile)
  for (const [name, workdir, command, rest] of [
    ['', '/', 'lake', []], ['-rf', '/', 'lake', []], ['a\0', '/', 'lake', []],
    ['kv', '', 'lake', []], ['kv', '/\0', 'lake', []], ['kv', '/', '', []], ['kv', '/', 'lake', ['x\0']]
  ] as Array<[string, string, string, string[]]>) {
    assert.throws(() => buildSbxExecArgs(name, workdir, command, rest))
  }
})

test('readSandboxFile and isCommandAvailable exec only in running sandboxes and validate the output', async () => {
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'orca-lean4-sbx-read-')))
  try {
    const file = path.join(tmp, 'Peek.lean')
    writeFileSync(file, 'line0\nline1\n' + 'x'.repeat(3000) + '\nline3\n')
    writeFileSync(path.join(tmp, 'notes.txt'), 'text')
    const { calls, resolver } = fakeSbx([
      { name: 'kv', status: 'running', mounts: [`${tmp}:${tmp}`] },
      { name: 'old', status: 'stopped', mounts: [`${tmp}:${tmp}`] }
    ])
    const peek = await resolver.readSandboxFile('kv', file, 1, 1)
    assert.deepEqual(peek, {
      uri: pathToFileURL(file).href, filePath: file, displayName: 'Peek.lean', line: 1, character: 0,
      startLine: 0, endLine: 2, lines: ['line0', 'line1', 'x'.repeat(2048)], truncated: true
    })
    const exec = calls.find(call => call[0] === 'exec')!
    assert.deepEqual(exec.slice(0, 9), ['exec', '-i', '-w', '/', 'kv', 'sh', '-c', execScript, '--'])
    assert.deepEqual([exec[9], exec[10]], ['node', '-e'])
    assert.deepEqual(exec.slice(12), [file, '1', '1', ''])
    assert.equal((await resolver.readSandboxFile('kv', file, 0, 0, file))?.lines[0], 'line0')
    assert.equal(await resolver.readSandboxFile('kv', file, 0, 0, path.join(tmp, 'Other.lean')), null)
    assert.equal(await resolver.readSandboxFile('kv', path.join(tmp, 'notes.txt')), null)
    assert.equal(await resolver.readSandboxFile('kv', path.join(tmp, 'Missing.lean')), null)
    const execs = () => calls.filter(call => call[0] === 'exec').length
    const before = execs()
    for (const [name, filePath, line, context] of [
      ['old', file, 0, 1], ['nope', file, 0, 1], ['kv', 'relative.lean', 0, 1], ['kv', file, -1, 1], ['kv', file, 0.5, 1], ['kv', file, 0, -1]
    ] as Array<[string, string, number, number]>) {
      assert.equal(await resolver.readSandboxFile(name, filePath, line, context), null)
    }
    assert.equal(execs(), before)

    assert.equal(await resolver.isCommandAvailable('kv', 'sh'), true)
    assert.equal(await resolver.isCommandAvailable('kv', 'sh'), true)
    assert.equal(await resolver.isCommandAvailable('kv', 'definitely-not-a-command-orca'), false)
    assert.equal(await resolver.isCommandAvailable('old', 'sh'), false)
    const probes = calls.filter(call => call[0] === 'exec' && call.at(-1) !== '' && call[9] !== 'node')
    assert.equal(probes.length, 2)
    assert.deepEqual(probes[0].slice(0, 7), ['exec', '-i', '-w', '/', 'kv', 'sh', '-c'])
    assert.deepEqual(probes[0].slice(8), ['--', 'sh'])

    // A compromised sandbox cannot hand back an oversized or inconsistent peek.
    const lying = new SandboxResolver({
      execSbx: async (args) => args[0] === 'ls'
        ? { stdout: JSON.stringify([{ name: 'kv', status: 'running', mounts: [] }]) }
        : { stdout: JSON.stringify({ filePath: '/x/A.lean', line: 0, startLine: 0, endLine: 0, lines: ['y'.repeat(5000)], truncated: false }) }
    })
    assert.equal(await lying.readSandboxFile('kv', '/x/A.lean'), null)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

// Layout: a plain local workspace, a local parent project, and an `.sbx` worktree inside it that only a
// sandbox may open.
const texts = {
  'local/Local.lean': 'def onHost := 1\n',
  'proj/Main.lean': 'def parent := 0\n',
  'proj/.sbx/worktrees/spec/Spec.lean': 'def inSandbox := 2\n',
  'proj/.sbx/worktrees/spec/Other.lean': 'def other := 3\n'
}

async function withIdentity(
  options: { sandboxes: unknown[] | Error | ((root: string) => unknown[]); workspaceIds?: string[] },
  check: (identity: FileIdentity, root: string, sbxCalls: string[][]) => Promise<void>
) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orca-lean4-sbx-identity-')))
  try {
    for (const [name, text] of Object.entries(texts)) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
      await fs.writeFile(path.join(root, name), text)
    }
    const all = [
      { id: 'local', kind: 'folder', name: 'local', path: path.join(root, 'local'), branch: null, hostId: 'local' },
      { id: 'proj', kind: 'folder', name: 'proj', path: path.join(root, 'proj'), branch: null, hostId: null },
      { id: 'sbx', kind: 'worktree', name: 'spec', path: path.join(root, 'proj/.sbx/worktrees/spec'), branch: 'spec', hostId: 'runtime:kv' }
    ]
    const workspaces = all.filter(item => options.workspaceIds?.includes(item.id) ?? true)
    const host = mockHost({ results: {
      'workspace.list': { workspaces, truncated: false },
      'workspace.readContext': { workspaceId: 'local', branch: 'main', displayName: 'local', terminals: [] }
    } })
    const list = typeof options.sandboxes === 'function' ? options.sandboxes(root) : options.sandboxes
    const { calls, resolver } = fakeSbx(list)
    let identity!: FileIdentity
    const worker = await mountWorker({ default(orca) { identity = new FileIdentity(orca, resolver) } }, { host })
    try {
      await check(identity, root, calls)
    } finally {
      await worker.deactivate()
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

const running = (containerMount?: string) => (root: string) => [{
  name: 'kv', status: 'running',
  mounts: [`${root}/proj/.sbx/worktrees:${containerMount ?? `${root}/proj/.sbx/worktrees`}`, `${root}/proj/.git:/git:ro`]
}]

async function listedDuring<T>(root: string, run: () => Promise<T>) {
  const lists = mock.method(fs, 'readdir')
  syncBuiltinESMExports()
  try {
    const result = await run()
    return { result, listed: lists.mock.calls.map(call => path.relative(root, String(call.arguments[0]))) }
  } finally {
    lists.mock.restore()
    syncBuiltinESMExports()
  }
}

test('a focused sandbox workspace binds through its running sandbox and is scanned first', async () => {
  await withIdentity({ sandboxes: running('/work') }, async (identity, root, sbxCalls) => {
    const { result, listed } = await listedDuring(root, () =>
      identity.register('p', { version: 1, workspaceId: 'sbx', text: texts['proj/.sbx/worktrees/spec/Spec.lean'] }))
    assert.deepEqual(listed, ['proj/.sbx/worktrees/spec'])
    assert.equal(result.identity?.relativePath, 'Spec.lean')
    assert.equal(result.identity?.resolutionTier, 'content-hash')
    assert.equal(result.identity?.hostId, 'runtime:kv')
    assert.equal(result.identity?.sandboxName, 'kv')
    assert.deepEqual(result.identity?.sandbox, {
      name: 'kv', hostMount: path.join(root, 'proj/.sbx/worktrees'), containerMount: '/work', containerRoot: '/work/spec'
    })
    const files = await identity.listFiles('sbx')
    assert.deepEqual(files.map(file => [file.relativePath, file.sandbox?.name, file.hostId]), [
      ['Other.lean', 'kv', 'runtime:kv'], ['Spec.lean', 'kv', 'runtime:kv']
    ])
    const manual = await identity.bindManually('q', { workspaceId: 'sbx', relativePath: 'Other.lean', text: texts['proj/.sbx/worktrees/spec/Other.lean'], version: 1 })
    assert.equal(manual.identity.sandboxName, 'kv')
    assert.equal(await identity.checkWorkspaceSandboxBlocked('sbx'), null)
    assert.ok(sbxCalls.length >= 1 && sbxCalls.every(call => call.join(' ') === 'ls --json'))
  })
})

test('local-only workspaces never invoke sbx and never claim .sbx files', async () => {
  await withIdentity({ sandboxes: running(), workspaceIds: ['local', 'proj'] }, async (identity, root, sbxCalls) => {
    const local = await identity.register('p', { version: 1, text: texts['local/Local.lean'] })
    assert.equal(local.identity?.relativePath, 'Local.lean')
    assert.equal(local.identity?.hostId, 'local')
    assert.equal(local.identity?.sandbox, undefined)
    assert.equal(local.identity?.sandboxName, undefined)
    const sandboxed = await identity.register('s', { version: 1, workspaceId: 'proj', text: texts['proj/.sbx/worktrees/spec/Spec.lean'] })
    assert.equal(sandboxed.identity, null)
    assert.ok(sandboxed.candidates.every(file => !file.filePath.includes('.sbx')))
    await assert.rejects(
      identity.bindManually('s', { workspaceId: 'proj', relativePath: '.sbx/worktrees/spec/Spec.lean', text: '', version: 2 }),
      hasCode('invalid_params')
    )
    const hostUri = pathToFileURL(path.join(root, 'proj/.sbx/worktrees/spec/Spec.lean')).href
    assert.equal((await identity.locateUris([hostUri])).size, 0)
    assert.equal(await identity.checkWorkspaceSandboxBlocked('proj'), null)
    assert.deepEqual(sbxCalls, [])
  })
})

for (const [label, sandboxes] of [
  ['stopped', (root: string) => running()(root).map(item => ({ ...item, status: 'stopped' }))],
  ['missing', enoent()]
] as const) {
  test(`a ${label} sandbox never binds its workspace as local`, async () => {
    await withIdentity({ sandboxes }, async (identity, root) => {
      const text = texts['proj/.sbx/worktrees/spec/Spec.lean']
      const result = await identity.register('p', { version: 1, workspaceId: 'sbx', text })
      assert.equal(result.identity, null)
      assert.equal(result.status, 'unresolved')
      assert.ok(result.candidates.every(file => !file.filePath.includes('.sbx') && !file.sandbox))
      assert.deepEqual(await identity.listFiles('sbx'), [])
      assert.equal(await identity.checkWorkspaceSandboxBlocked('sbx'), 'Sandbox not running for this workspace')
      assert.equal(await identity.checkWorkspaceSandboxBlocked('local'), null)
      identity.focusedWorkspaceId = 'sbx'
      assert.equal(await identity.checkWorkspaceSandboxBlocked(), 'Sandbox not running for this workspace')
      await assert.rejects(
        identity.bindManually('p', { workspaceId: 'sbx', relativePath: 'Spec.lean', text, version: 2 }),
        hasCode('sandbox_not_running', 'Sandbox not running for this workspace')
      )
      const hostUri = pathToFileURL(path.join(root, 'proj/.sbx/worktrees/spec/Spec.lean')).href
      assert.equal((await identity.locateUris([hostUri])).size, 0)
    })
  })
}

for (const mode of ['identical', 'remapped'] as const) {
  test(`locateUris maps ${mode} container URIs to sandbox files and keeps sandbox and local apart`, async () => {
    await withIdentity({ sandboxes: running(mode === 'remapped' ? '/work' : undefined) }, async (identity, root) => {
      const [spec] = (await identity.listFiles('sbx', 'Spec.lean'))
      const context = spec.sandbox!
      const hostUri = spec.uri
      const containerUri = pathToFileURL(path.posix.join(context.containerRoot, 'Spec.lean')).href
      const localUri = pathToFileURL(path.join(root, 'local/Local.lean')).href
      const missingUri = pathToFileURL(path.posix.join(context.containerRoot, 'Missing.lean')).href
      assert.equal(containerUri === hostUri, mode === 'identical')

      const inSandbox = await identity.locateUris([containerUri, missingUri, localUri, 'file:///elsewhere/X.lean'], context)
      assert.deepEqual([...inSandbox.keys()], [containerUri])
      const found = inSandbox.get(containerUri)!
      assert.equal(found.uri, hostUri)
      assert.equal(found.workspaceId, 'sbx')
      assert.equal(found.sandbox?.name, 'kv')

      const onHost = await identity.locateUris([localUri, hostUri, containerUri])
      assert.deepEqual([...onHost.keys()], [localUri])
      assert.equal(onHost.get(localUri)?.sandbox, undefined)

      assert.equal((await identity.locateUris([containerUri], { ...context, name: 'other' })).size, 0)
    })
  })
}

async function withTestBin(run: (tmp: string, bin: string) => Promise<void>) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orca-lean4-transport-')))
  const bin = path.join(tmp, 'bin')
  const originalPath = process.env.PATH
  try {
    await fs.mkdir(bin)
    process.env.PATH = bin + path.delimiter + originalPath
    await run(tmp, bin)
  } finally {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

function workspaceHost(root: string, hostId: string, serverCommand: string, other?: { path: string; hostId: string }) {
  return mockHost({ settings: { serverCommand }, results: {
    'workspace.list': { truncated: false, workspaces: [
      { id: 'ws', kind: 'folder', name: 'ws', path: root, hostId, branch: null },
      ...(other ? [{ id: 'other', kind: 'folder' as const, name: 'other', ...other, branch: null }] : [])
    ] },
    'editor.open': { opened: true },
    'statusBar.update': { ok: true }
  } })
}

test('the worker blocks registration, binding and Beam in stopped remote and .sbx workspaces', async () => {
  await withTestBin(async (tmp, bin) => {
    const marker = path.join(tmp, 'unexpected-exec')
    const sentinel = '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "ran")\n'
    for (const command of ['lean-beam', 'lake', 'lean', 'git', 'test-server']) {
      await fs.writeFile(path.join(bin, command), sentinel, { mode: 0o755 })
    }
    const blocked = 'Sandbox not running for this workspace'
    const text = 'def blocked := 42\n'
    const copy = path.join(tmp, 'local-copy')
    await fs.mkdir(copy)
    await fs.writeFile(path.join(copy, 'Main.lean'), text)
    for (const [dir, hostId] of [['remote', 'runtime:dead'], ['.sbx/worktree', 'local']]) {
      const root = path.join(tmp, dir)
      await fs.mkdir(root, { recursive: true })
      await fs.writeFile(path.join(root, 'Main.lean'), text)
      const list = JSON.stringify([{ name: 'dead', status: 'stopped', mounts: [root + ':/work'] }])
      await fs.writeFile(path.join(bin, 'sbx'), '#!/usr/bin/env node\n' +
        'if (process.argv.slice(2).join(" ") === "ls --json") console.log(' + JSON.stringify(list) + ')\n' +
        'else require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "sbx exec")\n', { mode: 0o755 })
      const host = workspaceHost(root, hostId, 'test-server', { path: copy, hostId: 'local' })
      const worker = await mountWorker(workerModule, { host })
      try {
        const input = { workspaceId: 'ws', text, version: 1 }
        const registration = await worker.request('lean.registerDocument', input)
        assert.equal(registration.identity, null)
        assert.equal(registration.beamAvailable, false)
        assert.ok(worker.posts.some(post => post.event === 'lean.serverStatus' &&
          (post.payload as { message?: string }).message === blocked))
        await assert.rejects(worker.request('lean.bindDocument', { ...input, relativePath: 'Main.lean' }), /Sandbox not running for this workspace/)
        const probe = await worker.request('lean.beamProbe', { action: 'goals' })
        assert.equal(probe.summary, blocked)
        assert.equal(probe.available, false)
        const beam = new BeamManager()
        try {
          assert.equal((await beam.probe(root, 'Main.lean', { action: 'sync' }, undefined, undefined, hostId)).summary, blocked)
        } finally {
          await beam.disposeAll()
        }
      } finally {
        await worker.deactivate()
      }
      assert.equal(existsSync(marker), false)
    }
  })
})

const containerMount = '/mounted workspace'
const toolchain = '/container-toolchain/Init/Prelude.lean'

// Execute the real positional sh scripts in a simulated mount namespace. Every command,
// including an invalid or stopped exec, is recorded before validation.
async function installSandboxTools(tmp: string, bin: string, hostMount: string, sandboxName = 'live') {
  const containerBin = path.join(tmp, 'container-bin')
  const containerOnly = path.join(tmp, 'toolchain')
  const log = path.join(tmp, 'commands.jsonl')
  const stopped = path.join(tmp, 'stopped')
  await fs.mkdir(containerBin)
  await fs.mkdir(containerOnly)
  await fs.writeFile(path.join(containerOnly, 'Prelude.lean'), 'def containerPrelude := 7\n')
  const otherMount = path.join(tmp, 'second-mount')
  await fs.mkdir(otherMount)
  const config = { sandboxName, hostMount, containerMount, otherMount, containerOnly, containerBin, toolchain, tmp, log, stopped }
  const header = '#!/usr/bin/env node\nconst config = ' + JSON.stringify(config) + '\n'
  const fakeSbx = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const assert = require('node:assert/strict')
const argv = process.argv.slice(2)
fs.appendFileSync(config.log, JSON.stringify({ pid: process.pid, argv, stopped: fs.existsSync(config.stopped) }) + '\n')
if (argv[0] === 'ls') {
  assert.deepEqual(argv, ['ls', '--json'])
  console.log(JSON.stringify([
    { name: 'dead', status: 'stopped', mounts: [config.hostMount + ':/old'] },
    { name: config.sandboxName, status: fs.existsSync(config.stopped) ? 'stopped' : 'running',
      mounts: [config.hostMount + ':' + config.containerMount, config.otherMount + ':/other', config.containerOnly + ':/readonly:ro'] }
  ]))
} else {
  const [op, interactive, workdir, cwd, name, shell, dashC, script, separator, ...args] = argv
  assert.deepEqual([op, interactive, workdir, name, shell, dashC, separator], ['exec', '-i', '-w', config.sandboxName, 'sh', '-c', '--'])
  assert.ok(!fs.existsSync(config.stopped))
  function map(arg) {
    if (arg === config.containerMount || arg.startsWith(config.containerMount + '/')) {
      return config.hostMount + arg.slice(config.containerMount.length)
    }
    if (arg.startsWith('/other/')) return path.join(config.otherMount, arg.slice(7))
    if (arg === config.toolchain) return path.join(config.containerOnly, 'Prelude.lean')
    if (arg.startsWith('/tmp/orca-lean4-beam-')) return path.join(config.tmp, path.basename(arg))
    return arg
  }
  const reading = args[0] === 'node' && args[1] === '-e'
  const inner = script.replace('$HOME/.local/bin:$HOME/.elan/bin', '$FAKE_CONTAINER_BIN')
  const result = spawnSync(shell, ['-c', inner, '--', ...args.map(map)], {
    env: { ...process.env, FAKE_CONTAINER_BIN: config.containerBin },
    cwd: map(cwd), stdio: ['inherit', reading ? 'pipe' : 'inherit', 'inherit'], encoding: 'utf8'
  })
  if (reading && result.status === 0) {
    const peek = JSON.parse(result.stdout)
    assert.equal(peek.filePath, map(config.toolchain))
    console.log(JSON.stringify({ ...peek, filePath: config.toolchain }))
  }
  process.exitCode = result.status ?? 1
}
`
  const fakeBeam = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const [flag, root, command, ...args] = process.argv.slice(2)
assert.equal(flag, '--root')
assert.equal(root, process.cwd())
const session = process.env.BEAM_SESSION_ROOT
assert.ok(fs.statSync(session).isDirectory())
const pidFile = path.join(session, 'owner')
const stdin = command === 'run-at' ? fs.readFileSync(0, 'utf8') : undefined
fs.appendFileSync(config.log, JSON.stringify({ pid: process.pid, command, session, args, stdin }) + '\n')
function reply(result) { console.log(JSON.stringify({ ok: true, result })) }
switch (command) {
  case 'serve':
    fs.writeFileSync(pidFile, String(process.pid), { flag: 'wx' })
    reply({ state: 'running', session_dir: session })
    setInterval(() => {}, 60000)
    break
  case 'update': reply({ version: 4 }); break
  case 'goals': reply({ goals: [{ target: 'sandboxGoal' }] }); break
  case 'run-at': reply({ success: true }); break
  case 'stop':
    process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGTERM')
    reply({})
    break
  default: throw new Error('Unexpected Beam command ' + command)
}
`
  await fs.writeFile(path.join(bin, 'sbx'), header + fakeSbx, { mode: 0o755 })
  await fs.writeFile(path.join(containerBin, 'lean-beam'), header + fakeBeam, { mode: 0o755 })
  return { log, stopped, otherMount }
}

test('a remapped sbx workspace runs nested Lake LSP, RPC, peeks and Beam through sbx exec', async () => {
  await withTestBin(async (tmp, bin) => {
    const root = path.join(tmp, '.sbx', 'worktree')
    const project = "Lake $nested's project"
    const projectRoot = path.join(root, project)
    const containerRoot = path.posix.join(containerMount, project)
    const file = 'Main.lean'
    const helper = 'Helper.lean'
    const dep = '.lake/packages/test/Lib.lean'
    const text = 'def main := helper\n#check library\n#check prelude\n-- ERROR_MARKER\n'
    await fs.mkdir(path.join(projectRoot, path.dirname(dep)), { recursive: true })
    await fs.writeFile(path.join(projectRoot, 'lakefile.toml'), 'name = "nested"\n')
    await fs.writeFile(path.join(projectRoot, file), text)
    await fs.writeFile(path.join(projectRoot, helper), 'def helper := 0\n')
    await fs.writeFile(path.join(projectRoot, dep), 'def library := 1\n')
    const { log, stopped, otherMount } = await installSandboxTools(tmp, bin, root)
    await fs.writeFile(path.join(otherMount, 'Shared.lean'), 'def shared := 2\n')
    const range = { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } }
    const location = (filePath: string) => ({ uri: pathToFileURL(filePath).href, range })
    const external = location(toolchain)
    assert.equal(existsSync(toolchain), false)
    await fs.writeFile(path.join(projectRoot, 'replies.json'), JSON.stringify({
      definition: { helper: location(path.posix.join(containerRoot, helper)), library: location(path.posix.join(containerRoot, dep)) },
      typeDefinition: { prelude: external }, declaration: { helper: location('/other/Shared.lean') }
    }))
    await fs.copyFile(path.resolve('test/mock-lsp-server.mjs'), path.join(projectRoot, 'mock-lsp-server.mjs'))
    await fs.writeFile(path.join(projectRoot, 'server.mjs'), `
import './mock-lsp-server.mjs'
import { appendFileSync } from 'node:fs'
appendFileSync('lsp.pids', process.pid + '\\n')
process.stdin.on('data', chunk => appendFileSync('requests.wire', chunk))
`)
    const host = workspaceHost(root, 'runtime:live', 'node server.mjs --navigation-replies replies.json',
      { path: otherMount, hostId: 'runtime:live' })
    const worker = await mountWorker(workerModule, { host })
    const containerUri = pathToFileURL(path.posix.join(containerRoot, file)).href
    const hostUri = pathToFileURL(path.join(projectRoot, file)).href
    const tactic = 'first\n  | exact "α $HOME"\n'
    try {
      const reg = await worker.request('lean.registerDocument', { workspaceId: 'ws', text, version: 1 })
      assert.equal(reg.identity?.uri, hostUri)
      assert.equal(reg.identity?.sandboxName, 'live')
      assert.equal(reg.identity?.sandbox?.containerRoot, containerMount)
      assert.equal(reg.beamAvailable, true)
      const at = { line: 0, character: 13 }
      assert.match((await worker.request('lean.hover', at))?.markdown ?? '', /helper/)
      for (const event of ['lean.diagnostics', 'lean.fileProgress']) {
        assert.ok(worker.posts.some(post => post.event === event && (post.payload as { uri: string }).uri === hostUri))
      }
      const local = await worker.request('lean.definition', at)
      assert.equal(local.kind, 'external-file')
      assert.equal(local.location?.uri, pathToFileURL(path.join(projectRoot, helper)).href)
      assert.equal(local.peek?.canOpenInEditor, false)
      assert.equal(local.peek?.lines[0], 'def helper := 0')
      const shared = await worker.request('lean.declaration', at)
      assert.equal(shared.kind, 'external-file')
      assert.equal(shared.location?.uri, pathToFileURL(path.join(otherMount, 'Shared.lean')).href)
      assert.equal(shared.peek?.canOpenInEditor, false)
      assert.equal(shared.peek?.lines[0], 'def shared := 2')
      const reopenedShared = await worker.request('lean.openLocation', { uri: shared.location!.uri, ...range.start })
      assert.equal(reopenedShared.kind, 'external-file')
      assert.equal(reopenedShared.peek?.canOpenInEditor, false)
      const dependency = await worker.request('lean.definition', { line: 1, character: 8 })
      assert.equal(dependency.kind, 'external-file')
      assert.equal(dependency.peek?.targetKind, 'dependency')
      assert.equal(dependency.peek?.canOpenInEditor, false)
      assert.equal(dependency.peek?.lines[0], 'def library := 1')
      const opened = await worker.request('lean.openLocation', { uri: dependency.location!.uri, ...range.start, openInEditor: true })
      assert.equal(opened.kind, 'external-file')
      assert.equal(opened.peek?.canOpenInEditor, false)
      assert.deepEqual(host.callsOf('editor.open'), [])
      assert.equal(await worker.request('lean.readExternalFile', { uri: external.uri }), null)
      const peek = await worker.request('lean.typeDefinition', { line: 2, character: 8 })
      assert.equal(peek.kind, 'external-file')
      assert.equal(peek.peek?.targetKind, 'external')
      assert.equal(peek.peek?.lines[0], 'def containerPrelude := 7')
      assert.equal((await worker.request('lean.readExternalFile', { uri: external.uri }))?.filePath, toolchain)
      const rpc = await worker.request('lean.rpcInfo', at)
      assert.equal(rpc?.connected, true)
      assert.equal(rpc?.goals[0].type, 'P')
      const goals = await worker.request('lean.beamProbe', { action: 'goals', ...at })
      assert.deepEqual(goals.goals, ['⊢ sandboxGoal'], goals.summary)
      const ran = await worker.request('lean.beamProbe', { action: 'run-at', tactic, ...at })
      assert.equal(ran.ok, true, ran.summary)
      await worker.request('lean.didChange', { text: text + '-- edit', version: 2 })
      assert.equal((await worker.request('lean.restartFile', {})).ok, true)

      // An existing session and a warm availability cache cannot authorize a later exec.
      await fs.writeFile(stopped, '')
      assert.equal((await worker.request('lean.beamProbe', { action: 'goals' })).summary, 'Sandbox not running for this workspace')
      assert.equal((await worker.request('lean.restartServer', {})).ok, false)
      assert.ok(worker.posts.some(post => post.event === 'lean.serverStatus' &&
        (post.payload as { message?: string }).message === 'Sandbox not running for this workspace'))
      await fs.unlink(stopped)
      assert.equal((await worker.request('lean.restartServer', {})).ok, true)
      assert.match((await worker.request('lean.hover', at))?.markdown ?? '', /helper/)
    } finally {
      await fs.rm(stopped, { force: true })
      await worker.deactivate()
    }

    const entries = (await fs.readFile(log, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line) as {
      pid: number; argv?: string[]; stopped?: boolean; command?: string; args?: string[]; session?: string; stdin?: string
    })
    const execs = entries.flatMap(entry => entry.argv?.[0] === 'exec' ? [entry.argv] : [])
    assert.ok(!entries.some(entry => entry.argv?.[0] === 'exec' && entry.stopped))
    assert.ok(execs.every(args => args[1] === '-i' && args[4] === 'live' && !args.includes('-t')))
    assert.equal(execs.filter(args => args.includes('server.mjs') && args[3] === containerRoot).length, 2)
    assert.ok(execs.some(args => args.includes(toolchain) && args.includes('-e')))
    assert.deepEqual(entries.flatMap(e => e.command ? [e.command] : []), ['serve', 'update', 'goals', 'update', 'run-at', 'stop'])
    assert.deepEqual(entries.find(e => e.command === 'update')?.args, [file])
    assert.equal(entries.find(e => e.command === 'run-at')?.stdin, tactic)
    const session = entries.find(e => e.command === 'serve')!.session!
    assert.equal(existsSync(session), false)
    const cleanup = execs.find(args => args.includes('rm'))
    assert.match(cleanup?.at(-1) ?? '', /^\/tmp\/orca-lean4-beam-\d+-[\da-f-]+$/)

    const wire = await fs.readFile(path.join(projectRoot, 'requests.wire'), 'utf8')
    // Generated request bodies are compact JSON with no literal CR/LF.
    const messages = wire.split(/Content-Length: \d+\r\n\r\n/).slice(1).map(body => JSON.parse(body))
    for (const message of messages) {
      if (message.method === 'initialize') {
        assert.equal(message.params.rootUri, pathToFileURL(containerRoot).href)
        assert.equal(message.params.processId, null)
      }
      const uri = message.params?.textDocument?.uri ?? message.params?.uri
      if (uri) assert.equal(uri, containerUri, message.method)
    }
    for (const method of ['initialize', 'textDocument/didOpen', 'textDocument/didChange', 'textDocument/didClose',
      '$/lean/rpc/connect', '$/lean/rpc/call', 'shutdown', 'exit']) {
      assert.ok(messages.some(request => request.method === method), method)
    }
    const lspPids = (await fs.readFile(path.join(projectRoot, 'lsp.pids'), 'utf8')).trim().split('\n').map(Number)
    assert.equal(lspPids.length, 2)
    for (const pid of new Set([...lspPids, ...entries.map(entry => entry.pid)])) {
      assert.throws(() => process.kill(pid, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH')
    }
  })
})

test('paired sandbox registration and cross-file definitions use sbx and fall back to expandable peeks', async () => {
  await withTestBin(async (tmp, bin) => {
    const root = path.join(tmp, '.sbx/repo')
    const local = path.join(tmp, 'old-worktree')
    const name = 'demo-sandbox'
    const text = 'def specDef := helper\n'
    const helperText = 'def helper := 0\n' + '-- context\n'.repeat(100)
    for (const dir of [root, local]) {
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, 'SpecDefs.lean'), text)
    }
    await fs.writeFile(path.join(root, 'Helper.lean'), helperText)
    const { log } = await installSandboxTools(tmp, bin, root, name)
    await fs.copyFile(path.resolve('test/mock-lsp-server.mjs'), path.join(root, 'server.mjs'))
    const position = { line: 0, character: 4 }
    await fs.writeFile(path.join(root, 'replies.json'), JSON.stringify({
      definition: { helper: { uri: pathToFileURL(path.posix.join(containerMount, 'Helper.lean')).href,
        range: { start: position, end: { ...position, character: 10 } } } }
    }))
    const server = 'node server.mjs --navigation-replies replies.json'
    for (const listed of [false, true]) {
      const workspaceId = listed ? 'other' : `sbx:${name}:${containerMount}`
      const host = workspaceHost(local, 'local', server, listed ? { path: root, hostId: `runtime:${name}` } : undefined)
      host.respond('workspace.readContext', null)
      host.respond('editor.open', () => { throw hostError('unavailable', 'Sandbox tab belongs to a paired runtime') })
      const worker = await mountWorker(workerModule, { host })
      try {
        await worker.emit('workspace.changed', { context: { workspaceId: 'ws', branch: 'old', displayName: 'Old', terminals: [] } })
        const reg = await worker.request('lean.registerDocument', { text, version: 1 })
        assert.equal(reg.identity?.workspaceId, workspaceId)
        assert.equal(reg.identity?.sandboxName, name)
        assert.equal(reg.identity?.filePath, path.join(root, 'SpecDefs.lean'))
        const result = await worker.request('lean.definition', { line: 0, character: text.indexOf('helper') + 1 })
        assert.equal(result.kind, 'external-file')
        assert.equal(result.message, 'Opened sandbox file in read-only peek')
        assert.equal(result.peek?.workspaceId, workspaceId)
        assert.equal(result.peek?.targetKind, 'workspace')
        assert.equal(result.peek?.canOpenInEditor, false)
        assert.equal(result.peek?.lines[0], 'def helper := 0')
        assert.deepEqual(host.callsOf('editor.open'), [])
        const expanded = await worker.request('lean.readExternalFile', { uri: result.peek!.uri, line: 0, contextLines: 80 })
        assert.equal(expanded?.endLine, 80)
        assert.equal(expanded?.workspaceId, workspaceId)
        assert.equal(expanded?.canOpenInEditor, false)
        const bound = await worker.request('lean.bindDocument', { workspaceId, relativePath: 'Helper.lean', text: helperText, version: 2 })
        assert.equal(bound.pendingJump, null)
      } finally {
        await worker.deactivate()
      }
    }
    const entries = (await fs.readFile(log, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
    const servers = entries.filter(entry => entry.argv?.includes('server.mjs'))
    assert.equal(servers.length, 2)
    assert.ok(servers.every(entry => entry.argv[0] === 'exec' && entry.argv[1] === '-i' && entry.argv[4] === name))
  })
})

test('workspace restart and removal reach both nested project sessions', async () => {
  await withTestBin(async (tmp, bin) => {
    const root = path.join(tmp, 'workspace')
    const { log } = await installSandboxTools(tmp, bin, root)
    const projects = ['first', 'second']
    for (const project of projects) {
      const dir = path.join(root, project)
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, 'lakefile.toml'), '')
      await fs.writeFile(path.join(dir, 'Main.lean'), 'def ' + project + ' := 1\n')
      await fs.copyFile(path.resolve('test/mock-lsp-server.mjs'), path.join(dir, 'mock-lsp-server.mjs'))
    }
    const host = workspaceHost(root, 'runtime:live', 'node mock-lsp-server.mjs')
    const worker = await mountWorker(workerModule, { host })
    try {
      for (const project of projects) {
        const text = await fs.readFile(path.join(root, project, 'Main.lean'), 'utf8')
        await worker.request('lean.bindDocument', { workspaceId: 'ws', relativePath: project + '/Main.lean', text, version: 1 })
        assert.match((await worker.request('lean.hover', { line: 0, character: 4 }))?.markdown ?? '', new RegExp(project))
        assert.deepEqual((await worker.request('lean.beamProbe', { action: 'goals' })).goals, ['⊢ sandboxGoal'])
      }
      // mountWorker has one editor panel. The first server is idle after the rebind:
      // restart must shut it down and relaunch only the project with an open document.
      assert.equal((await worker.request('lean.restartServer', {})).ok, true)
      const bindWithBeam = await worker.request('lean.bindDocument', {
        workspaceId: 'ws',
        relativePath: 'second/Main.lean',
        text: await fs.readFile(path.join(root, 'second', 'Main.lean'), 'utf8'),
        version: 2
      })
      assert.equal(bindWithBeam.beamAvailable, true)
      const beforeRemoval = (await fs.readFile(log, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
      const firstServer = beforeRemoval.find(e => e.argv?.[3] === path.posix.join(containerMount, 'first') &&
        e.argv.includes('mock-lsp-server.mjs'))
      assert.throws(() => process.kill(firstServer.pid, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH')
      await worker.emit('workspace.removed', { workspaceId: 'ws', kind: 'folder', path: root })
      const entries = (await fs.readFile(log, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line) as {
        pid: number; argv?: string[]; command?: string; session?: string
      })
      for (const project of projects) {
        const cwd = path.posix.join(containerMount, project)
        assert.equal(entries.filter(e => e.argv?.[3] === cwd && e.argv.includes('mock-lsp-server.mjs')).length, project === 'first' ? 1 : 2)
      }
      const sessions = entries.filter(e => e.command === 'serve').map(e => e.session!)
      assert.equal(new Set(sessions).size, 2)
      assert.deepEqual(entries.filter(e => e.command === 'stop').map(e => e.session).sort(), sessions.sort())
      for (const session of sessions) assert.equal(existsSync(session), false)
      for (const { pid } of entries) {
        assert.throws(() => process.kill(pid, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH')
      }
    } finally {
      await worker.deactivate()
    }
  })
})

async function withTempDir(run: (tmp: string) => Promise<void>) {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lean-sbx-reg-')))
  try {
    await run(tmp)
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

test('discovers writable project roots and two levels of worktrees, preferring listed workspace IDs', async () => {
  await withTempDir(async tmp => {
    const repo = path.join(tmp, '.sbx/repo')
    const trees = path.join(tmp, '.sbx/worktrees')
    const gitRoot = path.join(tmp, 'checkout')
    const lakeRoot = path.join(tmp, 'lake')
    const ignored = ['.formalising', '.ada', '.planning', '.scratch', '.claude', '.git']
    const files = [
      '.sbx/repo/Main.lean', '.sbx/worktrees/direct/.git', '.sbx/worktrees/direct/nested/lakefile.lean',
      '.sbx/worktrees/repo/spec/lean-toolchain', '.sbx/worktrees/too/deep/worktree/.git',
      '.sbx/worktrees/.hidden/lakefile.lean', '.sbx/worktrees/node_modules/lean-toolchain',
      'checkout/.git/config', 'lake/lakefile.toml', 'readonly/.git', 'stopped/.git', 'notes/file.txt',
      ...ignored.map(segment => `${segment}/config/lakefile.lean`)
    ]
    for (const relative of files) {
      const file = path.join(tmp, relative)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, '')
    }
    const alias = path.join(tmp, 'alias')
    await fs.symlink(repo, alias)
    const { resolver } = fakeSbx([
      { name: 'live', status: 'running', mounts: [
        `${repo}:/repo`, `${alias}:/alias`, `${trees}:/trees`, `${gitRoot}:/git`, `${lakeRoot}:/lake`,
        `${tmp}/readonly:/ro:ro`, `${tmp}/notes:/notes`, `${tmp}/missing:/missing`, `${repo}/Main.lean:/file`,
        ...ignored.map(segment => `${tmp}/${segment}/config:/config`)
      ] },
      { name: 'old', status: 'stopped', mounts: [`${tmp}/stopped:/old`] }
    ])
    const discovered = await resolver.discoverWorkspaces(true)
    assert.deepEqual(discovered.map(w => w.id).sort(), [
      'sbx:live:/git', 'sbx:live:/lake', 'sbx:live:/repo', 'sbx:live:/trees/direct', 'sbx:live:/trees/repo/spec'
    ])
    for (const [containerRoot, root, name, kind] of [
      ['/repo', repo, 'live (repo)', 'folder'], ['/git', gitRoot, 'live (checkout)', 'folder'],
      ['/lake', lakeRoot, 'live (lake)', 'folder'], ['/trees/direct', path.join(trees, 'direct'), 'live/direct', 'worktree'],
      ['/trees/repo/spec', path.join(trees, 'repo/spec'), 'live/spec', 'worktree']
    ]) {
      assert.deepEqual(discovered.find(w => w.root === root), {
        id: `sbx:live:${containerRoot}`, hostId: 'sbx:live', name, kind, path: root, root, branch: null,
        sandbox: { name: 'live', hostMount: kind === 'worktree' ? trees : root,
          containerMount: kind === 'worktree' ? '/trees' : containerRoot, containerRoot }
      })
    }
    const host = workspaceHost(repo, 'runtime:live', '')
    let identity!: FileIdentity
    const worker = await mountWorker({ default(orca) { identity = new FileIdentity(orca, resolver) } }, { host })
    try {
      const files = await identity.listFiles(undefined, 'Main.lean')
      assert.deepEqual(files.map(f => [f.workspaceId, f.workspaceName, f.sandbox?.name]), [['ws', 'ws', 'live']])
      assert.equal((await identity.listFiles('sbx:live:/repo', 'Main.lean'))[0]?.workspaceId, 'ws')
    } finally {
      await worker.deactivate()
    }
  })
})

test('paired tabs search sandbox projects, headers and packages before local twins and remember the picker choice', async () => {
  await withTempDir(async tmp => {
    const local = path.join(tmp, 'local')
    const repo = path.join(tmp, '.sbx/repo')
    const trees = path.join(tmp, '.sbx/worktrees')
    const wt = path.join(trees, 'repo/crate-specs')
    const wtTwo = path.join(trees, 'repo/crate-specs-b')
    const pkg = '.lake/packages/dep/Dep.lean'
    const twin = 'def specDef := 1\n'
    const wtTwin = 'def worktreeOnlyTwin := 9\n'
    const edited = 'def specDef := 2 + 3\n'
    for (const dir of [local, repo, wt, wtTwo, path.dirname(path.join(repo, pkg))]) await fs.mkdir(dir, { recursive: true })
    for (const dir of [local, repo, wt]) await fs.writeFile(path.join(dir, 'SpecDefs.lean'), twin)
    for (const dir of [wt, wtTwo]) await fs.writeFile(path.join(dir, 'WorktreeTwin.lean'), wtTwin)
    await fs.writeFile(path.join(wt, '.git'), '')
    await fs.writeFile(path.join(wtTwo, '.git'), '')
    const { calls, resolver } = fakeSbx([{ name: 'kv', status: 'running', mounts: [`${repo}:/repo`, `${trees}:/trees`] }])
    const host = workspaceHost(local, 'local', '')
    host.respond('workspace.readContext', null)
    let identity!: FileIdentity
    const worker = await mountWorker({ default(orca) { identity = new FileIdentity(orca, resolver) } }, { host })
    try {
      identity.focusedWorkspaceId = 'ws'
      host.respond('workspace.readContext', () => { throw hostError('unavailable', 'Context unavailable') })
      assert.equal(await identity.resolvePreferredWorkspace(), 'ws')
      host.respond('workspace.readContext', { branch: '', displayName: '', terminals: [] })
      assert.equal(await identity.resolvePreferredWorkspace(), undefined)
      host.respond('workspace.readContext', null)
      await identity.bindManually('old', { workspaceId: 'ws', relativePath: 'SpecDefs.lean', text: twin, version: 1 })
      assert.deepEqual(calls, [])
      const listed = await identity.listFiles(undefined, 'SpecDefs')
      assert.deepEqual(listed.map(f => f.workspaceId), ['sbx:kv:/repo', 'sbx:kv:/trees/repo/crate-specs', 'ws'])

      // Primary .sbx/repo takes priority over identical copies in historical worktrees.
      const repoBind = await identity.register('repo-tab', { text: twin, version: 1 })
      assert.equal(repoBind.status, 'resolved')
      assert.equal(repoBind.identity?.workspaceId, 'sbx:kv:/repo')
      const repoReplace = await identity.syncReplaced('repo-tab-2', { text: twin, version: 1 })
      assert.equal(repoReplace.status, 'resolved')
      assert.equal(repoReplace.identity?.workspaceId, 'sbx:kv:/repo')

      // Identical files present only across multiple worktrees remain ambiguous until chosen.
      const candidates = await identity.register('tab', { text: wtTwin, version: 1 })
      assert.equal(candidates.status, 'ambiguous')
      assert.deepEqual(candidates.candidates.map(f => [f.workspaceName, f.sandbox?.name]).sort(),
        [['kv/crate-specs', 'kv'], ['kv/crate-specs-b', 'kv']])
      const replacement = await identity.syncReplaced('tab', { text: wtTwin, version: 2 })
      assert.equal(replacement.status, 'ambiguous')
      assert.deepEqual(replacement.candidates.map(f => f.workspaceId).sort(),
        ['sbx:kv:/trees/repo/crate-specs', 'sbx:kv:/trees/repo/crate-specs-b'])
      const picked = candidates.candidates.find(f => f.workspaceName === 'kv/crate-specs')!
      await identity.bindManually('tab', { ...picked, text: wtTwin, version: 3 })
      assert.equal((await identity.register('reopen', { text: wtTwin, version: 1 })).identity?.workspaceId, picked.workspaceId)
      assert.equal((await identity.syncReplaced('replaced', { text: wtTwin, version: 1 })).identity?.workspaceId, picked.workspaceId)

      // Manual binding to a worktree twin also overrides the primary repo on reopen.
      const wtBoot = listed.find(f => f.workspaceId === 'sbx:kv:/trees/repo/crate-specs')!
      await identity.bindManually('repo-tab', { ...wtBoot, text: twin, version: 2 })
      assert.equal((await identity.register('reopen-wt', { text: twin, version: 1 })).identity?.workspaceId, wtBoot.workspaceId)

      await fs.unlink(path.join(wt, 'SpecDefs.lean'))
      await fs.writeFile(path.join(local, 'Edited.lean'), edited)
      assert.equal((await identity.register('edited', { text: edited, version: 1 })).identity?.resolutionTier, 'fuzzy-header')
      assert.equal((await identity.syncReplaced('edited-replaced', { text: edited, version: 1 })).identity?.workspaceId, 'sbx:kv:/repo')
      const depText = 'def fromDependency := 4\n'
      await fs.writeFile(path.join(local, 'Dep.lean'), depText)
      await fs.writeFile(path.join(repo, pkg), depText)
      assert.equal((await identity.register('dep', { text: depText, version: 1 })).identity?.relativePath, pkg)
      assert.equal((await identity.syncReplaced('dep-replaced', { text: depText, version: 1 })).identity?.relativePath, pkg)
      const onlyLocal = '-- unique to local\n'
      await fs.writeFile(path.join(local, 'Local.lean'), onlyLocal)
      assert.equal((await identity.register('local', { text: onlyLocal, version: 1 })).identity?.workspaceId, 'ws')
      assert.equal((await identity.syncReplaced('local-replaced', { text: onlyLocal, version: 1 })).identity?.workspaceId, 'ws')
      assert.equal((await identity.register('gone', { workspaceId: 'sbx:kv:/gone', text: onlyLocal, version: 1 })).identity, null)
      const newFile = '-- first save in the sandbox\n'
      await identity.register('save', { text: newFile, version: 1 })
      await identity.observeSave({ workspaceId: 'sbx:kv:/repo', path: 'New.lean', text: newFile }, () => {})
      assert.equal(identity.panels.get('save')?.identity?.workspaceId, 'sbx:kv:/repo')
    } finally {
      await worker.deactivate()
    }
  })
})

test('discovered sandboxes order primary repos before worktrees and balance unfiltered picker listings', async () => {
  await withTempDir(async tmp => {
    const repoA = path.join(tmp, 'a/.sbx/repo')
    const repoB = path.join(tmp, 'b/.sbx/repo')
    const treesA = path.join(tmp, 'a/.sbx/worktrees')
    const wtOld = path.join(treesA, 'repo/wt-old')
    const wtNew = path.join(treesA, 'repo/wt-new')
    for (const dir of [repoA, repoB, wtOld, wtNew]) await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(wtOld, '.git'), '')
    await fs.writeFile(path.join(wtNew, '.git'), '')
    await fs.utimes(wtOld, new Date('2025-01-01T00:00:00Z'), new Date('2025-01-01T00:00:00Z'))
    await fs.utimes(wtNew, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))
    for (let i = 0; i < 60; i++) {
      await fs.writeFile(path.join(repoA, `File${String(i).padStart(3, '0')}.lean`), `def a${i} := ${i}\n`)
    }
    await fs.writeFile(path.join(repoB, 'TargetB.lean'), 'def targetB := 1\n')
    await fs.writeFile(path.join(wtNew, 'OnlyInWorktree.lean'), 'def onlyWt := 1\n')
    const { resolver } = fakeSbx([
      { name: 'alpha', status: 'running', mounts: [`${repoA}:/a`, `${treesA}:/trees`] },
      { name: 'beta', status: 'running', mounts: [`${repoB}:/b`] }
    ])
    const host = mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false }, 'workspace.readContext': null } })
    let identity!: FileIdentity
    const worker = await mountWorker({ default(orca) { identity = new FileIdentity(orca, resolver) } }, { host })
    try {
      const discovered = await resolver.discoverWorkspaces()
      assert.deepEqual(discovered.map(w => w.id), [
        'sbx:alpha:/a',
        'sbx:beta:/b',
        'sbx:alpha:/trees/repo/wt-new',
        'sbx:alpha:/trees/repo/wt-old'
      ])
      const unfiltered = await identity.listFiles(undefined, '')
      assert.ok(unfiltered.some(f => f.sandbox?.name === 'beta' && f.relativePath === 'TargetB.lean'))
      const wtReg = await identity.register('wt-only', { text: 'def onlyWt := 1\n', version: 1 })
      assert.equal(wtReg.status, 'resolved')
      assert.equal(wtReg.identity?.workspaceId, 'sbx:alpha:/trees/repo/wt-new')
    } finally {
      await worker.deactivate()
    }
  })
})

test('findLeanProjectRoot ignores manifests under .lake/packages and skips above .lake', async () => {
  await withTempDir(async (tmp) => {
    const ws = path.join(tmp, 'repo')
    const depFile = path.join(ws, '.lake/packages/mathlib/Mathlib/Foo.lean')
    await fs.mkdir(path.dirname(depFile), { recursive: true })
    await fs.writeFile(path.join(ws, 'lakefile.toml'), '')
    await fs.writeFile(path.join(ws, '.lake/packages/mathlib/lakefile.lean'), '')
    await fs.writeFile(path.join(ws, '.lake/packages/mathlib/lean-toolchain'), '')
    await fs.writeFile(depFile, 'def foo := 1\n')
    assert.equal(findLeanProjectRoot(depFile, ws), ws)

    const sub = path.join(ws, 'subproj')
    const subDepFile = path.join(sub, '.lake/packages/dep/Dep.lean')
    await fs.mkdir(path.dirname(subDepFile), { recursive: true })
    await fs.writeFile(path.join(sub, 'lakefile.toml'), '')
    await fs.writeFile(path.join(sub, '.lake/packages/dep/lakefile.toml'), '')
    await fs.writeFile(subDepFile, 'def dep := 2\n')
    assert.equal(findLeanProjectRoot(subDepFile, ws), sub)
  })
})

test('review regressions: lexical .sbx symlink, unmounted remote block, hostId match, and ro mount shadow', async () => {
  await withTempDir(async (tmp) => {
    // 1. Wrapped sbx ls JSON shape parses cleanly.
    const wrapped = parseSbxListJson(JSON.stringify({
      sandboxes: [{ name: 'sbx-wrapped', status: 'running', mounts: ['/a:/a'], workspaces: ['/a'] }]
    }))
    assert.equal(wrapped.length, 1)
    assert.equal(wrapped[0].name, 'sbx-wrapped')

    // 2. Two running sandboxes sharing an equal-depth mount honor preferredHostId, and a deeper
    // :ro mount shadows a shallower RW mount in matchContainerPath.
    const sharedDir = path.join(tmp, 'shared')
    const roDir = path.join(sharedDir, 'readonly')
    await fs.mkdir(roDir, { recursive: true })
    const resolver = new SandboxResolver({
      execSbx: async () => ({
        stdout: JSON.stringify([
          { name: 'sbx-a', status: 'running', mounts: [`${sharedDir}:/work`], workspaces: [sharedDir] },
          {
            name: 'sbx-b',
            status: 'running',
            mounts: [`${sharedDir}:/work`, `${roDir}:/work/readonly:ro`],
            workspaces: [sharedDir]
          },
          { name: 'sbx-stopped', status: 'stopped', mounts: [`${sharedDir}:/work`], workspaces: [sharedDir] }
        ])
      })
    })
    const matched = await resolver.matchHostPath(sharedDir, true, 'runtime:sbx-b')
    assert.equal(matched?.name, 'sbx-b')
    // A named stopped sandbox must fail closed instead of falling over to another running sandbox.
    assert.equal(await resolver.matchHostPath(sharedDir, true, 'runtime:sbx-stopped'), null)
    const roMapped = await resolver.matchContainerPath('sbx-b', '/work/readonly/Secret.lean')
    assert.equal(roMapped?.readOnly, true)

    // 3. Lexical .sbx symlink pointing outside .sbx still requires a running sandbox, and an
    // unmounted remote workspace blocks registration without falling back to a local host twin.
    const realOutside = path.join(tmp, 'outside-target')
    const sbxLinkParent = path.join(tmp, '.sbx')
    const sbxSymlink = path.join(sbxLinkParent, 'linked')
    await fs.mkdir(realOutside, { recursive: true })
    await fs.mkdir(sbxLinkParent, { recursive: true })
    await fs.symlink(realOutside, sbxSymlink)
    const twinText = 'def sharedTwin := 42\n'
    await fs.writeFile(path.join(realOutside, 'Main.lean'), twinText)
    const localHostDir = path.join(tmp, 'local-twin')
    await fs.mkdir(localHostDir, { recursive: true })
    await fs.writeFile(path.join(localHostDir, 'Main.lean'), twinText)

    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            { id: 'ws-sbx-link', kind: 'folder', name: 'link', path: sbxSymlink, branch: null, hostId: 'local' },
            { id: 'ws-remote-missing', kind: 'folder', name: 'remote', path: path.join(tmp, 'not-on-host'), branch: null, hostId: 'ssh:box' },
            { id: 'ws-local', kind: 'folder', name: 'local', path: localHostDir, branch: null, hostId: 'local' }
          ],
          truncated: false
        },
        'workspace.readContext': { workspaceId: 'ws-remote-missing', branch: null, displayName: 'remote', terminals: [] }
      }
    })
    let identity!: FileIdentity
    const noneResolver = new SandboxResolver({ execSbx: async () => ({ stdout: '[]' }) })
    const worker = await mountWorker({
      default(orca) { identity = new FileIdentity(orca, noneResolver) }
    }, { host })
    try {
      assert.equal(await identity.checkWorkspaceSandboxBlocked('ws-sbx-link'), 'Sandbox not running for this workspace')
      assert.equal(await identity.checkWorkspaceSandboxBlocked('ws-remote-missing'), 'Sandbox not running for this workspace')
      // Must NOT fall through to local-twin even though twinText is byte-identical in ws-local.
      const regRemote = await identity.register('p1', { text: twinText, version: 1, workspaceId: 'ws-remote-missing' })
      assert.equal(regRemote.status, 'unresolved')
      assert.equal(regRemote.identity, null)
      const regLink = await identity.register('p2', { text: twinText, version: 1, workspaceId: 'ws-sbx-link' })
      assert.equal(regLink.status, 'unresolved')
      assert.equal(regLink.identity, null)
    } finally {
      await worker.deactivate()
    }

    // 4. An already-mounted running sandbox editor with an unsaved/missing buffer must NOT fall
    // back to a byte-identical local host twin via Pass 2.
    const liveSbxHost = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            { id: 'ws-sbx-live', kind: 'folder', name: 'sbx-b', path: sharedDir, branch: null, hostId: 'runtime:sbx-b' },
            { id: 'ws-local', kind: 'folder', name: 'local', path: localHostDir, branch: null, hostId: 'local' }
          ],
          truncated: false
        },
        'workspace.readContext': { workspaceId: 'ws-sbx-live', branch: null, displayName: 'sbx-b', terminals: [] }
      }
    })
    let liveIdentity!: FileIdentity
    const liveWorker = await mountWorker({
      default(orca) { liveIdentity = new FileIdentity(orca, resolver) }
    }, { host: liveSbxHost })
    try {
      const regLiveSbx = await liveIdentity.register('p3', { text: twinText, version: 1, workspaceId: 'ws-sbx-live' })
      assert.equal(regLiveSbx.status, 'unresolved')
      assert.equal(regLiveSbx.identity, null)
    } finally {
      await liveWorker.deactivate()
    }
  })
})

test('paired sandbox review regressions: sync context, stopped choices, nested mounts, picker limit, package twins, and dedup saves', async () => {
  await withTempDir(async (tmp) => {
    // 1. Nested mounts: :ro mount shadows a worktree, and :rw mount at the same container path
    // overrides the shadowed worktree without duplicating synthetic IDs.
    const trees = path.join(tmp, '.sbx/worktrees')
    const shadowedRo = path.join(trees, 'repo/ro-wt')
    const shadowedRw = path.join(trees, 'repo/rw-wt')
    const overrideRw = path.join(tmp, 'override-wt')
    const roHost = path.join(tmp, 'ro-host')
    for (const dir of [shadowedRo, shadowedRw, overrideRw, roHost]) {
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, '.git'), '')
    }
    const { resolver: nestedResolver } = fakeSbx([{
      name: 'nest',
      status: 'running',
      mounts: [
        `${trees}:/trees`,
        `${roHost}:/trees/repo/ro-wt:ro`,
        `${overrideRw}:/trees/repo/rw-wt`
      ]
    }])
    const discovered = await nestedResolver.discoverWorkspaces(true)
    assert.deepEqual(discovered.map((w) => [w.id, w.root]), [['sbx:nest:/trees/repo/rw-wt', overrideRw]])

    // 2. Local workspaces with >200 files must not hide sandbox results in the manual picker,
    // and paired syncReplaced checks fresh context, explicit sandbox IDs, package twins, and stopped sandboxes.
    const local = path.join(tmp, 'local')
    const repo = path.join(tmp, '.sbx/repo')
    const pkgTwin = path.join(repo, '.lake/packages/dep/Twin.lean')
    await fs.mkdir(local, { recursive: true })
    await fs.mkdir(path.dirname(pkgTwin), { recursive: true })
    for (let i = 0; i < 205; i++) {
      await fs.writeFile(path.join(local, `Many${String(i).padStart(3, '0')}.lean`), `def m${i} := ${i}\n`)
    }
    const twin = 'def specDef := 1\n'
    const pkgDup = 'def sameAsPackage := 7\n'
    await fs.writeFile(path.join(local, 'SpecDefs.lean'), twin)
    await fs.writeFile(path.join(repo, 'SpecDefs.lean'), twin)
    await fs.writeFile(path.join(repo, 'Twin.lean'), pkgDup)
    await fs.writeFile(pkgTwin, pkgDup)

    let running = true
    const dynamicResolver = new SandboxResolver({
      execSbx: async () => ({
        stdout: JSON.stringify([{ name: 'kv', status: running ? 'running' : 'stopped', mounts: [`${repo}:/repo`] }])
      })
    })
    const host = workspaceHost(local, 'local', '')
    host.respond('workspace.readContext', { workspaceId: 'ws', branch: 'main', displayName: 'local', terminals: [] })
    let identity!: FileIdentity
    const worker = await mountWorker({ default(orca) { identity = new FileIdentity(orca, dynamicResolver) } }, { host })
    try {
      // Picker lists running sandbox files before the 205 local files.
      const listed = await identity.listFiles(undefined, '')
      assert.ok(listed.some((f) => f.workspaceId === 'sbx:kv:/repo' && f.relativePath === 'SpecDefs.lean'))

      // Bind panel locally first, then replace with an explicit sandbox workspaceId even while local disk matches.
      await identity.bindManually('p-explicit', { workspaceId: 'ws', relativePath: 'SpecDefs.lean', text: twin, version: 1 })
      const explicitSync = await identity.syncReplaced('p-explicit', {
        text: twin, version: 2, workspaceId: 'sbx:kv:/repo'
      })
      assert.equal(explicitSync.action, 'rebound')
      assert.equal(explicitSync.identity?.workspaceId, 'sbx:kv:/repo')

      // Bind another panel locally, then switch host context to paired tab (readContext === null):
      // syncReplaced must read fresh context and rebind to the running sandbox instead of keeping local.
      await identity.bindManually('p-paired', { workspaceId: 'ws', relativePath: 'SpecDefs.lean', text: twin, version: 1 })
      host.respond('workspace.readContext', null)
      const pairedSync = await identity.syncReplaced('p-paired', { text: twin, version: 2 })
      assert.equal(pairedSync.action, 'rebound')
      assert.equal(pairedSync.identity?.workspaceId, 'sbx:kv:/repo')

      // Paired replacement must scan .lake/packages before accepting an exact project match.
      const pkgCollision = await identity.syncReplaced('p-pkg', { text: pkgDup, version: 1 })
      assert.equal(pkgCollision.action, 'unresolved')
      assert.equal(pkgCollision.status, 'ambiguous')
      assert.deepEqual(
        pkgCollision.candidates.map((f) => f.relativePath).sort(),
        ['.lake/packages/dep/Twin.lean', 'Twin.lean']
      )

      // A sandbox-bound panel must stay scoped to that sandbox when syncReplaced omits workspaceId
      // even if workspace.readContext reports a stale local workspace containing identical bytes.
      await identity.bindManually('p-stale-local', { workspaceId: 'sbx:kv:/repo', relativePath: 'SpecDefs.lean', text: twin, version: 1 })
      host.respond('workspace.readContext', { workspaceId: 'ws', branch: 'main', displayName: 'Local', terminals: [] })
      const staleLocalRunning = await identity.syncReplaced('p-stale-local', { text: twin, version: 2 })
      assert.equal(staleLocalRunning.action, 'kept')
      assert.equal(staleLocalRunning.identity?.workspaceId, 'sbx:kv:/repo')
      running = false
      dynamicResolver.invalidateCache()
      const staleLocalStopped = await identity.syncReplaced('p-stale-local', { text: twin, version: 3 })
      assert.equal(staleLocalStopped.action, 'unresolved')
      assert.equal(staleLocalStopped.identity, null)
      const staleLocalStoppedSecond = await identity.syncReplaced('p-stale-local', { text: twin, version: 4 })
      assert.equal(staleLocalStoppedSecond.action, 'unresolved')
      assert.equal(staleLocalStoppedSecond.identity, null)
      running = true
      dynamicResolver.invalidateCache()
      const staleLocalResumed = await identity.syncReplaced('p-stale-local', { text: twin, version: 5 })
      assert.equal(staleLocalResumed.action, 'rebound')
      assert.equal(staleLocalResumed.identity?.workspaceId, 'sbx:kv:/repo')
      host.respond('workspace.readContext', null)

      // Persist a manual sandbox choice, then stop the sandbox:
      // same-source sync MUST NOT keep the stopped sandbox, and reopen/sync MUST NOT fall back to local twin.
      await identity.bindManually('p-stop', { workspaceId: 'sbx:kv:/repo', relativePath: 'SpecDefs.lean', text: twin, version: 1 })
      running = false
      dynamicResolver.invalidateCache()
      const stoppedSameSource = await identity.syncReplaced('p-stop', { text: twin, version: 2 })
      assert.equal(stoppedSameSource.action, 'unresolved')
      assert.equal(stoppedSameSource.identity, null)
      const stoppedReopen = await identity.register('p-reopen-stopped', { text: twin, version: 1 })
      assert.equal(stoppedReopen.status, 'unresolved')
      assert.equal(stoppedReopen.identity, null)
      const stoppedSync = await identity.syncReplaced('p-sync-stopped', { text: twin, version: 1 })
      assert.equal(stoppedSync.action, 'unresolved')
      assert.equal(stoppedSync.identity, null)
    } finally {
      await worker.deactivate()
    }

    // 3. Save promotion accepts a synthetic panel workspaceId after deduplication selects the real workspace ID.
    running = true
    dynamicResolver.invalidateCache()
    const dedupHost = workspaceHost(repo, 'runtime:kv', '')
    let dedupIdentity!: FileIdentity
    const dedupWorker = await mountWorker({ default(orca) { dedupIdentity = new FileIdentity(orca, dynamicResolver) } }, { host: dedupHost })
    try {
      const firstSave = '-- brand new deduplicated sandbox file\n'
      await dedupIdentity.register('p-save-synth', { workspaceId: 'sbx:kv:/repo', text: firstSave, version: 1 })
      let promotedId: string | undefined
      await dedupIdentity.observeSave({ workspaceId: 'sbx:kv:/repo', path: 'BrandNew.lean', text: firstSave }, (id) => {
        promotedId = id.workspaceId
      })
      assert.equal(promotedId, 'ws')
      assert.equal(dedupIdentity.panels.get('p-save-synth')?.identity?.workspaceId, 'ws')

      const secondSave = '-- second deduplicated sandbox file\n'
      await dedupIdentity.register('p-save-real', { workspaceId: 'sbx:kv:/repo', text: secondSave, version: 1 })
      let promotedRealId: string | undefined
      await dedupIdentity.observeSave({ workspaceId: 'ws', path: 'SecondNew.lean', text: secondSave }, (id) => {
        promotedRealId = id.workspaceId
      })
      assert.equal(promotedRealId, 'ws')
      assert.equal(dedupIdentity.panels.get('p-save-real')?.identity?.workspaceId, 'ws')
    } finally {
      await dedupWorker.deactivate()
    }
  })
})

test('auto-binds sandbox files when readContext reports an unrelated local workspace and retries transient sbx ls errors', async () => {
  await withTempDir(async tmp => {
    const local = path.join(tmp, 'local')
    const repo = path.join(tmp, '.sbx/repo')
    const localText = 'def localOnly := 1\n'
    const sbxText = 'def sandboxOnly := 2\n'
    await fs.mkdir(local, { recursive: true })
    await fs.mkdir(repo, { recursive: true })
    await fs.writeFile(path.join(local, 'Local.lean'), localText)
    await fs.writeFile(path.join(repo, 'Sandbox.lean'), sbxText)

    let attempts = 0
    const resolver = new SandboxResolver({
      execSbx: async (args) => {
        if (args.join(' ') === 'ls --json') {
          attempts++
          if (attempts === 1) throw new Error('transient timeout')
          return { stdout: JSON.stringify([{ name: 'kv', status: 'running', mounts: [`${repo}:/repo`] }]) }
        }
        throw new Error(`unexpected sbx: ${args.join(' ')}`)
      }
    })
    const host = workspaceHost(local, 'local', '')
    host.respond('workspace.readContext', { workspaceId: 'ws', branch: 'main', displayName: 'ws', terminals: [] })
    let identity!: FileIdentity
    const worker = await mountWorker({ default(orca) { identity = new FileIdentity(orca, resolver) } }, { host })
    try {
      // Local file matches in local workspace without invoking sbx at all.
      const localReg = await identity.register('p-local', { text: localText, version: 1 })
      assert.equal(localReg.identity?.workspaceId, 'ws')
      assert.equal(attempts, 0)

      // First sandbox attempt hits transient sbx ls error (not cached); retry immediately succeeds.
      const failedReg = await identity.register('p-sbx-1', { text: sbxText, version: 1 })
      assert.equal(failedReg.identity, null)
      assert.equal(attempts, 1)

      const autoReg = await identity.register('p-sbx-2', { text: sbxText, version: 1 })
      assert.equal(autoReg.status, 'resolved')
      assert.equal(autoReg.identity?.workspaceId, 'sbx:kv:/repo')
      assert.equal(autoReg.identity?.relativePath, 'Sandbox.lean')
      assert.equal(attempts, 2)

      // syncReplaced also auto-binds sandbox files when readContext still points to a local workspace.
      const autoSync = await identity.syncReplaced('p-sbx-3', { text: sbxText, version: 1 })
      assert.equal(autoSync.action, 'rebound')
      assert.equal(autoSync.identity?.workspaceId, 'sbx:kv:/repo')

      // Exact sandbox match beats a stale local fuzzy-header copy even when readContext points to a local workspace.
      const staleLocalCopy = 'def advanceBootLevel := 1\n'
      const freshSbxCopy = 'def advanceBootLevel := 1 + 2 + 3\n'
      await fs.writeFile(path.join(local, 'Advance.lean'), staleLocalCopy)
      await fs.writeFile(path.join(repo, 'Advance.lean'), freshSbxCopy)
      const exactSbx = await identity.register('p-sbx-exact', { text: freshSbxCopy, version: 1 })
      assert.equal(exactSbx.status, 'resolved')
      assert.equal(exactSbx.identity?.workspaceId, 'sbx:kv:/repo')
      assert.equal(exactSbx.identity?.resolutionTier, 'content-hash')

      // Edited local file without an exact sandbox match still keeps its local fuzzy-header binding.
      const editedLocal = 'def localOnly := 1 + 99\n'
      const fuzzyLocal = await identity.register('p-local-fuzzy', { text: editedLocal, version: 1 })
      assert.equal(fuzzyLocal.status, 'resolved')
      assert.equal(fuzzyLocal.identity?.workspaceId, 'ws')
      assert.equal(fuzzyLocal.identity?.resolutionTier, 'fuzzy-header')

      // Unlisted paired workspace ID from readContext (omitted from workspace.list) prefers running sandboxes over local twins
      // and never falls back to a local checkout when a container-only file is absent from mounted sandbox roots.
      const sharedTwin = 'def sharedAcrossLocalAndSbx := 7\n'
      const containerOnlyEdited = 'def localOnly := 1 + 12345\n'
      await fs.writeFile(path.join(local, 'Shared.lean'), sharedTwin)
      await fs.writeFile(path.join(repo, 'Shared.lean'), sharedTwin)
      host.respond('workspace.readContext', { workspaceId: 'paired-unlisted-id', branch: 'main', displayName: 'Demo-sandbox', terminals: [] })
      const pairedReg = await identity.register('p-paired-unlisted', { text: sharedTwin, version: 1 })
      assert.equal(pairedReg.status, 'resolved')
      assert.equal(pairedReg.identity?.workspaceId, 'sbx:kv:/repo')
      const pairedSync = await identity.syncReplaced('p-paired-unlisted-2', { text: sharedTwin, version: 1 })
      assert.equal(pairedSync.action, 'rebound')
      assert.equal(pairedSync.identity?.workspaceId, 'sbx:kv:/repo')
      const containerOnlyReg = await identity.register('p-container-only', { text: containerOnlyEdited, version: 1 })
      assert.equal(containerOnlyReg.identity, null)
      const localExactInPaired = await identity.register('p-local-in-paired', { text: localText, version: 1 })
      assert.equal(localExactInPaired.identity, null)
      // When readContext is null, local fallback still requires exact content match (never fuzzy-header).
      host.respond('workspace.readContext', null)
      const nullFuzzyLocal = await identity.register('p-null-fuzzy-local', { text: containerOnlyEdited, version: 1 })
      assert.equal(nullFuzzyLocal.identity, null)
    } finally {
      await worker.deactivate()
    }

    // Confirmed paired tab (unlisted readContext ID) must stay unbound when sandbox discovery is empty.
    const emptyResolver = new SandboxResolver({ execSbx: async () => ({ stdout: '[]' }) })
    host.respond('workspace.readContext', { workspaceId: 'paired-unlisted-empty', branch: 'main', displayName: 'Demo-empty', terminals: [] })
    let emptyIdentity!: FileIdentity
    const emptyWorker = await mountWorker({ default(orca) { emptyIdentity = new FileIdentity(orca, emptyResolver) } }, { host })
    try {
      const regEmpty = await emptyIdentity.register('p-empty-1', { text: localText, version: 1 })
      assert.equal(regEmpty.identity, null)
      const syncEmpty = await emptyIdentity.syncReplaced('p-empty-2', { text: localText, version: 1 })
      assert.equal(syncEmpty.identity, null)
      assert.equal(syncEmpty.action, 'unresolved')
    } finally {
      await emptyWorker.deactivate()
    }
  })
})
