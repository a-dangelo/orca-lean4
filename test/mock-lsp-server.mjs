import { readFileSync } from 'node:fs'
import { stdin, stdout } from 'node:process'

// Optional wire-level replies for testing singleton, mixed, and aliased LSP targets.
const repliesIndex = process.argv.indexOf('--navigation-replies')
const navigationReplies = repliesIndex < 0 ? {} : JSON.parse(readFileSync(process.argv[repliesIndex + 1], 'utf8'))
let textDocumentCapabilities = {}
const documents = new Map()
const rpcSessions = new Map()
const heldRequests = []
let nextSessionId = 1
let shuttingDown = false
let input = Buffer.alloc(0)

const identifier = String.raw`[\p{L}_][\p{L}\p{M}\p{N}_']*(?:\.[\p{L}_][\p{L}\p{M}\p{N}_']*)*`
const declaration = new RegExp(
  String.raw`^\s*(def|theorem|structure|lemma)\s+(${identifier})`, 'u'
)
const field = new RegExp(String.raw`^\s+(${identifier})\s*:`, 'u')
const symbolKinds = { def: 12, theorem: 12, structure: 23, lemma: 12 }
const builtinTypes = new Map([['α', 'Type'], ['β', 'Type'], ['Nat', 'Type']])
const externalUri = 'file:///external/Init/Prelude.lean'
const goal = 'P Q : Prop\nhP : P\n_hQ : Q\n⊢ P'

function frame(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }), 'utf8')
  const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii')
  return Buffer.concat([header, body])
}

function send(message) {
  stdout.write(frame(message))
}

function range(line, character, length) {
  return { start: { line, character }, end: { line, character: character + length } }
}

function tokens(text) {
  return text.matchAll(new RegExp(identifier, 'gu'))
}

function tokenAt(lines, position) {
  if (!position) return undefined
  for (const token of tokens(lines[position.line] ?? '')) {
    if (token.index <= position.character && position.character < token.index + token[0].length) {
      return { name: token[0], range: range(position.line, token.index, token[0].length) }
    }
  }
}

function documentSymbols(lines) {
  const symbols = []
  let current
  for (const [line, text] of lines.entries()) {
    const match = declaration.exec(text)
    if (match) {
      const [, keyword, name] = match
      const start = match[0].length - name.length
      const detail = text.slice(match[0].length).match(/^\s*:\s*(.+?)(?:\s*:=|$)/)?.[1]
      current = {
        name,
        kind: symbolKinds[keyword],
        ...(detail ? { detail } : {}),
        range: range(line, text.search(/\S/), text.length - text.search(/\S/)),
        selectionRange: range(line, start, name.length),
        children: []
      }
      symbols.push(current)
    } else if (current && /^\s+\S/.test(text)) {
      current.range.end = { line, character: text.length }
      const name = current.kind === symbolKinds.structure ? field.exec(text)?.[1] : undefined
      if (name) {
        const start = text.indexOf(name)
        current.children.push({
          name,
          kind: 8,
          range: range(line, start, text.length - start),
          selectionRange: range(line, start, name.length)
        })
      }
    } else if (text.trim()) {
      current = undefined
    }
  }
  return symbols
}

function findDeclaration(uri, name) {
  const candidates = [uri, ...[...documents.keys()].filter((other) => other !== uri)]
  for (const candidate of candidates) {
    const symbols = documentSymbols(documents.get(candidate) ?? [])
    for (const symbol of symbols) {
      if (symbol.name === name) return { uri: candidate, symbol }
      const member = symbol.children.find((child) => `${symbol.name}.${child.name}` === name)
      if (member) return { uri: candidate, symbol: member }
    }
  }
}

function references(name, definition, includeDeclaration) {
  const locations = []
  for (const [uri, lines] of documents) {
    for (const [line, text] of lines.entries()) {
      for (const token of tokens(text.split('--', 1)[0])) {
        if (token[0] !== name) continue
        const start = definition?.symbol.selectionRange.start
        const isDeclaration = definition?.uri === uri && start.line === line &&
          start.character === token.index
        if (includeDeclaration || !isDeclaration) {
          locations.push({ uri, range: range(line, token.index, name.length) })
        }
      }
    }
  }
  return locations
}

function updateDocument(textDocument, text) {
  const { uri, version } = textDocument
  const lines = text.split(/\r?\n/)
  documents.set(uri, lines)
  const diagnostics = []
  for (const [line, value] of lines.entries()) {
    for (const marker of value.matchAll(/ERROR_MARKER|"not_a_nat"/g)) {
      diagnostics.push({
        range: range(line, marker.index, marker[0].length),
        severity: 1,
        source: 'Lean 4',
        message: `Type mismatch: ${marker[0]} has type String but is expected to have type Nat`
      })
    }
  }
  const processing = [{
    range: { start: { line: 0, character: 0 }, end: { line: lines.length, character: 0 } },
    kind: 1
  }]
  if (process.argv.includes('--flood')) {
    const burst = []
    for (let i = 0; i < 500; i++) {
      // Include repeated empty processing lists, as well as work in progress.
      burst.push(frame({ method: '$/lean/fileProgress', params: {
        textDocument: { uri, version }, processing: i < 250 ? processing : []
      } }))
      burst.push(frame({ method: 'textDocument/publishDiagnostics', params: {
        uri, version, diagnostics: [{ range: range(0, 0, 1), message: `diagnostic ${i}`, severity: 1 }]
      } }))
    }
    stdout.write(Buffer.concat(burst))
    return
  }
  stdout.write(Buffer.concat([
    frame({ method: '$/lean/fileProgress', params: { textDocument: { uri, version }, processing } }),
    frame({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics } }),
    frame({ method: '$/lean/fileProgress', params: { textDocument: { uri, version }, processing: [] } })
  ]))
}

function rpcCall({ textDocument, sessionId, method, position }) {
  if (rpcSessions.get(textDocument.uri) !== sessionId || sessionId === undefined) {
    throw { code: -32900, message: 'RPC session needs reconnect' }
  }
  const core = {
    hyps: [
      { names: ['P', 'Q'], fvarIds: ['p', 'q'], type: { text: 'Prop' } },
      { names: ['hP'], fvarIds: ['hp'], type: { text: 'P' } },
      { names: ['_hQ'], fvarIds: ['hq'], type: { text: 'Q' } }
    ],
    ctx: { p: 0 }
  }
  switch (method) {
    case 'Lean.Widget.getInteractiveGoals':
      return { goals: [{ ...core, goalPrefix: '⊢ ', mvarId: 'goal', type: { text: 'P' } }] }
    case 'Lean.Widget.getInteractiveTermGoal':
      return { ...core, type: { text: 'Pair Nat' }, range: range(position.line, position.character, 0), term: { p: 1 } }
    case 'Lean.Widget.getWidgets':
      return { widgets: [{ id: 'MockWidget', name: 'Mock Lean widget', javascriptHash: '1', props: { text: 'Mock widget' } }] }
    default:
      throw { code: -32601, message: `Unknown Lean RPC procedure: ${method}` }
  }
}

function respond(method, params = {}) {
  switch (method) {
    case 'initialize':
      textDocumentCapabilities = params.capabilities?.textDocument ?? {}
      return { capabilities: {
        hoverProvider: true,
        definitionProvider: true,
        ...(textDocumentCapabilities.typeDefinition && { typeDefinitionProvider: true }),
        ...(textDocumentCapabilities.declaration && { declarationProvider: true }),
        referencesProvider: true,
        documentSymbolProvider: true,
        completionProvider: { triggerCharacters: ['.'] },
        textDocumentSync: 1
      } }
    case 'initialized':
      return null
    case 'textDocument/didOpen':
      updateDocument(params.textDocument, params.textDocument.text)
      return null
    case 'textDocument/didChange': {
      const change = params.contentChanges.at(-1)
      if (documents.has(params.textDocument.uri) && change) {
        updateDocument(params.textDocument, change.text)
      }
      return null
    }
    case 'textDocument/didClose':
      documents.delete(params.textDocument.uri)
      rpcSessions.delete(params.textDocument.uri)
      return null
    case '$/lean/rpc/connect': {
      const sessionId = nextSessionId++
      rpcSessions.set(params.uri, sessionId)
      return { sessionId }
    }
    case '$/lean/rpc/call':
      return rpcCall(params)
    case 'shutdown':
      shuttingDown = true
      return null
  }

  const uri = params.textDocument?.uri
  const lines = documents.get(uri) ?? []
  const token = tokenAt(lines, params.position)
  const definition = token && findDeclaration(uri, token.name)
  switch (method) {
    case 'textDocument/hover': {
      if (!token) return null
      const type = definition?.symbol.detail ?? builtinTypes.get(token.name) ?? 'Nat'
      return { contents: { kind: 'markdown', value: `\`\`\`lean\n${token.name} : ${type}\n\`\`\`` }, range: token.range }
    }
    case 'textDocument/definition':
    case 'textDocument/declaration':
    case 'textDocument/typeDefinition': {
      if (!token) return []
      const op = method.slice('textDocument/'.length)
      const canned = navigationReplies[op]?.[token.name]
      if (canned !== undefined) return canned
      const names = op === 'typeDefinition'
        ? [...tokens(definition?.symbol.detail ?? '')].map((match) => match[0])
        : [token.name]
      return names.flatMap((name) => {
        const target = findDeclaration(uri, name)
        const external = name === 'Nat' || name === 'EXTERNAL_SYM'
        if (!target && !external) return []
        const targetUri = target?.uri ?? externalUri
        const selection = target?.symbol.selectionRange ?? range(0, 0, name.length)
        if (!textDocumentCapabilities[op]?.linkSupport) return [{ uri: targetUri, range: selection }]
        return [{ originSelectionRange: token.range, targetUri, targetRange: target?.symbol.range ?? selection,
          targetSelectionRange: selection }]
      })
    }
    case 'textDocument/references':
      return token ? references(token.name, definition, params.context?.includeDeclaration) : []
    case 'textDocument/documentSymbol':
      return documentSymbols(lines)
    case 'textDocument/completion':
      return [
        { label: 'Nat', kind: 7, detail: 'Type' },
        { label: 'Nat.succ', kind: 3, detail: 'Nat → Nat' },
        { label: 'intro', kind: 14, detail: 'Lean tactic' },
        { label: 'exact', kind: 14, detail: 'Lean tactic' }
      ]
    case '$/lean/plainGoal':
      return documents.has(uri) ? { rendered: `\`\`\`lean\n${goal}\n\`\`\``, goals: [goal] } : null
    case '$/lean/plainTermGoal':
      return documents.has(uri) ? {
        goal: '⊢ Pair Nat',
        range: token?.range ?? range(params.position.line, params.position.character, 0)
      } : null
    default:
      throw { code: -32601, message: `Unknown mock LSP method: ${method}` }
  }
}

function handle({ id, method, params }) {
  if (method === 'exit') {
    stdin.pause()
    // Let stdout drain the shutdown reply before the process exits.
    process.exitCode = shuttingDown ? 0 : 1
    return
  }
  // Test controls have no timers: the test decides when to release held responses.
  switch (method) {
    case 'mock/echo':
      send({ id, result: params })
      return
    case 'mock/hold':
      heldRequests.push({ id, result: params })
      return
    case 'mock/release':
      stdout.write(Buffer.concat(heldRequests.splice(0).reverse().map(frame)))
      return
  }
  if (!method) return
  try {
    const result = respond(method, params)
    if (id !== undefined) send({ id, result })
  } catch (error) {
    if (id !== undefined) {
      send({ id, error: { code: error.code ?? -32603, message: error.message } })
    }
  }
}

stdin.on('data', (chunk) => {
  input = Buffer.concat([input, chunk])
  while (true) {
    const headerEnd = input.indexOf('\r\n\r\n')
    if (headerEnd < 0) return
    const header = input.subarray(0, headerEnd).toString('ascii')
    const length = /^Content-Length:\s*(\d+)\r?$/im.exec(header)?.[1]
    if (!length) throw new Error('Missing Content-Length in mock LSP request')
    const start = headerEnd + 4
    const end = start + Number(length)
    if (input.length < end) return
    const body = input.subarray(start, end).toString('utf8')
    input = input.subarray(end)
    handle(JSON.parse(body))
  }
})
