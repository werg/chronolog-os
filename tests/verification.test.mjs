// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkInventory } from '../scripts/verification-inventory.mjs'

test('verification rejects unregistered, deleted and multiply registered suites', () => {
  const files = ['tests/a.test.mjs', 'packages/nested/test.mjs', 'scripts/setup.mjs']
  const groups = { standard: files.slice(0, 2) }
  checkInventory(files, groups)
  assert.throws(() => checkInventory([...files, 'other/new.spec.ts'], groups), /drift/)
  assert.throws(() => checkInventory(files.slice(1), groups), /drift/)
  assert.throws(() => checkInventory(files, { ...groups, also: [files[0]] }), /duplicate/)
})

test('the strict runner requires real passes from every file and rejects skips and todos', t => {
  const dir = mkdtempSync(join(tmpdir(), 'os-runner-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const write = (name, source) => {
    const file = join(dir, name + '.test.mjs')
    writeFileSync(file, "import test from 'node:test'\n" + source)
    return file
  }
  const check = (...files) => {
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    return spawnSync(process.execPath, [resolve(import.meta.dirname, '../scripts/test-strict.mjs'), ...files],
      { env, encoding: 'utf8', timeout: 20_000 })
  }
  const pass = write('ok', "test('works', () => {})")
  const good = check(pass)
  assert.equal(good.status, 0, good.stderr)
  assert.equal(check().status, 1)
  for (const [name, source] of Object.entries({
    empty: '', skip: "test.skip('skipped', () => {})", todo: "test.todo('later')",
    mixed: "test('real', () => {}); test.skip('missing', () => {})",
    failure: "test('broken', () => { throw new Error('broken') })",
  })) {
    const result = check(pass, write(name, source))
    assert.equal(result.status, 1, name + ' passed unexpectedly')
    assert.match(result.stderr, /No passing tests|FAILED/)
  }
})
