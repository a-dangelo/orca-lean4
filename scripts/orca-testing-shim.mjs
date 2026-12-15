import assertStrict from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, test as nodeTest } from 'node:test'

const DEFAULT_TEST_TIMEOUT_MS = 15_000

const cliTestTimeoutMs = (() => {
  let value = 0
  for (let i = 0; i < process.execArgv.length; i++) {
    const arg = process.execArgv[i]
    if (arg.startsWith('--test-timeout=')) {
      const parsed = Number(arg.slice('--test-timeout='.length))
      if (Number.isFinite(parsed) && parsed > 0) value = parsed
    } else if (arg === '--test-timeout' && i + 1 < process.execArgv.length) {
      const parsed = Number(process.execArgv[++i])
      if (Number.isFinite(parsed) && parsed > 0) value = parsed
    }
  }
  return value
})()

const testContextStorage = new AsyncLocalStorage()

function withDefaultTimeout(opts) {
  if (cliTestTimeoutMs > 0 || opts?.timeout !== undefined) return opts
  return { timeout: DEFAULT_TEST_TIMEOUT_MS, ...(opts ?? {}) }
}

function wrapTestFn(fn) {
  if (typeof fn !== 'function') return fn
  const attachTimeoutCleanup = (t) => {
    const workers = new Set()
    const onAbort = () => {
      for (const deactivate of [...workers]) {
        void deactivate().catch(() => {})
      }
    }
    t?.signal?.addEventListener('abort', onAbort, { once: true })
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      t?.signal?.removeEventListener('abort', onAbort)
    }
    return { ctx: { workers, signal: t?.signal }, cleanup }
  }
  const wrapped =
    fn.length >= 2
      ? function (t, done) {
          const { ctx, cleanup } = attachTimeoutCleanup(t)
          const wrappedDone = (...args) => {
            cleanup()
            return done(...args)
          }
          try {
            return testContextStorage.run(ctx, () => fn.call(this, t, wrappedDone))
          } catch (err) {
            cleanup()
            throw err
          }
        }
      : function (t) {
          const { ctx, cleanup } = attachTimeoutCleanup(t)
          try {
            return testContextStorage.run(ctx, () => {
              const result = fn.call(this, t)
              if (result && (typeof result === 'object' || typeof result === 'function') && typeof result.then === 'function') {
                return Promise.resolve(result).finally(cleanup)
              }
              cleanup()
              return result
            })
          } catch (err) {
            cleanup()
            throw err
          }
        }
  Object.defineProperty(wrapped, 'name', { value: fn.name })
  return wrapped
}

export function test(nameOrOptionsOrFn, optionsOrFn, maybeFn) {
  if (typeof nameOrOptionsOrFn === 'function') {
    const wrapped = wrapTestFn(nameOrOptionsOrFn)
    const opts = withDefaultTimeout(undefined)
    return opts ? nodeTest(opts, wrapped) : nodeTest(wrapped)
  }
  if (nameOrOptionsOrFn && typeof nameOrOptionsOrFn === 'object') {
    const opts = withDefaultTimeout(nameOrOptionsOrFn)
    return typeof optionsOrFn === 'function'
      ? nodeTest(opts, wrapTestFn(optionsOrFn))
      : nodeTest(opts)
  }
  if (typeof optionsOrFn === 'function') {
    const wrapped = wrapTestFn(optionsOrFn)
    const opts = withDefaultTimeout(undefined)
    return opts ? nodeTest(nameOrOptionsOrFn, opts, wrapped) : nodeTest(nameOrOptionsOrFn, wrapped)
  }
  if (typeof maybeFn === 'function') {
    const opts = withDefaultTimeout(optionsOrFn)
    return nodeTest(nameOrOptionsOrFn, opts, wrapTestFn(maybeFn))
  }
  return optionsOrFn === undefined
    ? nodeTest(nameOrOptionsOrFn)
    : nodeTest(nameOrOptionsOrFn, optionsOrFn)
}
Object.assign(test, nodeTest)

export { afterEach, beforeEach, describe }
export const assert = assertStrict

const METHOD_CAPS = {
  'workspace.readContext': { cap: 'workspace:read', surfaces: ['worker', 'panel', 'editor'] },
  'workspace.list': { cap: 'workspace:read', surfaces: ['worker'] },
  'project.list': { cap: 'workspace:read', surfaces: ['worker'] },
  'workspace.open': { cap: 'workspace:write', surfaces: ['worker'] },
  'workspace.rename': { cap: 'workspace:write', surfaces: ['worker'] },
  'editor.open': { cap: 'workspace:write', surfaces: ['worker'] },
  'commands.run': { cap: 'workspace:write', surfaces: ['worker'] },
  'project.setHidden': { cap: 'workspace:write', surfaces: ['worker'] },
  'terminal.list': { cap: 'workspace:read', surfaces: ['worker'] },
  'terminal.focus': { cap: 'workspace:write', surfaces: ['worker'] },
  'terminal.create': { cap: 'terminal:send', surfaces: ['worker'] },
  'terminal.sendText': { cap: 'terminal:send', surfaces: ['worker'] },
  'terminal.close': { cap: 'terminal:send', surfaces: ['worker'] },
  'terminal.read': { cap: 'terminal:read', surfaces: ['worker'] },
  'agent.launch': { cap: 'agent:launch', surfaces: ['worker'] },
  'agent.resume': { cap: 'agent:launch', surfaces: ['worker'] },
  'agents.list': { cap: 'agent:read', surfaces: ['worker', 'panel', 'editor'] },
  'notifications.show': { cap: 'notifications:show', surfaces: ['worker', 'panel', 'editor'] },
  'storage.get': { cap: 'storage:own', surfaces: ['worker', 'panel', 'editor'] },
  'storage.set': { cap: 'storage:own', surfaces: ['worker', 'panel', 'editor'] },
  'storage.delete': { cap: 'storage:own', surfaces: ['worker', 'panel', 'editor'] },
  'storage.keys': { cap: 'storage:own', surfaces: ['worker', 'panel', 'editor'] },
  'secrets.get': { cap: 'secrets:own', surfaces: ['worker', 'panel', 'editor'] },
  'secrets.set': { cap: 'secrets:own', surfaces: ['worker', 'panel', 'editor'] },
  'secrets.delete': { cap: 'secrets:own', surfaces: ['worker', 'panel', 'editor'] },
  'secrets.protection': { cap: 'secrets:own', surfaces: ['worker', 'panel', 'editor'] },
  'settings.get': { cap: 'settings:own', surfaces: ['worker', 'panel', 'editor'] },
  'settings.set': { cap: 'settings:own', surfaces: ['worker', 'panel', 'editor'] },
  'statusBar.update': { cap: null, surfaces: ['worker'] },
  'editor.readTypography': { cap: null, surfaces: ['worker', 'panel', 'editor'] },
  'events.subscribe': { cap: null, surfaces: ['panel', 'editor'] },
  'plugin.request': { cap: null, surfaces: ['panel', 'editor'] },
  'shell.openExternal': { cap: null, surfaces: ['panel', 'editor'] },
  'files.saveAs': { cap: null, surfaces: ['panel', 'editor'] }
}

function readManifest() {
  try {
    const raw = readFileSync(path.join(process.cwd(), 'orca-plugin.json'), 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export function hostError(code, message = code, retryAfterMs) {
  const err = new Error(message)
  err.code = code
  err.retryable = code === 'rate_limited' || code === 'timeout' || code === 'unavailable'
  if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs
  return err
}

export function mockHost(options = {}) {
  const manifest = readManifest()
  const manifestCaps = (manifest?.capabilities ?? []).map((c) => (typeof c === 'string' ? c : c.kind))
  const caps = new Set(options.capabilities ?? manifestCaps)
  const calls = []
  const refusals = []
  const results = new Map(Object.entries(options.results ?? {}))
  const requests = new Map(Object.entries(options.requests ?? {}))

  const storage = { ...(options.storage ?? {}) }
  const settingDefaults = {}
  for (const s of manifest?.contributes?.settings ?? []) {
    if (s.default !== undefined) settingDefaults[s.key] = s.default
  }
  const settings = { ...settingDefaults, ...(options.settings ?? {}) }
  const secrets = { ...(options.secrets ?? {}) }

  const storageListeners = new Set()
  const settingsListeners = new Set()

  const recordRefusal = (method, code, message) => {
    refusals.push({ method, code, message })
    return hostError(code, message)
  }

  let invokeQueue = Promise.resolve()

  function invoke(surface, method, params) {
    // Match the desktop orca/testing bridge: serialize host calls so tests cannot hold an
    // unresolved mockHost call open across another host call.
    const run = () => invokeNow(surface, method, params)
    const next = invokeQueue.then(run, run)
    invokeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  async function invokeNow(surface, method, params) {
    calls.push({ method, params })
    const spec = METHOD_CAPS[method]
    if (!spec) {
      throw recordRefusal(method, 'unknown_method', `Unknown host method: ${method}`)
    }
    if (!spec.surfaces.includes(surface)) {
      throw recordRefusal(method, 'not_permitted', `${method} is not permitted on ${surface}`)
    }
    if (spec.cap && !caps.has(spec.cap)) {
      throw recordRefusal(method, 'capability_denied', `Missing capability: ${spec.cap}`)
    }
    if (results.has(method)) {
      const entry = results.get(method)
      return typeof entry === 'function' ? await entry(params) : entry
    }
    switch (method) {
      case 'storage.get':
        return { value: Object.prototype.hasOwnProperty.call(storage, params?.key) ? storage[params.key] : null }
      case 'storage.set':
        storage[params.key] = params.value
        for (const fn of storageListeners) fn({ key: params.key })
        return { ok: true }
      case 'storage.delete':
        delete storage[params.key]
        for (const fn of storageListeners) fn({ key: params.key })
        return { ok: true }
      case 'storage.keys':
        return { keys: Object.keys(storage) }
      case 'settings.get':
        return { settings: { ...settings } }
      case 'settings.set':
        settings[params.key] = params.value
        for (const fn of settingsListeners) fn({ key: params.key })
        return { ok: true }
      case 'secrets.get':
        return { value: Object.prototype.hasOwnProperty.call(secrets, params?.key) ? secrets[params.key] : null }
      case 'secrets.set':
        secrets[params.key] = params.value
        return { ok: true }
      case 'secrets.delete':
        delete secrets[params.key]
        return { ok: true }
      case 'secrets.protection':
        return { status: 'os-keyring' }
      case 'statusBar.update':
        return { ok: true }
      case 'notifications.show':
        return { delivered: true }
      case 'workspace.readContext':
        return null
      case 'workspace.list':
        return { workspaces: [], truncated: false }
      case 'editor.open':
        throw new Error(`the test configured no result for ${method}`)
      case 'editor.readTypography':
        return {
          fontFamily: 'monospace',
          cssFontFamily: 'ui-monospace, monospace',
          fontSize: 13,
          fontWeight: '400',
          lineHeight: 1.5,
          fontLigatures: false,
          wordWrap: 'off',
          minimap: false
        }
      case 'plugin.request': {
        const name = params?.name
        if (!requests.has(name)) throw hostError('unknown_method', `Unknown plugin request: ${name}`)
        const h = requests.get(name)
        const out = typeof h === 'function' ? await h(params?.input) : h
        return { output: out }
      }
      default:
        return {}
    }
  }

  const host = {
    get calls() {
      return calls
    },
    get refusals() {
      return refusals
    },
    callsOf(method) {
      return calls.filter((c) => c.method === method).map((c) => c.params)
    },
    respond(method, result) {
      results.set(method, result)
    },
    data() {
      return {
        storage: { ...storage },
        settings: { ...settings },
        secrets: { ...secrets }
      }
    },
    _invoke: invoke,
    _caps: caps,
    _storageListeners: storageListeners,
    _settingsListeners: settingsListeners
  }
  return host
}

const HOOK_CONTINUE = Symbol('orca.hookContinue')

export async function mountWorker(module, options = {}) {
  const manifest = readManifest()
  const host = options.host ?? mockHost()
  const allowedEvents = new Set(
    options.events ?? (manifest?.contributes?.events ?? []).map((e) => e.on)
  )
  const allowedCommands = new Set(
    options.commands ?? (manifest?.contributes?.commands ?? []).map((c) => c.id)
  )
  const rawHooks = options.hooks ?? (manifest?.contributes?.hooks ?? [])
  const hookSpecs = new Map()
  for (const h of rawHooks) {
    if (typeof h === 'string') hookSpecs.set(h, { event: h, onError: 'pass' })
    else hookSpecs.set(h.event, { event: h.event, onError: h.onError ?? 'pass' })
  }

  const logs = []
  const posts = []
  const commandHandlers = new Map()
  const eventHandlers = new Map()
  const hookHandlers = new Map()
  const panelHandlers = new Map()
  let requestQueue = Promise.resolve()

  const workerHost = {
    call: (method, params) => host._invoke('worker', method, params),
    has: (method) => Boolean(METHOD_CAPS[method]?.surfaces.includes('worker'))
  }

  const orca = {
    api: { major: 1, minor: 10 },
    commands: {
      register(commandId, handler) {
        if (allowedCommands.size > 0 && !allowedCommands.has(commandId)) {
          logs.push(`warning: undeclared command ${commandId}`)
        }
        commandHandlers.set(commandId, handler)
        return { dispose: () => commandHandlers.delete(commandId) }
      }
    },
    events: {
      on(event, handler) {
        if (!eventHandlers.has(event)) eventHandlers.set(event, new Set())
        eventHandlers.get(event).add(handler)
        return { dispose: () => eventHandlers.get(event)?.delete(handler) }
      }
    },
    hooks: {
      on(hook, handler) {
        if (!hookHandlers.has(hook)) hookHandlers.set(hook, new Set())
        hookHandlers.get(hook).add(handler)
        return { dispose: () => hookHandlers.get(hook)?.delete(handler) }
      }
    },
    host: workerHost,
    panels: {
      handle(name, handler) {
        panelHandlers.set(name, handler)
        return { dispose: () => panelHandlers.delete(name) }
      },
      post(event, payload, opts) {
        posts.push({ event, payload, ...(opts?.panel ? { panel: opts.panel } : {}) })
      }
    },
    storage: {
      async get(key) {
        const res = await workerHost.call('storage.get', { key })
        return res.value
      },
      async set(key, value) {
        await workerHost.call('storage.set', { key, value })
      },
      async delete(key) {
        await workerHost.call('storage.delete', { key })
      },
      async keys() {
        const res = await workerHost.call('storage.keys', {})
        return res.keys
      },
      onDidChange(listener) {
        host._storageListeners.add(listener)
        return { dispose: () => host._storageListeners.delete(listener) }
      }
    },
    settings: {
      async get(key) {
        const res = await workerHost.call('settings.get', {})
        return key === undefined ? res.settings : res.settings[key]
      },
      async set(key, value) {
        await workerHost.call('settings.set', { key, value })
      },
      onDidChange(listener) {
        host._settingsListeners.add(listener)
        return { dispose: () => host._settingsListeners.delete(listener) }
      }
    },
    secrets: {
      async get(key) {
        const res = await workerHost.call('secrets.get', { key })
        return res.value
      },
      async set(key, value) {
        await workerHost.call('secrets.set', { key, value })
      },
      async delete(key) {
        await workerHost.call('secrets.delete', { key })
      }
    },
    grantedCapabilities: [...host._caps],
    log(message) {
      logs.push(String(message))
    }
  }

  if (typeof module?.default !== 'function') {
    throw new Error('Worker module must export default function activate(orca)')
  }

  const testCtx = testContextStorage.getStore()
  if (testCtx?.signal?.aborted) {
    throw new Error('Test already timed out')
  }

  let deactivated = false
  const teardown = async () => {
    if (typeof module.deactivate === 'function') {
      await module.deactivate()
    }
    commandHandlers.clear()
    eventHandlers.clear()
    hookHandlers.clear()
    panelHandlers.clear()
  }
  const deactivate = async () => {
    if (deactivated) return
    deactivated = true
    testCtx?.workers.delete(deactivate)
    await teardown()
  }

  testCtx?.workers.add(deactivate)
  try {
    await module.default(orca)
  } catch (err) {
    if (deactivated) {
      await teardown().catch(() => {})
    } else {
      await deactivate().catch(() => {})
    }
    throw err
  }
  if (deactivated || testCtx?.signal?.aborted) {
    testCtx?.workers.delete(deactivate)
    if (deactivated) {
      await teardown().catch(() => {})
    } else {
      await deactivate().catch(() => {})
    }
    throw new Error('Test timed out during worker activation')
  }

  return {
    host,
    get logs() {
      return logs
    },
    get refusals() {
      return host.refusals
    },
    get posts() {
      return posts
    },
    async emit(event, payload) {
      if (!allowedEvents.has(event)) return
      const handlers = eventHandlers.get(event)
      if (!handlers) return
      for (const fn of [...handlers]) {
        await fn(payload)
      }
    },
    hooks: {
      async fire(hook, event) {
        const spec = hookSpecs.get(hook)
        const handlers = hookHandlers.get(hook)
        if (!spec || !handlers || handlers.size === 0) {
          return { kind: 'continue', event }
        }
        let current = event
        for (const fn of [...handlers]) {
          try {
            let nextEvent = current
            const next = (ev) => {
              if (ev !== undefined) nextEvent = ev
              return { [HOOK_CONTINUE]: true }
            }
            const res = await fn(current, next)
            if (res && typeof res === 'object' && 'deny' in res && typeof res.deny === 'string') {
              return { kind: 'deny', reason: res.deny }
            }
            current = nextEvent
          } catch (err) {
            logs.push(`hook ${hook} error: ${err instanceof Error ? err.message : String(err)}`)
            if (spec.onError === 'deny') {
              return { kind: 'deny', reason: err instanceof Error ? err.message : String(err) }
            }
          }
        }
        return { kind: 'continue', event: current }
      }
    },
    async command(commandId, args) {
      const fn = commandHandlers.get(commandId)
      if (!fn) throw hostError('unknown_method', `Unknown command: ${commandId}`)
      const controller = new AbortController()
      return await fn(args, { signal: controller.signal })
    },
    request(name, input, caller = {}) {
      // Match the desktop orca/testing kit: serialize worker.request calls on a mounted worker.
      const run = async () => {
        const fn = panelHandlers.get(name)
        if (!fn) throw hostError('unknown_method', `Unknown plugin request: ${name}`)
        const controller = new AbortController()
        return await fn(input, {
          panel: { id: 'panel-1', surface: 'editor', contributionId: caller.panel ?? 'panel' },
          signal: controller.signal
        })
      }
      const next = requestQueue.then(run, run)
      requestQueue = next.then(() => undefined, () => undefined)
      return next
    },
    deactivate
  }
}

let activeEditorHost = null

function cloneContent(content) {
  if (content.kind === 'text') return { kind: 'text', text: content.text }
  return { kind: 'bytes', bytes: content.bytes.slice(0) }
}

function toContent(input) {
  if (typeof input === 'string') return { kind: 'text', text: input }
  if (input instanceof Uint8Array) {
    return { kind: 'bytes', bytes: input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) }
  }
  return { kind: 'bytes', bytes: input.slice(0) }
}

export function mockEditorHost(file, options = {}) {
  if (activeEditorHost) activeEditorHost.dispose()

  const readOnly = Boolean(options.readOnly)
  let colorScheme = options.colorScheme ?? 'dark'
  const locale = options.locale ?? 'en-US'
  const fileType = options.fileType

  let version = 1
  let currentContent =
    'text' in file
      ? { kind: 'text', text: file.text }
      : toContent(file.bytes)
  let conflictQueue = null

  const edits = []
  const docListeners = new Set()
  const frameListeners = new Map()
  const pluginEventListeners = new Map()

  const currentDocument = (ancestor) => ({
    version,
    readOnly,
    content: cloneContent(currentContent),
    ...(fileType ? { fileType } : {}),
    ...(ancestor ? { ancestor: cloneContent(ancestor) } : {})
  })

  const emitFrame = (event, payload) => {
    const set = frameListeners.get(event)
    if (!set) return []
    return [...set].map((fn) => fn(payload))
  }

  const documentApi = {
    async get() {
      return currentDocument()
    },
    onDidChange(handler) {
      docListeners.add(handler)
      handler(currentDocument())
      return { dispose: () => docListeners.delete(handler) }
    },
    async applyEdit(edit) {
      if (readOnly) {
        edits.push({ baseVersion: edit.baseVersion, content: cloneContent(edit.content), refused: 'not_permitted' })
        throw hostError('not_permitted', 'Document is read-only')
      }
      if (conflictQueue !== null) {
        const outside = conflictQueue
        conflictQueue = null
        if (outside !== undefined) {
          currentContent = toContent(outside)
          version += 1
          const doc = currentDocument()
          for (const fn of [...docListeners]) fn(doc)
          emitFrame('editor.document', doc)
        }
        edits.push({ baseVersion: edit.baseVersion, content: cloneContent(edit.content), refused: 'conflict' })
        throw hostError('conflict', 'Document changed outside editor')
      }
      if (edit.baseVersion !== version) {
        edits.push({ baseVersion: edit.baseVersion, content: cloneContent(edit.content), refused: 'conflict' })
        throw hostError('conflict', 'Stale document version')
      }
      currentContent = cloneContent(edit.content)
      edits.push({ baseVersion: edit.baseVersion, content: cloneContent(edit.content) })
      return null
    },
    async session(sessionOptions = {}) {
      const decode =
        sessionOptions.decode ??
        ((c) => (c.kind === 'text' ? c.text : ''))
      const encode =
        sessionOptions.encode ??
        ((v) => ({ kind: 'text', text: String(v) }))
      const merge = sessionOptions.merge
      const debounceMs = sessionOptions.debounceMs ?? 250

      const initialDoc = await documentApi.get()
      let baseVersion = initialDoc.version
      let lastAccepted = decode(initialDoc.content)
      let latestValue = lastAccepted
      let dirty = false
      let timer = null
      let inFlight = null
      const replaceListeners = new Set()

      const notifyReplace = (val) => {
        for (const fn of [...replaceListeners]) fn(val)
      }

      const sendPending = async () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (!dirty || readOnly) return
        if (inFlight) {
          await inFlight
          if (!dirty) return
        }
        const run = (async () => {
          while (dirty) {
            const candidate = latestValue
            const candidateVersion = baseVersion
            try {
              await documentApi.applyEdit({
                baseVersion: candidateVersion,
                content: encode(candidate)
              })
              lastAccepted = candidate
              if (latestValue === candidate) {
                dirty = false
              }
            } catch (err) {
              if (err?.code === 'conflict') {
                const latestDoc = await documentApi.get()
                // A queued document event may already have merged this version.
                if (baseVersion === latestDoc.version && baseVersion !== candidateVersion) continue
                const outside = decode(latestDoc.content)
                const base = latestDoc.ancestor ? decode(latestDoc.ancestor) : lastAccepted
                baseVersion = latestDoc.version
                if (merge) {
                  const merged = merge(base, outside, latestValue)
                  lastAccepted = outside
                  latestValue = merged
                  notifyReplace(merged)
                  dirty = true
                  continue
                } else {
                  lastAccepted = outside
                  latestValue = outside
                  dirty = false
                  notifyReplace(outside)
                  return
                }
              }
              throw err
            }
          }
        })()
        inFlight = run
        try {
          await run
        } finally {
          if (inFlight === run) inFlight = null
        }
      }

      const docSub = documentApi.onDidChange((doc) => {
        if (doc.version === baseVersion) return
        const outside = decode(doc.content)
        const base = doc.ancestor ? decode(doc.ancestor) : lastAccepted
        baseVersion = doc.version
        if (dirty) {
          if (merge) {
            const merged = merge(base, outside, latestValue)
            lastAccepted = outside
            latestValue = merged
            notifyReplace(merged)
            return
          }
          dirty = false
        }
        lastAccepted = outside
        latestValue = outside
        notifyReplace(outside)
      })

      const flushSub = orcaFrame.on('editor.flush', () => sendPending())

      return {
        get value() {
          return latestValue
        },
        get readOnly() {
          return readOnly
        },
        change(next) {
          if (readOnly) return
          latestValue = next
          dirty = true
          if (timer) clearTimeout(timer)
          timer = setTimeout(() => {
            timer = null
            void sendPending().catch(() => {})
          }, debounceMs)
        },
        async flush() {
          await sendPending()
        },
        onReplace(handler) {
          replaceListeners.add(handler)
          return { dispose: () => replaceListeners.delete(handler) }
        },
        dispose() {
          if (timer) {
            clearTimeout(timer)
            timer = null
          }
          docSub.dispose()
          flushSub.dispose()
          replaceListeners.clear()
        }
      }
    }
  }

  const orcaFrame = {
    api: { major: 1, minor: 10 },
    host: {
      call: async (method) => {
        throw hostError('not_permitted', `mockEditorHost only answers document calls (${method})`)
      },
      has: () => false
    },
    on(event, handler) {
      if (!frameListeners.has(event)) frameListeners.set(event, new Set())
      frameListeners.get(event).add(handler)
      return { dispose: () => frameListeners.get(event)?.delete(handler) }
    },
    locale,
    plugin: {
      request: async () => {
        throw hostError('unavailable', 'No worker attached to mockEditorHost')
      },
      on(event, handler) {
        if (!pluginEventListeners.has(event)) pluginEventListeners.set(event, new Set())
        pluginEventListeners.get(event).add(handler)
        return { dispose: () => pluginEventListeners.get(event)?.delete(handler) }
      }
    },
    storage: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      keys: async () => [],
      onDidChange: () => ({ dispose() {} })
    },
    settings: {
      get: async () => ({}),
      set: async () => {},
      onDidChange: () => ({ dispose() {} })
    },
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {}
    },
    document: documentApi
  }

  globalThis.orca = orcaFrame

  const hostObj = {
    orca: orcaFrame,
    get text() {
      return currentContent.kind === 'text' ? currentContent.text : undefined
    },
    get bytes() {
      return currentContent.kind === 'bytes' ? new Uint8Array(currentContent.bytes) : undefined
    },
    get version() {
      return version
    },
    get edits() {
      return edits
    },
    replace(next) {
      const ancestor = cloneContent(currentContent)
      currentContent = toContent(next)
      version += 1
      const doc = currentDocument(ancestor)
      queueMicrotask(() => {
        for (const fn of [...docListeners]) fn(doc)
        emitFrame('editor.document', doc)
      })
    },
    conflictNext(outside) {
      conflictQueue = outside
    },
    async flush() {
      const results = emitFrame('editor.flush', undefined)
      await Promise.all(results)
    },
    setTheme(nextScheme) {
      colorScheme = nextScheme
      queueMicrotask(() => emitFrame('theme', { colorScheme: nextScheme }))
    },
    dispose() {
      docListeners.clear()
      frameListeners.clear()
      pluginEventListeners.clear()
      if (globalThis.orca === orcaFrame) {
        delete globalThis.orca
      }
      if (activeEditorHost === hostObj) {
        activeEditorHost = null
      }
    }
  }

  activeEditorHost = hostObj
  return hostObj
}

export function stored(value, version) {
  return { __orcaStored: true, value, version }
}

export function defineCheck(scenarios) {
  return scenarios
}
