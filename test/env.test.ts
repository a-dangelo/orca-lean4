import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { assert, test } from 'orca/testing'
import { beamToolEnv, leanToolEnv } from '../src/env'

test('Lean child PATH preserves inherited order and appends each existing tool directory once', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'lean-tool-env-'))
  const homedir = mock.method(os, 'homedir', () => home)
  try {
    const elan = path.join(home, '.elan', 'bin')
    const local = path.join(home, '.local', 'bin')
    mkdirSync(elan, { recursive: true })
    mkdirSync(path.dirname(local), { recursive: true })
    const inherited = ['/custom/first', elan, '/custom/last']
    const base = { PATH: inherited.join(path.delimiter), LANG: 'C' }
    if (process.platform === 'win32') {
      assert.deepEqual(leanToolEnv(base), base)
      return
    }
    const system = ['/opt/homebrew/bin', '/usr/local/bin'].filter(dir => statSync(dir, { throwIfNoEntry: false })?.isDirectory())
    const check = (added: string[]) => {
      const expected = [...inherited, ...added, ...system].join(path.delimiter)
      assert.deepEqual(leanToolEnv(base), { PATH: expected, LANG: 'C' })
      assert.deepEqual(leanToolEnv(leanToolEnv(base)), leanToolEnv(base))
      assert.equal(base.PATH, inherited.join(path.delimiter))
    }
    check([])
    writeFileSync(local, '')
    check([])
    rmSync(local)
    mkdirSync(local)
    check([local])

    // beamToolEnv places ~/.local/bin ahead of ~/.elan/bin even when inherited PATH puts ~/.elan/bin first.
    const elanFirst = { PATH: [elan, '/custom/mid', local].join(path.delimiter), LANG: 'C' }
    const beamEntries = (beamToolEnv(elanFirst).PATH ?? '').split(path.delimiter)
    assert.ok(beamEntries.indexOf(local) >= 0 && beamEntries.indexOf(elan) >= 0)
    assert.ok(beamEntries.indexOf(local) < beamEntries.indexOf(elan))
  } finally {
    homedir.mock.restore()
    rmSync(home, { recursive: true, force: true })
  }
})
