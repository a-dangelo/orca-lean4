import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { assert, describe, mockEditorHost, mockHost, mountWorker, test } from 'orca/testing'
import { StdioLspClient } from '../src/lsp-client'
import type { LeanPlainGoalResult, LeanSymbolItem, LspRange } from '../src/protocol'

type Diagnostics = {
  uri: string
  diagnostics: { severity: number; message: string; range: LspRange }[]
}

function open(client: StdioLspClient, filePath: string) {
  const uri = pathToFileURL(filePath).href
  const text = readFileSync(filePath, 'utf8')
  client.notify('textDocument/didOpen', {
    textDocument: { uri, version: 1, languageId: 'lean4', text },
    dependencyBuildMode: 'never'
  })
  return { uri, lines: text.split('\n') }
}

function positionAt(lines: string[], lineMarker: string, token: string) {
  const line = lines.findIndex((text) => text.includes(lineMarker))
  assert.ok(line >= 0, `Could not find fixture line containing ${lineMarker}`)
  const character = lines[line].indexOf(token)
  assert.ok(character >= 0, `Could not find ${token} on fixture line ${line + 1}`)
  return { line, character: character + 1 }
}

async function assertProcessGroupGone(pid: number) {
  // On POSIX the client starts Lean in its own process group. Probe the group
  // as well as the watchdog PID so surviving file workers fail this test.
  const targets = process.platform === 'win32' ? [pid] : [pid, -pid]
  for (const target of targets) {
    const deadline = Date.now() + 2000
    while (true) {
      try {
        process.kill(target, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') break
        throw error
      }
      assert.ok(Date.now() < deadline, `Lean process or process group ${target} survived stop()`)
      await delay(25)
    }
  }
}

describe('Lean 4.35.0 LSP fixture', () => {
  test('provides hover, cross-file definitions, symbols, goals and diagnostics and reaps Lean', async () => {
    const fixture = path.resolve('test', 'fixtures', 'lean-sample')
    const tmp = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'orca-lean4-fixture-'))
    const publications: Diagnostics[] = []
    let stderr = ''
    let pid: number | undefined
    const client = new StdioLspClient({
      command: 'lake',
      args: ['env', 'lean', '--server'],
      cwd: tmp,
      onStderr: (chunk) => { stderr += chunk },
      onNotification: (method, params) => {
        if (method === 'textDocument/publishDiagnostics') publications.push(params as Diagnostics)
      }
    })
    try {
      cpSync(fixture, tmp, { recursive: true })
      const build = spawnSync('lake', ['build'], { cwd: tmp, encoding: 'utf8', timeout: 60_000 })
      assert.equal(build.status, 0, `lake build failed: ${build.error ?? ''}\n${build.stdout}\n${build.stderr}`)

      client.start()
      pid = client.pid
      assert.ok(pid, 'Expected a Lean server PID')
      await client.request('initialize', {
        processId: process.pid,
        rootUri: pathToFileURL(tmp).href,
        capabilities: {
          textDocument: {
            definition: { linkSupport: true },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true }
          }
        }
      })
      client.notify('initialized', {})

      const { uri, lines } = open(client, path.join(tmp, 'Sample.lean'))
      const textDocument = { uri }
      await client.request('textDocument/waitForDiagnostics', { uri, version: 1 })

      const hover = await client.request<{ contents: { value: string } } | null>('textDocument/hover', {
        textDocument, position: positionAt(lines, 'def examplePair', 'examplePair')
      })
      assert.ok(hover, 'Expected hover on examplePair')
      assert.match(hover.contents.value, /Pair\s+Nat/)

      const definitions = await client.request<({ targetUri: string } | { uri: string })[]>(
        'textDocument/definition', {
          textDocument, position: positionAt(lines, 'exact Pair.swap_swap', 'Pair.swap_swap')
        }
      )
      const targets = definitions.map((location) => 'targetUri' in location ? location.targetUri : location.uri)
      assert.ok(targets.includes(pathToFileURL(path.join(tmp, 'Sample', 'Helper.lean')).href),
        `Expected Sample/Helper.lean among the definition targets, got ${JSON.stringify(targets)}`)

      const symbols = await client.request<LeanSymbolItem[]>('textDocument/documentSymbol', { textDocument })
      for (const name of ['examplePair', 'forall_imp_self', 'example_swap_swap']) {
        assert.ok(symbols.some((symbol) => symbol.name === name), `Missing document symbol ${name}`)
      }

      const goal = await client.request<LeanPlainGoalResult | null>('$/lean/plainGoal', {
        // Lean reports the intermediate goal at the intro line, before exact closes it.
        textDocument, position: positionAt(lines, 'intro P Q hP _hQ', '_hQ')
      })
      assert.ok(goal, 'Expected a tactic goal inside forall_imp_self')
      assert.ok(goal.goals.some((text) => /hP : P\b/.test(text) && /⊢ P\b/.test(text)),
        `Expected the goal with hypothesis hP and target P, got ${JSON.stringify(goal.goals)}`)

      const diagnosticDoc = open(client, path.join(tmp, 'Sample', 'Diagnostics.lean'))
      await client.request('textDocument/waitForDiagnostics', { uri: diagnosticDoc.uri, version: 1 })
      const allDiagnostics = publications
        .filter((publication) => publication.uri === diagnosticDoc.uri)
        .flatMap((publication) => publication.diagnostics)
      const marker = positionAt(diagnosticDoc.lines, 'def brokenPair', '"not_a_nat"')
      const mismatch = allDiagnostics.find((item) => item.severity === 1 && /type mismatch/i.test(item.message))
      assert.ok(mismatch, `Expected a type mismatch diagnostic, got ${JSON.stringify(allDiagnostics)}`)
      assert.match(mismatch.message, /String/)
      assert.match(mismatch.message, /Nat/)
      assert.equal(mismatch.range.start.line, marker.line)
    } catch (error) {
      if (stderr) throw new Error(`Lean server stderr:\n${stderr}`, { cause: error })
      throw error
    } finally {
      try {
        await client.stop()
        if (pid) await assertProcessGroupGone(pid)
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    }
  })
})
