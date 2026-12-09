//! The durable OS factory shares real builtin code while keeping each log's VFS and SQL state
//! separate. NativeBytesStore's local database is distinct from the lazily loaded Wasm SQL engine.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { openDurableOsSession } from '../packages/sandbox/src/session.mjs'
import {
  ensureSqlTopic, getOsBuiltinRuntime, getSqliteDriver, sqlExec, sqlQuery,
} from '../packages/os-runtime/src/db.mjs'

const SQLITE = 'chronolog:sqlite'
const MACHINE = 'chronolog:machine'

async function writeFile(app, path, text) {
  const operation = await app.write('vfs', 'writeFile', { command: 'writeFile', arguments: { path, text } })
  await app.sync()
  const result = await operation.finalized({ signal: AbortSignal.timeout(10_000) })
  assert.equal(result.outcome, 'accepted', JSON.stringify(result))
}

async function readFile(app, path) {
  const result = await app.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })
  return result?.text ?? null
}

test('OS builtins: durable VFS stays lazy; SQL loads once, shares code and survives reopen', { timeout: 60_000 }, async t => {
  const directory = mkdtempSync(fileURLToPath(new URL('../os-builtins-test-', import.meta.url)))
  const sessions = new Set()
  const builtins = getOsBuiltinRuntime()
  assert.equal(getOsBuiltinRuntime(), builtins)
  assert.equal(builtins.ready(SQLITE), undefined)
  assert.equal(builtins.ready(MACHINE), undefined)
  assert.equal(builtins.progress(SQLITE).phase, 'idle')
  assert.equal(builtins.progress(MACHINE).phase, 'idle')

  let sqliteLoads = 0
  let previousPhase = 'idle'
  const stop = builtins.subscribe(states => {
    const phase = states.find(state => state.key === SQLITE)?.phase
    if (phase === 'fetching' && previousPhase !== 'fetching') sqliteLoads++
    previousPhase = phase
  })
  t.after(async () => {
    stop()
    await Promise.all([...sessions].map(session => session.close()))
    rmSync(directory, { recursive: true, force: true })
  })
  const open = async (name, topics = ['vfs']) => {
    const session = await openDurableOsSession({ dataDir: join(directory, name), topics,
      accountId: 'builtin-' + name, useSeedPool: false })
    sessions.add(session)
    assert.equal(session.persistent, true)
    assert.equal(session.app.builtins, builtins, 'setup and reopened applications use the OS runtime singleton')
    return session
  }

  let first, second, driver, genesisId, authorKey, databaseRoot
  await t.test('creating and using two durable VFS-only sessions leaves heavy builtins idle', async () => {
    first = await open('first')
    second = await open('second')
    assert.equal(first.created, true)
    assert.equal(second.created, true)
    assert.notEqual(first.genesis.logId, second.genesis.logId)
    genesisId = first.genesis.logId
    authorKey = first.identity.publicKeyHex
    await writeFile(first.app, '/note.txt', 'persistent VFS bytes 🙂')
    assert.equal(await readFile(first.app, '/note.txt'), 'persistent VFS bytes 🙂')
    assert.equal(await readFile(second.app, '/note.txt'), null)
    assert.equal(sqliteLoads, 0)
    assert.equal(builtins.progress(SQLITE).phase, 'idle')
    assert.equal(builtins.progress(MACHINE).phase, 'idle')
    assert.equal(builtins.ready(SQLITE), undefined)
  })

  await t.test('the first SQL workflow loads one real driver shared by independent databases', async () => {
    assert.equal(await ensureSqlTopic(first.app), true)
    const migrated = await sqlExec(first.app, { statements: [
      'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)',
      { sql: 'INSERT INTO notes VALUES (?, ?)', params: [1, 'first database'] },
    ] })
    assert.match(migrated.dbRoot, /^cas:sha256-[0-9a-f]{64}$/u)
    databaseRoot = migrated.dbRoot
    assert.deepEqual(await sqlQuery(first.app, { sql: 'SELECT id, body FROM notes' }),
      { columns: ['id', 'body'], rows: [[1, 'first database']] })
    assert.equal(builtins.progress(SQLITE).phase, 'ready')
    assert.equal(sqliteLoads, 1)
    driver = builtins.ready(SQLITE)
    assert.ok(driver)
    const [explicit, repeated] = await Promise.all([getSqliteDriver(), getSqliteDriver()])
    assert.equal(explicit, driver, 'the compatibility accessor resolves the same loaded driver')
    assert.equal(repeated, driver)

    assert.equal(await ensureSqlTopic(second.app), true)
    await sqlExec(second.app, { statements: [
      'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)',
      { sql: 'INSERT INTO notes VALUES (?, ?)', params: [1, 'second database'] },
    ] })
    assert.deepEqual((await sqlQuery(second.app, { sql: 'SELECT body FROM notes' })).rows, [['second database']])
    assert.deepEqual((await sqlQuery(first.app, { sql: 'SELECT body FROM notes' })).rows, [['first database']])
    assert.equal(await ensureSqlTopic(first.app), false)
    assert.equal(sqliteLoads, 1)
    assert.equal(second.app.builtins.ready(SQLITE), driver)
    assert.equal(builtins.progress(MACHINE).phase, 'idle', 'SQL never loads a machine executor')
  })

  await t.test('closing and reopening the durable log preserves VFS, SQL and the shared runtime', async () => {
    await first.close()
    sessions.delete(first)
    // Closing one application must not close the provider runtime used by another application.
    assert.deepEqual((await sqlQuery(second.app, { sql: 'SELECT body FROM notes' })).rows, [['second database']])
    const reopened = await open('first', ['vfs', 'db'])
    assert.equal(reopened.created, false)
    assert.equal(reopened.genesis.logId, genesisId)
    assert.equal(reopened.identity.publicKeyHex, authorKey)
    assert.equal(await readFile(reopened.app, '/note.txt'), 'persistent VFS bytes 🙂')
    assert.deepEqual((await sqlQuery(reopened.app, { sql: 'SELECT id, body FROM notes' })).rows, [[1, 'first database']])
    assert.equal((await reopened.app.query('db', null)).dbRoot, databaseRoot)
    assert.equal(reopened.app.builtins.ready(SQLITE), driver)
    assert.equal(await getSqliteDriver(), driver)
    assert.equal(sqliteLoads, 1)
    assert.equal(builtins.progress(MACHINE).phase, 'idle')
  })
})
