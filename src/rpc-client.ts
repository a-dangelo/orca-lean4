import type {
  LeanDiagnostic,
  LeanPlainGoalResult,
  LeanPlainTermGoalResult,
  LeanRpcGoal,
  LeanRpcHypothesis,
  LeanRpcInfoResult,
  LeanRpcWidget,
  LspPosition
} from './protocol'

interface RpcClient {
  request(method: string, params: unknown): Promise<unknown>
  notify(method: string, params: unknown): void
}

type TaggedText =
  | { text: string }
  | { append: TaggedText[] }
  | { tag: [unknown, TaggedText] }

interface RpcHypothesis {
  names: string[]
  type: TaggedText
  val?: TaggedText | null
  value?: TaggedText | null
  isInstance?: boolean
  isInaccessible?: boolean
}

interface RpcGoal {
  userName?: string | null
  goalPrefix?: string | null
  hyps: RpcHypothesis[]
  type: TaggedText
  ctx?: unknown
  term?: unknown
}

interface RpcWidget {
  id: string
  name?: string | null
  text?: string
  props?: { text?: unknown }
}

interface Connection {
  ready: Promise<string | number>
  timer?: ReturnType<typeof setInterval>
}

interface DocumentSession {
  connection?: Connection
}

export function renderTaggedText(value: TaggedText): string {
  return flattenTaggedText(value)
}

function flattenTaggedText(value: TaggedText, visitTag?: (tag: unknown) => void): string {
  if ('text' in value) return value.text
  if ('append' in value) return value.append.map((child) => flattenTaggedText(child, visitTag)).join('')
  visitTag?.(value.tag[0])
  return flattenTaggedText(value.tag[1], visitTag)
}

function normalizeGoal(goal: RpcGoal, refs: unknown[]): LeanRpcGoal {
  function collectRef(ref: unknown): void {
    if (ref && typeof ref === 'object' && ('p' in ref || '__rpcref' in ref)) refs.push(ref)
  }
  function render(value: TaggedText): string {
    return flattenTaggedText(value, (tag) => {
      if (tag && typeof tag === 'object' && 'info' in tag) collectRef(tag.info)
    })
  }

  collectRef(goal.ctx)
  collectRef(goal.term)
  const hyps = goal.hyps.map((hyp): LeanRpcHypothesis => {
    const value = hyp.val ?? hyp.value
    const isInaccessible = hyp.isInaccessible || hyp.names.some((name) => name.includes('✝'))
    return {
      names: hyp.names,
      type: render(hyp.type),
      ...(value != null ? { value: render(value) } : {}),
      ...(hyp.isInstance !== undefined ? { isInstance: hyp.isInstance } : {}),
      ...(isInaccessible || hyp.isInaccessible !== undefined ? { isInaccessible } : {})
    }
  })
  return {
    ...(goal.userName != null ? { userName: goal.userName } : {}),
    goalPrefix: goal.goalPrefix ?? '⊢ ',
    hyps,
    type: render(goal.type)
  }
}

function formatTermGoal(goal: LeanRpcGoal): string {
  const hyps = goal.hyps.map(({ names, type, value }) =>
    `${names.join(' ')} : ${type}${value === undefined ? '' : ` := ${value}`}`.trimStart())
  return [...hyps, goal.goalPrefix + goal.type].join('\n')
}

function normalizeWidget({ id, name, text, props }: RpcWidget): LeanRpcWidget {
  return { id, name: name ?? id, text: text ?? (typeof props?.text === 'string' ? props.text : '') }
}

function needsReconnect(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === -32900) return true
  const message = typeof error === 'object' && error !== null && 'message' in error ? error.message : error
  return typeof message === 'string' && /session|reconnect/i.test(message)
}

export class LeanRpcSessionManager {
  private readonly clients = new Map<RpcClient, Map<string, DocumentSession>>()

  async getRpcInfo(
    client: RpcClient,
    uri: string,
    position: LspPosition,
    diagnosticsAtUri: readonly LeanDiagnostic[],
    fallbackPlainGoal: LeanPlainGoalResult | null,
    fallbackTermGoal: LeanPlainTermGoalResult | null
  ): Promise<LeanRpcInfoResult> {
    const messages = diagnosticsAtUri.filter(({ range: { start, end } }) =>
      start.line <= position.line &&
      (position.line < end.line || (position.line === end.line && (end.character > 0 || start.line === end.line)))
    ).map(({ severity, message, range }) => ({ severity, text: message, pos: range.start }))

    let documents = this.clients.get(client)
    if (!documents) {
      documents = new Map()
      this.clients.set(client, documents)
    }
    let session = documents.get(uri)
    if (!session) {
      session = {}
      documents.set(uri, session)
    }

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const connection = session.connection ?? this.connect(client, uri, session)
        const sessionId = await connection.ready
        if (this.clients.get(client)?.get(uri) !== session) break
        if (session.connection !== connection) continue
        let result
        try {
          result = await this.requestInfo(client, uri, position, sessionId)
        } catch (error) {
          if (!needsReconnect(error) || this.clients.get(client)?.get(uri) !== session) throw error
          if (session.connection === connection) this.clearConnection(session)
          continue
        }
        if (this.clients.get(client)?.get(uri) !== session) break
        if (session.connection === connection) {
          return { connected: true, sessionId: String(sessionId), messages, ...result }
        }
      }
    } catch {
      // Plain LSP goals remain available when RPC is unsupported or the server is busy.
    }
    return { connected: false, goals: [], widgets: [], messages, fallbackPlainGoal, fallbackTermGoal }
  }

  releaseUri(uri: string, owner?: RpcClient): void {
    for (const [client, documents] of this.clients) {
      if (owner && owner !== client) continue
      const session = documents.get(uri)
      if (!session) continue
      this.clearConnection(session)
      documents.delete(uri)
      if (!documents.size) this.clients.delete(client)
    }
  }

  invalidateClient(client: RpcClient): void {
    for (const session of this.clients.get(client)?.values() ?? []) this.clearConnection(session)
    this.clients.delete(client)
  }

  disposeAll(): void {
    for (const client of this.clients.keys()) this.invalidateClient(client)
  }

  private clearConnection(session: DocumentSession): void {
    if (session.connection?.timer) clearInterval(session.connection.timer)
    session.connection = undefined
  }

  private connect(client: RpcClient, uri: string, session: DocumentSession): Connection {
    // Share the pending connection as well as established sessions.
    const ready = Promise.resolve().then(async () => {
      if (session.connection !== connection) throw new Error('RPC connection was released')
      const { sessionId } = await client.request('$/lean/rpc/connect', { uri }) as { sessionId?: unknown }
      if ((typeof sessionId !== 'string' || sessionId.length === 0) &&
          (typeof sessionId !== 'number' || !Number.isSafeInteger(sessionId) || sessionId < 0)) {
        throw new Error('Lean returned an invalid RPC session ID')
      }
      if (session.connection !== connection) throw new Error('RPC connection was released')
      connection.timer = setInterval(() => {
        try {
          client.notify('$/lean/rpc/keepAlive', { uri, sessionId })
        } catch {
          this.clearConnection(session)
        }
      }, 10_000).unref()
      return sessionId
    }).catch((error: unknown) => {
      if (this.clients.get(client)?.get(uri) === session && session.connection === connection) {
        const documents = this.clients.get(client)!
        this.clearConnection(session)
        documents.delete(uri)
        if (!documents.size) this.clients.delete(client)
      }
      throw error
    })
    const connection: Connection = { ready }
    session.connection = connection
    return connection
  }

  private async requestInfo(client: RpcClient, uri: string, position: LspPosition, sessionId: string | number) {
    const atPosition = { textDocument: { uri }, position }
    const call = (method: string, params: unknown) =>
      client.request('$/lean/rpc/call', { sessionId, ...atPosition, method, params })
    const refs: unknown[] = []
    // Process each goal response even if another call fails. The tags refer to
    // server objects that the plain-text result never needs to retain.
    const goals = async () => {
      const result = await call('Lean.Widget.getInteractiveGoals', atPosition) as { goals: RpcGoal[] } | null
      return (result?.goals ?? []).map((goal) => normalizeGoal(goal, refs))
    }
    const term = async () => {
      const result = await call('Lean.Widget.getInteractiveTermGoal', atPosition) as RpcGoal | null
      return result == null ? undefined : formatTermGoal(normalizeGoal(result, refs))
    }
    const widgets = async () => {
      const result = await call('Lean.Widget.getWidgets', position) as { widgets: RpcWidget[] } | null
      return (result?.widgets ?? []).map(normalizeWidget)
    }
    const results = await Promise.allSettled([goals(), term(), widgets()])
    if (refs.length) {
      try {
        client.notify('$/lean/rpc/release', { uri, sessionId, refs })
      } catch {
        // The server also drops these references when the session expires.
      }
    }
    for (const result of results) {
      if (result.status === 'rejected' && needsReconnect(result.reason)) throw result.reason
    }
    const [goalResult, termResult, widgetResult] = results
    if (goalResult.status === 'rejected') throw goalResult.reason
    if (termResult.status === 'rejected') throw termResult.reason
    if (widgetResult.status === 'rejected') throw widgetResult.reason
    return {
      goals: goalResult.value,
      ...(termResult.value !== undefined ? { termGoal: termResult.value } : {}),
      widgets: widgetResult.value
    }
  }
}
