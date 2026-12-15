import { assert, describe, mockEditorHost, test } from 'orca/testing'
import { start } from '../editor/sync'

const original = 'def original := 1'
const outside = 'def agent := 2'
const local = 'def localEdit := 3'
const merged = `${outside}\n${local}`

async function withEditor(
  check: (host: ReturnType<typeof mockEditorHost>, doc: Awaited<ReturnType<typeof start>>) => Promise<void>,
  options?: Parameters<typeof mockEditorHost>[1]
) {
  const host = mockEditorHost({ text: original }, options)
  let doc: Awaited<ReturnType<typeof start>> | undefined
  try {
    doc = await start()
    await check(host, doc)
  } finally {
    doc?.dispose()
    host.dispose()
  }
}

describe('editor document sync', () => {
  test('replaces a clean buffer after an outside write without sending an edit', async () => {
    await withEditor(async (host, doc) => {
      const replacements: string[] = []
      doc.onReplace((text) => replacements.push(text))
      assert.equal(doc.value, original)

      host.replace(outside)
      await host.flush()

      assert.equal(doc.value, outside)
      assert.deepEqual(replacements, [outside])
      assert.deepEqual(host.edits, [])
    })
  })

  test('merges an agent write that lands while a local edit is pending', async () => {
    await withEditor(async (host, doc) => {
      const baseVersion = host.version
      const replacements: string[] = []
      doc.onReplace((text) => replacements.push(text))
      doc.change(local)
      assert.deepEqual(host.edits, [])

      host.replace(outside)
      await host.flush()

      assert.equal(doc.value, merged)
      assert.equal(host.text, merged)
      assert.deepEqual(replacements, [merged])
      assert.deepEqual(host.edits, [
        { baseVersion, content: { kind: 'text', text: local }, refused: 'conflict' },
        { baseVersion: baseVersion + 1, content: { kind: 'text', text: merged } }
      ])
    })
  })

  test('resends a merged document after a conflict on the first edit', async () => {
    await withEditor(async (host, doc) => {
      const baseVersion = host.version
      const replacements: string[] = []
      doc.onReplace((text) => replacements.push(text))
      host.conflictNext(outside)
      doc.change(local)
      await host.flush()

      assert.equal(doc.value, merged)
      assert.equal(host.text, merged)
      assert.ok(replacements.includes(merged))
      assert.equal(host.version, baseVersion + 1)
      assert.deepEqual(host.edits, [
        { baseVersion, content: { kind: 'text', text: local }, refused: 'conflict' },
        { baseVersion: host.version, content: { kind: 'text', text: merged } }
      ])
    })
  })

  test('ignores local changes to a read-only document', async () => {
    await withEditor(async (host, doc) => {
      assert.equal(doc.readOnly, true)
      doc.change(local)
      await doc.flush()
      await host.flush()

      assert.equal(doc.value, original)
      assert.equal(host.text, original)
      assert.deepEqual(host.edits, [])
    }, { readOnly: true })
  })

  test('delivers light mode to frame theme listeners', async () => {
    await withEditor(async (host) => {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('The frame never received the light theme')), 2000)
        orca.on('theme', ({ colorScheme }) => {
          if (colorScheme === 'light') {
            clearTimeout(timeout)
            resolve()
          }
        })
        host.setTheme('light')
      })
    }, { colorScheme: 'dark' })
  })
})
