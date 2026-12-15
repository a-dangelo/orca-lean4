import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { beamToolEnv, leanToolEnv } from './env'
import { buildSbxExecArgs, hostPathToContainerPath, requiresSandbox, SandboxResolver } from './sandbox'
import type { LeanBeamAction, LeanBeamProbeResult, LeanDiagnostic, LeanSandboxInfo, LspRange } from './protocol'

interface BeamExecOptions {
  stdin?: string
  timeoutMs?: number
  cwd?: string
}

interface BeamHypothesis {
  names?: string[]
  type?: string
  value?: string
}

interface BeamGoal {
  goal_prefix?: string
  hyps?: (BeamHypothesis | string)[]
  target?: string
}

interface BeamMessage {
  message?: string
  text?: string
  severity?: number | string
  range?: LspRange
  source?: string
  code?: string | number
}

type BeamMessages = (BeamMessage | string)[]

interface BeamSyncResult {
  version?: number
  diagnostics?: BeamMessages | { counts: Record<string, number> }
  readiness?: {
    save_ready?: boolean
    blocking_diagnostics?: BeamMessages
    blocking_messages?: BeamMessages
  }
}

interface BeamResult extends BeamSyncResult {
  state?: string
  session_dir?: string
  goals?: BeamGoal[]
  contents?: { value?: string } | string
  success?: boolean
  messages?: BeamMessages
  proof_state?: { goals?: BeamGoal[] }
}

interface BeamError {
  message?: string
  code?: string | number
  data?: BeamSyncResult & {
    reason?: string
    accepted_version?: number
    sync?: BeamSyncResult
  }
}

export type BeamReply = { ok: true; result: BeamResult } | { ok: false; error: BeamError }

export interface BeamTransport {
  isAvailable(): boolean
  startServe(rootDir: string, sessionRoot: string): Promise<number | void>
  exec(rootDir: string, sessionRoot: string, args: string[], options?: BeamExecOptions): Promise<BeamReply>
  stop(rootDir: string, sessionRoot: string): Promise<void>
}

const sandboxNotRunning = 'Sandbox not running for this workspace'
const sandboxBeamUnavailable = 'lean-beam is unavailable in sandbox'
const beamSessionScript = 'export BEAM_SESSION_ROOT="$1"; shift; mkdir -p -- "$BEAM_SESSION_ROOT" && exec "$@"'
const commandTimeoutMs = 30_000
const detached = process.platform !== 'win32'

function beamEnvironment(sessionRoot: string): NodeJS.ProcessEnv {
  return { ...beamToolEnv(), BEAM_SESSION_ROOT: sessionRoot }
}

function parseReply(stdout: string): BeamReply {
  const reply = JSON.parse(stdout) as BeamReply
  if (reply?.ok === true && reply.result && typeof reply.result === 'object') return reply
  if (reply?.ok === false && reply.error && typeof reply.error === 'object') return reply
  throw new Error('Invalid lean-beam response')
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function signalPid(pid: number, signal: NodeJS.Signals | 0): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  let alive = false
  if (detached) {
    try {
      process.kill(-pid, signal)
      alive = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') alive = true
      else if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  try {
    process.kill(pid, signal)
    alive = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') alive = true
    else if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
  return alive
}

function signalOwner(owner: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (!owner.pid) return false
  if (!detached && (owner.exitCode !== null || owner.signalCode !== null)) return false
  return signalPid(owner.pid, signal)
}

function readDaemonPids(sessionDir?: string): number[] {
  if (!sessionDir) return []
  try {
    const raw = readFileSync(path.join(sessionDir, 'beam-daemon.json'), 'utf8')
    const data = JSON.parse(raw) as { pid?: unknown; ownerPid?: unknown }
    const pids: number[] = []
    if (typeof data.pid === 'number' && Number.isSafeInteger(data.pid) && data.pid > 0) pids.push(data.pid)
    if (typeof data.ownerPid === 'number' && Number.isSafeInteger(data.ownerPid) && data.ownerPid > 0) pids.push(data.ownerPid)
    return [...new Set(pids)]
  } catch {
    return []
  }
}

async function waitForProcesses(owner: ChildProcess | undefined, extraPids: readonly number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const ownerAlive = owner ? signalOwner(owner, 0) : false
    const extraAlive = extraPids.some((pid) => signalPid(pid, 0))
    if (!ownerAlive && !extraAlive) return true
    if (Date.now() >= deadline) return false
    await delay(25)
  }
}

interface TrackedOwner {
  owner: ChildProcess
  sessionDir?: string
  daemonPids: number[]
}

export class CliBeamTransport implements BeamTransport {
  private readonly owners = new Map<string, TrackedOwner>()

  private readonly sandbox?: { name: string; resolver: SandboxResolver }

  constructor(sandbox?: { name: string; resolver: SandboxResolver }) {
    this.sandbox = sandbox
  }

  private async command(root: string, sessionRoot: string, args: string[], cwd?: string) {
    const beamArgs = ['--root', root, ...args]
    if (!this.sandbox) {
      const canonical = existsSync(root) ? realpathSync(root) : path.resolve(root)
      if (requiresSandbox(null, root) || requiresSandbox(null, canonical)) throw new Error(sandboxNotRunning)
      return { program: 'lean-beam', args: beamArgs, cwd: cwd ?? root, env: beamEnvironment(sessionRoot) }
    }
    const { name, resolver } = this.sandbox
    const sbxArgs = buildSbxExecArgs(name, root, 'sh', ['-c', beamSessionScript, '--', sessionRoot, 'lean-beam', ...beamArgs])
    if (!await resolver.isSandboxRunning(name, true)) throw new Error(sandboxNotRunning)
    return { program: 'sbx', args: sbxArgs, cwd: os.tmpdir(), env: leanToolEnv() }
  }

  getRecordedPids(sessionRoot: string): number[] {
    const tracked = this.owners.get(sessionRoot)
    if (!tracked) return []
    const refreshed = readDaemonPids(tracked.sessionDir)
    for (const pid of refreshed) {
      if (!tracked.daemonPids.includes(pid)) tracked.daemonPids.push(pid)
    }
    const all = [...tracked.daemonPids]
    if (tracked.owner.pid && !all.includes(tracked.owner.pid)) all.push(tracked.owner.pid)
    return all
  }

  isAvailable(): boolean {
    const names = detached ? ['lean-beam'] : ['lean-beam.exe']
    return (beamToolEnv().PATH ?? '').split(path.delimiter).some((directory) =>
      names.some((name) => {
        const executable = path.join(directory, name)
        try {
          if (!statSync(executable).isFile()) return false
          accessSync(executable, constants.X_OK)
          return true
        } catch {
          return false
        }
      })
    )
  }

  async startServe(rootDir: string, sessionRoot: string): Promise<number> {
    const command = await this.command(rootDir, sessionRoot, ['serve'])
    const owner = spawn(command.program, command.args, {
      cwd: command.cwd,
      env: command.env,
      detached,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const tracked: TrackedOwner = { owner, daemonPids: [] }
    this.owners.set(sessionRoot, tracked)
    owner.stderr.setEncoding('utf8')
    let stderr = ''
    owner.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096) })

    await new Promise<void>((resolve, reject) => {
      const lines = createInterface({ input: owner.stdout })
      const timer = setTimeout(() => finish(new Error('Timed out waiting for lean-beam serve')), commandTimeoutMs)
      const exited = () => finish(new Error(stderr.trim() || 'lean-beam serve exited before becoming ready'))
      function finish(error?: Error) {
        clearTimeout(timer)
        owner.off('exit', exited)
        lines.close()
        owner.stdout.resume()
        if (error) reject(error)
        else resolve()
      }

      owner.once('error', finish)
      owner.once('exit', exited)
      lines.once('line', (line) => {
        try {
          const reply = parseReply(line)
          if (!reply.ok) throw new Error(reply.error.message || 'lean-beam serve failed')
          if (reply.result.state !== 'running') throw new Error('lean-beam serve did not start')
          // Container PIDs and session paths have no authority in the host namespace.
          if (!this.sandbox && typeof reply.result.session_dir === 'string' && reply.result.session_dir) {
            tracked.sessionDir = reply.result.session_dir
            tracked.daemonPids = readDaemonPids(tracked.sessionDir)
          }
          finish()
        } catch (error) {
          finish(new Error(errorText(error)))
        }
      })
    })
    if (owner.pid === undefined) throw new Error('lean-beam serve did not report a PID')
    return owner.pid
  }

  async exec(rootDir: string, sessionRoot: string, args: string[], options?: BeamExecOptions): Promise<BeamReply> {
    const cwd = options?.cwd ?? (this.sandbox || existsSync(rootDir) ? rootDir : os.tmpdir())
    const command = await this.command(rootDir, sessionRoot, args, cwd)
    return new Promise((resolve, reject) => {
      const child = execFile(command.program, command.args, {
        cwd: command.cwd,
        env: command.env,
        timeout: options?.timeoutMs ?? commandTimeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true
      }, (error, stdout, stderr) => {
        try {
          const reply = parseReply(stdout)
          if (error && reply.ok) throw error
          resolve(reply)
        } catch (parseError) {
          reject(new Error(stderr.trim() || error?.message || errorText(parseError)))
        }
      })
      // If the wrapper exits before reading, its response/exit status gives the useful error.
      child.stdin?.on('error', () => {})
      child.stdin?.end(options?.stdin)
    })
  }

  async stop(rootDir: string, sessionRoot: string): Promise<void> {
    const tracked = this.owners.get(sessionRoot)
    if (this.sandbox && !tracked) return
    const owner = tracked?.owner
    const extraPids = tracked ? this.getRecordedPids(sessionRoot).filter((pid) => pid !== owner?.pid) : []
    try {
      try {
        await this.exec(rootDir, sessionRoot, ['stop'], { timeoutMs: 5_000, cwd: os.tmpdir() })
      } catch {
        // The owner can be unavailable or only partly started. Reap recorded PIDs below.
      }
      if (!await waitForProcesses(owner, extraPids, 600)) {
        if (owner) signalOwner(owner, 'SIGTERM')
        for (const pid of extraPids) signalPid(pid, 'SIGTERM')
        if (!await waitForProcesses(owner, extraPids, 1_200)) {
          if (owner) signalOwner(owner, 'SIGKILL')
          for (const pid of extraPids) signalPid(pid, 'SIGKILL')
          if (!await waitForProcesses(owner, extraPids, 1_200)) {
            throw new Error('lean-beam process tree or daemon did not exit')
          }
        }
      }
      if (this.sandbox && await this.sandbox.resolver.isSandboxRunning(this.sandbox.name, true)) {
        try {
          const args = buildSbxExecArgs(this.sandbox.name, '/', 'rm', ['-rf', '--', sessionRoot])
          const cleanup = promisify(execFile)('sbx', args, { cwd: os.tmpdir(), env: leanToolEnv(), timeout: 5_000 })
          cleanup.child.stdin?.end()
          await cleanup
        } catch {
          // Best-effort container temp dir cleanup; never leak session tracking if sandbox stops mid-cleanup.
        }
      }
    } finally {
      this.owners.delete(sessionRoot)
    }
  }
}

export interface BeamProbeInput {
  action: LeanBeamAction
  line?: number
  character?: number
  tactic?: string
  position?: 'before' | 'after'
}

interface WorkspaceSession {
  hostRoot: string
  commandRoot: string
  transport: BeamTransport
  sandbox?: LeanSandboxInfo
  sessionRoot: Promise<string>
  ready: Promise<void | number>
  active: Set<Promise<LeanBeamProbeResult>>
  disposal?: Promise<void>
}

function messageText(message: BeamMessage | string): string | undefined {
  return typeof message === 'string' ? message : message.message ?? message.text
}

function formatGoals(goals: BeamGoal[] = []): string[] {
  return goals.map((goal) => {
    const hypotheses = (goal.hyps ?? []).map((hyp) => {
      if (typeof hyp === 'string') return hyp
      const binding = `${hyp.names?.join(' ') ?? ''} : ${hyp.type ?? ''}`
      return hyp.value === undefined ? binding : `${binding} := ${hyp.value}`
    })
    const prefix = (goal.goal_prefix ?? '⊢').trimEnd()
    return [...hypotheses, `${prefix} ${goal.target ?? ''}`.trim()].join('\n')
  })
}

function severityOf(severity: BeamMessage['severity']): LeanDiagnostic['severity'] {
  switch (severity) {
    case 2: case 'warning': return 'warning'
    case 3: case 'info': case 'information': return 'info'
    case 4: case 'hint': return 'hint'
    default: return 'error'
  }
}

function diagnosticsOf(result: BeamSyncResult): LeanDiagnostic[] {
  const diagnostics = new Map<string, LeanDiagnostic>()
  const origin = { line: 0, character: 0 }
  const add = (entry: BeamMessage | string) => {
    const message = messageText(entry)
    if (!message) return
    const details = typeof entry === 'string' ? {} : entry
    const range = details.range ?? { start: origin, end: origin }
    const severity = severityOf(details.severity)
    diagnostics.set(JSON.stringify([range, severity, message]), {
      range, severity, message, source: details.source ?? 'lean-beam', code: details.code
    })
  }
  const reported = Array.isArray(result.diagnostics) ? result.diagnostics : []
  for (const entry of [...reported, ...(result.readiness?.blocking_diagnostics ?? [])]) add(entry)
  const messages = new Set([...diagnostics.values()].map(({ message }) => message))
  for (const entry of result.readiness?.blocking_messages ?? []) {
    const message = messageText(entry)
    if (message && !messages.has(message)) add(entry)
  }
  return [...diagnostics.values()]
}

function failed(action: LeanBeamAction, summary: string, available = true): LeanBeamProbeResult {
  return { ok: false, available, action, summary, error: summary }
}

function errorSummary(error: BeamError): string {
  const reason = error.data?.reason ?? error.code
  switch (reason) {
    case 'saveUnsupportedSetup': return 'Beam cannot checkpoint this workspace setup. Use lake build to validate the module.'
    case 'workerCrashed': case 'workerExited': return 'The Beam file worker exited. Sync the file to reopen it.'
    case 'documentClosing': return 'Beam is closing this document. Try again after it closes.'
    default: return error.message || (reason ? `Beam request failed (${reason})` : 'Beam request failed')
  }
}

function versionOf(result: BeamResult): number {
  const { version } = result
  if (version === undefined || !Number.isSafeInteger(version)) {
    throw new Error('lean-beam update did not return a document version')
  }
  return version
}

export class BeamManager {
  private readonly workspaces = new Map<string, WorkspaceSession>()
  private readonly sandboxChecks = new Set<Promise<string | null>>()
  private disposal?: Promise<void>
  private disposed = false

  private readonly transport: BeamTransport
  private readonly sandboxResolver: SandboxResolver

  constructor(transport: BeamTransport = new CliBeamTransport(), sandboxResolver: SandboxResolver = new SandboxResolver()) {
    this.transport = transport
    this.sandboxResolver = sandboxResolver
  }

  isAvailable(): boolean {
    return this.transport.isAvailable()
  }

  async isAvailableFor(sandbox?: LeanSandboxInfo): Promise<boolean> {
    return sandbox ? this.sandboxResolver.isCommandAvailable(sandbox.name, 'lean-beam') : this.transport.isAvailable()
  }

  private async sandboxError(sandbox: LeanSandboxInfo): Promise<string | null> {
    if (!await this.sandboxResolver.isSandboxRunning(sandbox.name, true)) return sandboxNotRunning
    return await this.isAvailableFor(sandbox) ? null : sandboxBeamUnavailable
  }

  async probe(
    rootDir: string,
    relativePath: string,
    input: BeamProbeInput,
    expectedCanonicalFile?: string,
    sandbox?: LeanSandboxInfo,
    hostId?: string | null
  ): Promise<LeanBeamProbeResult> {
    const { action } = input
    try {
      if (this.disposed || this.disposal) return failed(action, 'Beam workspaces are shutting down')
      if (!sandbox && requiresSandbox(hostId, rootDir)) return failed(action, sandboxNotRunning, false)
      if (sandbox) {
        const check = this.sandboxError(sandbox)
        this.sandboxChecks.add(check)
        try {
          const message = await check
          if (message) return failed(action, message, false)
        } finally {
          this.sandboxChecks.delete(check)
        }
      } else if (!this.isAvailable()) {
        return failed(action, 'lean-beam is unavailable on PATH', false)
      }
      if (action === 'run-at' && !input.tactic?.trim()) return failed(action, 'Enter a tactic to run with Beam')
      // Resolve canonical workspace root and canonical file path (defending against symlink retargeting).
      const root = realpathSync(rootDir)
      if (path.isAbsolute(relativePath)) {
        return failed(action, 'Beam requires a file path relative to the workspace root')
      }
      const lexicalTarget = path.resolve(root, relativePath)
      let canonicalTarget: string
      if (existsSync(lexicalTarget)) {
        canonicalTarget = realpathSync(lexicalTarget)
      } else {
        if (expectedCanonicalFile) {
          return failed(action, 'Bound Lean file does not exist on disk')
        }
        // Even for an unsaved/virtual leaf, resolve the deepest existing ancestor so symlinks cannot escape root.
        let ancestor = path.dirname(lexicalTarget)
        const tail: string[] = [path.basename(lexicalTarget)]
        while (!existsSync(ancestor)) {
          const parent = path.dirname(ancestor)
          if (parent === ancestor) break
          tail.unshift(path.basename(ancestor))
          ancestor = parent
        }
        canonicalTarget = path.join(realpathSync(ancestor), ...tail)
      }
      if (expectedCanonicalFile && canonicalTarget !== path.resolve(expectedCanonicalFile)) {
        return failed(action, 'Bound Lean file target changed on disk; rebind before probing with Beam')
      }
      const file = path.relative(root, canonicalTarget)
      if (!file || path.isAbsolute(file) || file === '..' || file.startsWith(`..${path.sep}`)) {
        return failed(action, 'Beam requires a file path inside the canonical workspace root')
      }
      if (this.disposed || this.disposal) return failed(action, 'Beam workspaces are shutting down')
      if (!sandbox && (requiresSandbox(hostId, relativePath) || requiresSandbox(hostId, file))) {
        return failed(action, sandboxNotRunning, false)
      }
      const key = sandbox ? JSON.stringify([sandbox.name, root]) : root
      let session = this.workspaces.get(key)
      if (session?.disposal) return failed(action, 'This Beam workspace is shutting down')
      if (!session) {
        const commandRoot = sandbox ? hostPathToContainerPath(root, sandbox.hostMount, sandbox.containerMount) : root
        if (!commandRoot) return failed(action, 'Lean project root is outside the sandbox mount', false)
        const transport = sandbox ? new CliBeamTransport({ name: sandbox.name, resolver: this.sandboxResolver }) : this.transport
        const sessionRoot = sandbox ? Promise.resolve(`/tmp/orca-lean4-beam-${process.pid}-${randomUUID()}`) :
          mkdtemp(path.join(os.tmpdir(), `orca-lean4-beam-${process.pid}-`))
        const ready = sessionRoot.then(directory => {
          if (this.disposed) throw new Error('Beam workspaces are shutting down')
          return transport.startServe(commandRoot, directory)
        })
        session = { hostRoot: root, commandRoot, sandbox, transport, sessionRoot, ready, active: new Set() }
        this.workspaces.set(key, session)
      }
      const call = session.ready.then(async () => {
        if (this.disposed) return failed(action, 'Beam workspaces are shutting down')
        return this.runProbe(session, await session.sessionRoot, file, input)
      })
      session.active.add(call)
      try {
        return await call
      } finally {
        session.active.delete(call)
        if (await session.ready.then(() => false, () => true)) {
          await this.disposeSession(key, session)
        }
      }
    } catch (error) {
      const message = errorText(error)
      return failed(action, message, message !== sandboxNotRunning)
    }
  }

  async disposeWorkspace(rootDir: string, sandboxName?: string): Promise<void> {
    // A probe that was checking sandbox state can now have registered its session.
    await Promise.allSettled(this.sandboxChecks)
    let root = path.resolve(rootDir)
    try { root = realpathSync(root) } catch { /* The removed workspace may no longer exist. */ }
    await Promise.all([...this.workspaces].map(([key, session]) => {
      if (sandboxName !== undefined && session.sandbox?.name !== sandboxName) return
      const relative = path.relative(root, session.hostRoot)
      if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
        return this.disposeSession(key, session)
      }
    }))
  }

  disposeAll(): Promise<void> {
    this.disposed = true
    this.disposal ??= (async () => {
      await Promise.allSettled(this.sandboxChecks)
      const results = await Promise.allSettled([...this.workspaces].map(([key, session]) =>
        this.disposeSession(key, session)
      ))
      const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : [])
      if (failures.length > 0) throw new AggregateError(failures, 'Failed to dispose Beam workspaces')
    })().finally(() => { this.disposal = undefined })
    return this.disposal
  }

  private disposeSession(key: string, session: WorkspaceSession): Promise<void> {
    if (this.workspaces.get(key) !== session) return Promise.resolve()
    session.disposal ??= (async () => {
      try {
        await Promise.allSettled(session.active)
        const sessionRoot = await session.sessionRoot.catch(() => undefined)
        if (sessionRoot) {
          await session.transport.stop(session.commandRoot, sessionRoot)
          if (!session.sandbox) await rm(sessionRoot, { recursive: true, force: true })
        }
      } finally {
        this.workspaces.delete(key)
      }
    })().finally(() => { session.disposal = undefined })
    return session.disposal
  }

  private async runProbe(
    session: WorkspaceSession, sessionRoot: string, file: string, input: BeamProbeInput
  ): Promise<LeanBeamProbeResult> {
    const { action } = input
    const exec = (args: string[], options?: BeamExecOptions) => session.transport.exec(session.commandRoot, sessionRoot, args, options)
    const update = () => exec(['update', file])
    const failure = (reply: Extract<BeamReply, { ok: false }>, version?: number): LeanBeamProbeResult => {
      const sync = reply.error.data?.sync ?? reply.error.data
      return {
        ...failed(action, errorSummary(reply.error)), raw: JSON.stringify(reply),
        version: sync?.version ?? version, saveReady: sync?.readiness?.save_ready,
        diagnostics: sync && diagnosticsOf(sync)
      }
    }
    const updated = await update()
    if (!updated.ok) return failure(updated)
    let version = versionOf(updated.result)
    const command = () => {
      const target = [file, String(version), String(input.line ?? 0), String(input.character ?? 0)]
      switch (action) {
        case 'goals': return exec(['goals', input.position ?? 'before', ...target])
        case 'hover': return exec(['hover', ...target])
        case 'run-at': return exec(['run-at', ...target, '--stdin'], { stdin: input.tactic })
        case 'sync': case 'save': return exec([action, file])
      }
    }
    let reply = await command()
    if (!reply.ok && reply.error.data?.reason === 'documentVersionMismatch') {
      const accepted = reply.error.data.accepted_version
      if (accepted !== undefined && Number.isSafeInteger(accepted)) {
        version = accepted
      } else {
        const refreshed = await update()
        if (!refreshed.ok) return failure(refreshed, version)
        version = versionOf(refreshed.result)
      }
      reply = await command()
    }
    if (!reply.ok) return failure(reply, version)
    const result = reply.result
    const base = { ok: true, available: true, action, version: result.version ?? version, raw: JSON.stringify(reply) }
    switch (action) {
      case 'goals': {
        const goals = formatGoals(result.goals)
        return { ...base, goals, summary: goals.join('\n\n') || 'No goals' }
      }
      case 'hover': {
        const content = typeof result.contents === 'string' ? result.contents : result.contents?.value
        return { ...base, summary: content || 'No hover information' }
      }
      case 'run-at': {
        const goals = formatGoals(result.proof_state?.goals)
        const ok = result.success === true
        const messages = (result.messages ?? []).map(messageText).filter(Boolean).join('\n')
        const summary = messages || (ok ? goals.join('\n\n') || 'Tactic succeeded' : 'Tactic failed')
        return { ...base, goals, ok, summary, error: ok ? undefined : summary }
      }
      case 'sync': {
        const saveReady = result.readiness?.save_ready
        return { ...base, saveReady, diagnostics: diagnosticsOf(result),
          summary: saveReady ? 'Beam sync complete. Ready to checkpoint.' : 'Beam sync complete. Checkpoint blocked.' }
      }
      case 'save': return { ...base, summary: 'Beam checkpoint saved' }
    }
  }
}
