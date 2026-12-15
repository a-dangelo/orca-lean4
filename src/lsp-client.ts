import { spawn, type ChildProcess } from 'node:child_process'
import { leanToolEnv } from './env'

export interface JsonRpcError {
  code: number
  message: string
  data?: unknown
}

export interface LspClientOptions {
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  onNotification?: (method: string, params: unknown) => void
  onStderr?: (chunk: string) => void
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void
}

interface PendingRequest {
  resolve: (result: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout> | null
}

/**
 * Minimal, byte-accurate JSON-RPC 2.0 stdio client for Lean 4 LSP (`lake env lean --server`).
 * Uses Buffer slicing on `Content-Length` headers so multi-byte UTF-8 symbols (`α`, `→`, `∀`)
 * never shift frame boundaries.
 */
export class StdioLspClient {
  private proc: ChildProcess | null = null
  private nextId = 1
  private pending = new Map<number, PendingRequest>()
  private buffer = Buffer.alloc(0)
  private closed = false
  private stopping: Promise<void> | null = null
  private readonly options: LspClientOptions

  constructor(options: LspClientOptions) {
    this.options = options
  }

  get pid(): number | undefined {
    return this.proc?.pid
  }

  get isRunning(): boolean {
    return this.proc !== null && this.proc.exitCode === null && this.proc.signalCode === null && !this.closed
  }

  start(): void {
    if (this.proc || this.stopping) return
    this.closed = false
    this.buffer = Buffer.alloc(0)
    const proc = spawn(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env ?? leanToolEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32'
    })
    this.proc = proc

    proc.stdout?.on('data', (chunk: Buffer) => {
      this.onData(chunk)
    })

    proc.stderr?.on('data', (chunk: Buffer) => {
      this.options.onStderr?.(chunk.toString('utf8'))
    })

    proc.on('error', (err) => {
      this.rejectAllPending(err)
      if (!proc.pid) this.proc = null
    })
    proc.stdin?.on('error', (err) => this.rejectAllPending(err))

    proc.on('exit', (code, signal) => {
      // Lean's watchdog can leave file workers behind when it crashes.
      if (proc.pid && process.platform !== 'win32') {
        try { process.kill(-proc.pid, 'SIGKILL') } catch { /* The group already exited. */ }
      }
      this.rejectAllPending(new Error(`LSP process exited (code=${code}, signal=${signal})`))
      this.proc = null
      this.options.onExit?.(code, signal)
    })
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    if (!this.proc || !this.proc.stdin || this.closed) {
      return Promise.reject(new Error(`LSP client is not running (method: ${method})`))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              reject(new Error(`LSP request timed out after ${timeoutMs}ms: ${method}`))
            }, timeoutMs)
          : null

      this.pending.set(id, {
        resolve: resolve as (result: unknown) => void,
        reject,
        timer
      })

      this.writeMessage({
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {})
      })
    })
  }

  notify(method: string, params?: unknown): void {
    if (!this.proc || !this.proc.stdin || this.closed) return
    this.writeMessage({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {})
    })
  }

  async stop(gracefulTimeoutMs = 1500): Promise<void> {
    if (this.stopping) return this.stopping
    const proc = this.proc
    if (!proc) return
    this.stopping = this.shutdown(proc, gracefulTimeoutMs).finally(() => { this.stopping = null })
    return this.stopping
  }

  private async shutdown(proc: ChildProcess, timeout: number): Promise<void> {
    if (!proc.pid) return
    this.rejectAllPending(new Error('LSP client stopped'))
    const response = this.request('shutdown', null, Math.max(1, timeout))
    this.closed = true
    await response.catch(() => undefined)
    if (proc.stdin && !proc.stdin.destroyed) {
      this.writeMessage({ jsonrpc: '2.0', method: 'exit' })
      proc.stdin.end()
    }

    const waitForExit = (ms: number): Promise<boolean> => {
      if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
      return new Promise((resolve) => {
        const exited = () => {
          clearTimeout(timer)
          resolve(true)
        }
        const timer = setTimeout(() => {
          proc.off('exit', exited)
          resolve(false)
        }, ms)
        proc.once('exit', exited)
      })
    }
    if (await waitForExit(timeout)) return
    this.killProcessTree(proc.pid, 'SIGTERM')
    if (await waitForExit(500)) return
    this.killProcessTree(proc.pid, 'SIGKILL')
    await waitForExit(1000)
  }

  private killProcessTree(pid: number, signal: NodeJS.Signals): void {
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, signal)
        return
      } catch {
        // Fallback to direct pid kill if process group no longer exists
      }
    }
    try {
      process.kill(pid, signal)
    } catch {
      // Process already exited
    }
  }

  private writeMessage(payload: unknown): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) return
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii')
    this.proc.stdin.write(Buffer.concat([header, body]))
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return

      const headerText = this.buffer.subarray(0, headerEnd).toString('ascii')
      const match = /Content-Length:\s*(\d+)/i.exec(headerText)
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd + 4)
        continue
      }
      const contentLength = Number.parseInt(match[1], 10)
      const bodyStart = headerEnd + 4
      const bodyEnd = bodyStart + contentLength
      if (this.buffer.byteLength < bodyEnd) return

      const body = this.buffer.subarray(bodyStart, bodyEnd).toString('utf8')
      this.buffer = this.buffer.subarray(bodyEnd)

      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(body) as Record<string, unknown>
      } catch {
        continue
      }
      if (!msg || typeof msg !== 'object') continue
      this.handleMessage(msg)
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const hasId = typeof msg.id === 'number' || typeof msg.id === 'string'
    const hasMethod = typeof msg.method === 'string'

    if (hasId && !hasMethod) {
      const id = Number(msg.id)
      const entry = this.pending.get(id)
      if (!entry) return
      this.pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      if (msg.error) {
        const rpcErr = msg.error as JsonRpcError
        const err = new Error(rpcErr.message || `LSP error ${rpcErr.code}`) as Error & {
          code?: number
          data?: unknown
        }
        err.code = rpcErr.code
        err.data = rpcErr.data
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    if (hasMethod && !hasId) {
      this.options.onNotification?.(msg.method as string, msg.params)
      return
    }

    if (hasId && hasMethod) {
      // Server-initiated request (e.g. client/registerCapability or workspace/configuration)
      this.writeMessage({
        jsonrpc: '2.0',
        id: msg.id,
        result: null
      })
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
  }
}
