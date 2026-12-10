//! The host's SQL helpers over a `chronolog/sql` topic (`os-runtime/src/db.mjs`). A shared machine's
//! own `chronolog sql` is answered inside its run (`vm/src/machine-host/log-port.mjs`, `vm-derive`).

import assert from 'node:assert/strict'
import test from 'node:test'
import { QuickJsSandbox } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService, LogSession } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { decodeUtf8, utf8 } from '../packages/os-runtime/src/bytes.mjs'
import { bindOsTopics, ensureSqlTopic, osBuiltins, sqlErrorFrom, sqlExec, sqlQuery } from '../packages/os-runtime/src/db.mjs'
import { createOsTestSession } from './helpers.mjs'

test('SQL reads the rest of the log: topic state, topic queries and the topic list, in reads and writes', async () => {
  const { app } = await createOsTestSession()
  try {
    const sub = await app.submit({ updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/a.txt', text: 'hi', label: 'public' } } }] })
    await app.sync()
    assert.equal((await sub.finalized()).outcome, 'accepted')
    const stat = "chronolog_topic_query('vfs', json_object('query', 'stat', 'arguments', json_object('path', '/a.txt')))"
    const read = await sqlQuery(app, { sql: `SELECT json_extract(${stat}, '$.size') AS size, json_extract(chronolog_topic('vfs'), '$.format') AS format`, params: [] })
    assert.deepEqual(read.rows, [[2, 'chronolog-vfs/v2']], 'a read runs the topic query, not just returns the topic state')
    const topics = await sqlQuery(app, { sql: 'SELECT topic FROM chronolog_topics ORDER BY topic', params: [] })
    assert.deepEqual(topics.rows.map(r => r[0]), ['db', 'proc/1', 'proc/2', 'vfs'])
    await sqlExec(app, { statements: [{ sql: 'CREATE TABLE seen(size INTEGER)' }, { sql: `INSERT INTO seen SELECT json_extract(${stat}, '$.size')` }] })
    assert.deepEqual((await sqlQuery(app, { sql: 'SELECT size FROM seen', params: [] })).rows, [[2]])
  } finally {
    await app.close()
  }
})

test('host helpers: ensureSqlTopic binds a database into a log made without one', async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'old-sandbox' })
  const genesis = await createLog(host, { creator: identity, domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs'], order: 'arrival' }] })
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const sandbox = new QuickJsSandbox({ builtins: osBuiltins() })
  const setup = new LogSession({ logId: genesis.logId, identity, host, domains: genesis.domains, modules: { cas, sandbox } })
  await setup.bootFromHost()
  await bindOsTopics(setup, cas, ['vfs'])
  sandbox.dispose()

  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0, builtins: osBuiltins() })
  try {
    await app.sync()
    await assert.rejects(sqlQuery(app, { sql: 'SELECT 1' }), { code: 'db:no_database' })
    assert.equal(await ensureSqlTopic(app), true)
    assert.equal(await ensureSqlTopic(app), false, 'already bound')
    await sqlExec(app, { sql: 'CREATE TABLE kv (k TEXT PRIMARY KEY, v)' })
    await sqlExec(app, { statements: [{ sql: 'INSERT INTO kv VALUES (?, ?)', params: ['a', 1] }] })
    assert.deepEqual(await sqlQuery(app, { sql: 'SELECT * FROM kv' }), { columns: ['k', 'v'], rows: [['a', 1]] })
  } finally {
    await app.close()
  }
})

test('sqlErrorFrom keeps the reducer code and SQLite message', () => {
  assert.deepEqual(
    { ...sqlErrorFrom('sql:constraint_unique: SQLITE_STEP_ERROR(1555): UNIQUE constraint failed: t.id'), message: sqlErrorFrom('sql:constraint_unique: SQLITE_STEP_ERROR(1555): UNIQUE constraint failed: t.id').message },
    { name: 'SqlError', code: 'sql:constraint_unique', message: 'UNIQUE constraint failed: t.id' },
  )
  assert.equal(sqlErrorFrom(new Error('reducer:crash: SQLITE_PREPARE_ERROR(1): no such table: x')).code, 'sql:error')
  assert.equal(sqlErrorFrom('already_done: Precondition 0 evaluated falsy').code, 'already_done')
  assert.equal(sqlErrorFrom('no such table: x').code, 'sql:error')
})
