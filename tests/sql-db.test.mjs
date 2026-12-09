//! SQL from the guest's side of the 9P bridge: `/chronolog/db/query` and `/chronolog/db/exec`
//! over a `chronolog/sql` topic, without booting Linux (see `alpine-linux-e2e` for the guest CLI).

import assert from 'node:assert/strict'
import test from 'node:test'
import { QuickJsSandbox } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService, LogSession } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { decodeUtf8, utf8 } from '../packages/os-runtime/src/bytes.mjs'
import { bindOsTopics, ensureSqlTopic, getSqliteDriver, sqlErrorFrom, sqlExec, sqlQuery } from '../packages/os-runtime/src/db.mjs'
import { decodeP9Message, encodeP9Message, P9_TYPE } from '../packages/virtio-9p/src/protocol.mjs'
import { Virtio9pVfsBridge } from '../packages/virtio-9p/src/bridge.mjs'
import { createOsTestSession } from './helpers.mjs'

async function call9p(bridge, msg) {
  return decodeP9Message(await bridge.handleFrame(encodeP9Message(msg)))
}

/** A guest's view of the bridge: open control files and run JSON requests through them. */
async function guest(bridge) {
  let tag = 1
  let nextFid = 100
  await call9p(bridge, { type: P9_TYPE.Tversion, tag: tag++, msize: 65536, version: '9P2000.L' })
  await call9p(bridge, { type: P9_TYPE.Tattach, tag: tag++, fid: 1 })
  const open = async (...wnames) => {
    const fid = nextFid++
    const walked = await call9p(bridge, { type: P9_TYPE.Twalk, tag: tag++, fid: 1, newfid: fid, wnames })
    assert.equal(walked.type, P9_TYPE.Rwalk, `walk ${wnames.join('/')}`)
    await call9p(bridge, { type: P9_TYPE.Tlopen, tag: tag++, fid, flags: 2 })
    return fid
  }
  const write = (fid, offset, data) => call9p(bridge, { type: P9_TYPE.Twrite, tag: tag++, fid, offset: BigInt(offset), data })
  const read = async fid => {
    let out = ''
    for (let offset = 0n; ; ) {
      const r = await call9p(bridge, { type: P9_TYPE.Tread, tag: tag++, fid, offset, count: 8192 })
      assert.equal(r.type, P9_TYPE.Rread)
      if (r.data.byteLength === 0) return out
      out += decodeUtf8(r.data)
      offset += BigInt(r.data.byteLength)
    }
  }
  const clunk = fid => call9p(bridge, { type: P9_TYPE.Tclunk, tag: tag++, fid })
  const rpc = async (path, request) => {
    const fid = await open(...path.split('/'))
    await write(fid, 0, utf8(JSON.stringify(request)))
    const answer = JSON.parse(await read(fid))
    await clunk(fid)
    return answer
  }
  return { open, write, read, clunk, rpc, sql: req => rpc('chronolog/db/query', req), exec: req => rpc('chronolog/db/exec', req) }
}

test('SQL from the guest: schema, writes, reads, params, transactions, errors that write nothing', async () => {
  const { app } = await createOsTestSession()
  const bridge = new Virtio9pVfsBridge({ app })
  try {
    const g = await guest(bridge)

    // The control tree lists the database files.
    const created = await g.exec({ sql: 'CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)' })
    assert.equal(created.ok, true, JSON.stringify(created))
    assert.match(created.opId, /^[0-9a-f]{64}$/u)
    assert.match(created.dbRoot, /^cas:sha256-/u)

    // One transaction of several statements, with parameters.
    const inserted = await g.exec({
      statements: [
        { sql: 'INSERT INTO tasks (id, title) VALUES (?, ?)', params: ['t1', 'boot linux'] },
        { sql: 'INSERT INTO tasks (id, title, done) VALUES (?, ?, ?)', params: ['t2', 'query sqlite', 1] },
        'INSERT INTO tasks (id, title) VALUES (\'t3\', \'ship it\')',
      ],
    })
    assert.equal(inserted.ok, true, JSON.stringify(inserted))

    const open = await g.sql({ sql: 'SELECT id, title FROM tasks WHERE done = ? ORDER BY id', params: [0] })
    assert.deepEqual(open, { ok: true, columns: ['id', 'title'], rows: [['t1', 'boot linux'], ['t3', 'ship it']] })

    // Errors carry a code and SQLite's message, and a failing write never becomes an operation.
    const before = app.revision.stateRoot
    const dup = await g.exec({ sql: 'INSERT INTO tasks (id, title) VALUES (?, ?)', params: ['t1', 'again'] })
    assert.equal(dup.ok, false)
    assert.equal(dup.code, 'sql:constraint_unique')
    assert.equal(dup.error, 'UNIQUE constraint failed: tasks.id')
    const missing = await g.exec({ sql: 'UPDATE nope SET x = 1' })
    assert.deepEqual(missing, { ok: false, code: 'sql:error', error: 'no such table: nope' })
    assert.equal(app.revision.stateRoot, before, 'rejected statements were dry-run only')

    // Transactions are atomic: the second statement fails, so the first does not land.
    const partial = await g.exec({ statements: ['INSERT INTO tasks (id, title) VALUES (\'t4\', \'half\')', 'INSERT INTO nope VALUES (1)'] })
    assert.equal(partial.ok, false)
    assert.deepEqual((await g.sql({ sql: 'SELECT COUNT(*) AS n FROM tasks' })).rows, [[3]])

    // Guarded writes: a precondition that fails names its own code.
    const guarded = await g.exec({
      sql: 'UPDATE tasks SET done = 1 WHERE id = ?',
      params: ['t1'],
      preconditions: [{ sql: 'SELECT done = 0 FROM tasks WHERE id = ?', params: ['t2'], code: 'already_done' }],
    })
    assert.equal(guarded.ok, false)
    assert.equal(guarded.code, 'already_done')

    // Reads are read-only and take one statement.
    assert.deepEqual(await g.sql({ sql: 'DELETE FROM tasks' }), { ok: false, code: 'sql:not_read_only', error: 'not a read-only statement: writes go through exec' })
    assert.equal((await g.sql({ sql: 'SELECT 1; SELECT 2' })).code, 'sql:one_statement')
    assert.equal((await g.sql({ sql: 'SELEKT 1' })).error, 'near "SELEKT": syntax error')

    // A dry run answers like a write but changes nothing.
    const dry = await g.exec({ sql: 'DELETE FROM tasks', dryRun: true })
    assert.equal(dry.ok, true)
    assert.equal(dry.opId, null)
    assert.deepEqual((await g.sql({ sql: 'SELECT COUNT(*) FROM tasks' })).rows, [[3]])

    // Bad requests and unknown databases.
    assert.equal((await g.sql({ sql: 'SELECT 1', db: 'other' })).code, 'db:no_database')
    assert.equal((await g.sql({ sql: 'SELECT 1', db: '../vfs' })).code, 'db:no_database')
    const fid = await g.open('chronolog', 'db', 'query')
    await g.write(fid, 0, utf8('not json'))
    assert.equal(JSON.parse(await g.read(fid)).code, 'INVALID_JSON')
    await g.clunk(fid)
  } finally {
    await app.close()
  }
})

test('control files: requests split across writes, fire-and-forget at close, answers per open file', async () => {
  const { app } = await createOsTestSession()
  const bridge = new Virtio9pVfsBridge({ app })
  try {
    const g = await guest(bridge)
    await g.exec({ sql: 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)' })

    // A 200 KiB request arrives as several msize-bounded writes at increasing offsets.
    const body = 'x'.repeat(200 * 1024)
    const bytes = utf8(JSON.stringify({ sql: 'INSERT INTO notes (body) VALUES (?)', params: [body] }))
    const fid = await g.open('chronolog', 'db', 'exec')
    for (let off = 0; off < bytes.byteLength; off += 60_000) {
      const w = await g.write(fid, off, bytes.subarray(off, Math.min(off + 60_000, bytes.byteLength)))
      assert.equal(w.type, P9_TYPE.Rwrite)
    }
    assert.equal(JSON.parse(await g.read(fid)).ok, true)
    // The answer stays readable; a new request at offset 0 replaces it.
    assert.equal(JSON.parse(await g.read(fid)).ok, true)
    await g.write(fid, 0, utf8(JSON.stringify({ sql: 'INSERT INTO notes (body) VALUES (?)', params: ['second'] })))
    assert.equal(JSON.parse(await g.read(fid)).ok, true)
    await g.clunk(fid)
    assert.deepEqual((await g.sql({ sql: 'SELECT length(body) FROM notes ORDER BY id' })).rows, [[body.length], [6]])

    // Written, closed, never read: it still runs (`echo '{...}' > /mnt/chronolog/db/exec`).
    const shot = await g.open('chronolog', 'db', 'exec')
    await g.write(shot, 0, utf8(JSON.stringify({ sql: 'INSERT INTO notes (body) VALUES (\'fire-and-forget\')' })))
    await g.clunk(shot)
    assert.deepEqual((await g.sql({ sql: 'SELECT COUNT(*) FROM notes WHERE body = ?', params: ['fire-and-forget'] })).rows, [[1]])

    // Two open files keep separate answers.
    const a = await g.open('chronolog', 'db', 'query')
    const b = await g.open('chronolog', 'db', 'query')
    await g.write(a, 0, utf8(JSON.stringify({ sql: 'SELECT \'a\'' })))
    await g.write(b, 0, utf8(JSON.stringify({ sql: 'SELECT \'b\'' })))
    assert.deepEqual(JSON.parse(await g.read(b)).rows, [['b']])
    assert.deepEqual(JSON.parse(await g.read(a)).rows, [['a']])

    // A pending request survives a checkpoint of the bridge.
    await g.write(a, 0, utf8(JSON.stringify({ sql: 'SELECT 42' })))
    const restored = new Virtio9pVfsBridge({ app })
    restored.restoreState(JSON.parse(JSON.stringify(bridge.exportState())))
    const r = await call9p(restored, { type: P9_TYPE.Tread, tag: 1, fid: a, offset: 0n, count: 4096 })
    assert.deepEqual(JSON.parse(decodeUtf8(r.data)).rows, [[42]])
  } finally {
    await app.close()
  }
})

test('db/sql: reads or writes by statement, text answers for the shell, answers start at the first read', async () => {
  const { app } = await createOsTestSession()
  const bridge = new Virtio9pVfsBridge({ app })
  try {
    const g = await guest(bridge)
    const shell = async request => {
      // A shell's `exec 3<>file`: write the request, then read on from where the write ended.
      const fid = await g.open('chronolog', 'db', 'sql')
      const bytes = utf8(JSON.stringify(request))
      await g.write(fid, 0, bytes)
      let out = ''
      for (let offset = bytes.byteLength; ; ) {
        const r = await call9p(bridge, { type: P9_TYPE.Tread, tag: 7, fid, offset: BigInt(offset), count: 7 })
        if (r.data.byteLength === 0) break
        out += decodeUtf8(r.data)
        offset += r.data.byteLength
      }
      await g.clunk(fid)
      return out
    }

    assert.match(await shell({ sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, score REAL)', format: 'table' }), /^ok op=[0-9a-f]{64} dbRoot=cas:sha256-[0-9a-f]+\n$/u)
    assert.match(await shell({ sql: 'INSERT INTO t VALUES (?, ?, ?), (?, ?, ?)', params: [1, 'ada', 9.5, 2, 'grace, "amazing"', null], format: 'table' }), /^ok op=/u)
    assert.equal(await shell({ sql: 'SELECT * FROM t ORDER BY id', format: 'table' }), [
      'ok rows=2',
      'id  name              score',
      '--  ----------------  -----',
      ' 1  ada                 9.5',
      ' 2  grace, "amazing"',
      '',
    ].join('\n'))
    assert.equal(await shell({ sql: 'SELECT * FROM t ORDER BY id', format: 'csv' }), 'ok rows=2\nid,name,score\n1,ada,9.5\n2,"grace, ""amazing""",\n')
    assert.equal(await shell({ sql: 'SELECT id, name FROM t WHERE id = 1', format: 'jsonl' }), 'ok rows=1\n{"id":1,"name":"ada"}\n')
    assert.equal(await shell({ sql: 'SELECT id, name FROM t WHERE id = 1', format: 'line' }), 'ok rows=1\n  id = 1\nname = ada\n')
    // A script (several statements) is one transaction; a WITH ... INSERT is found to be a write.
    assert.match(await shell({ sql: "INSERT INTO t (name) VALUES ('x');\nDELETE FROM t WHERE name = 'x';", format: 'table' }), /^ok op=/u)
    assert.match(await shell({ sql: "WITH n(v) AS (VALUES ('linus')) INSERT INTO t (name) SELECT v FROM n", format: 'table' }), /^ok op=/u)
    assert.equal(await shell({ sql: 'SELECT COUNT(*) AS n FROM t', format: 'tsv' }), 'ok rows=1\nn\n3\n')
    assert.match(await shell({ sql: 'INSERT INTO t VALUES (1, NULL, NULL)', format: 'table' }), /^error sql:constraint_[a-z]+\nUNIQUE constraint failed: t\.id\n$/u)
    assert.equal(await shell({ sql: 'SELECT 1', format: 'yaml' }), 'error sql:invalid\nunknown format yaml (table, json, jsonl, csv, tsv, line)\n')
    const dry = await sqlExec(app, { sql: 'DELETE FROM t', dryRun: true })
    assert.equal(await shell({ sql: 'DELETE FROM t', format: 'table', dryRun: true }), `ok op=dry-run dbRoot=${dry.dbRoot}\n`)
    // Without a format the answer is JSON, like query and exec.
    assert.deepEqual(await g.rpc('chronolog/db/sql', { sql: 'SELECT name FROM t WHERE id = 1' }), { ok: true, kind: 'rows', columns: ['name'], rows: [['ada']] })
    // A read-only machine still reads through db/sql.
    const ro = await guest(new Virtio9pVfsBridge({ app, db: { access: 'readonly' } }))
    assert.equal((await ro.rpc('chronolog/db/sql', { sql: 'SELECT COUNT(*) FROM t' })).ok, true)
    assert.equal((await ro.rpc('chronolog/db/sql', { sql: 'DELETE FROM t' })).code, 'db:read_only')
  } finally {
    await app.close()
  }
})

test('log reads see the guest\'s own unflushed file writes', async () => {
  const { app } = await createOsTestSession()
  const bridge = new Virtio9pVfsBridge({ app, batchWrites: true })
  try {
    const g = await guest(bridge)
    const dir = 200
    await call9p(bridge, { type: P9_TYPE.Twalk, tag: 900, fid: 1, newfid: dir, wnames: [] })
    await call9p(bridge, { type: P9_TYPE.Tlcreate, tag: 901, fid: dir, name: 'fresh.txt', mode: 0o644 })
    await g.write(dir, 0, utf8('hello'))
    assert.ok(bridge.dirtyCount > 0, 'the write is staged')

    const stat = await g.rpc('chronolog/log/query', { topic: 'vfs', query: { query: 'stat', arguments: { path: '/fresh.txt' } } })
    assert.equal(stat.ok, true)
    assert.equal(stat.value.size, 5)

    assert.equal((await g.rpc('chronolog/log/query', { topic: 'nope' })).code, 'UNKNOWN_TOPIC')
  } finally {
    await app.close()
  }
})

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

test('SQL access per machine: read-only and off', async () => {
  const { app } = await createOsTestSession()
  try {
    await sqlExec(app, { sql: 'CREATE TABLE t (x)' })
    const ro = await guest(new Virtio9pVfsBridge({ app, db: { access: 'readonly' } }))
    assert.equal((await ro.sql({ sql: 'SELECT COUNT(*) FROM t' })).ok, true)
    assert.deepEqual(await ro.exec({ sql: 'INSERT INTO t VALUES (1)' }), { ok: false, code: 'db:read_only', error: 'SQL is read-only for this machine' })
    const off = await guest(new Virtio9pVfsBridge({ app, db: { access: 'off' } }))
    assert.equal((await off.sql({ sql: 'SELECT 1' })).code, 'db:off')
    assert.throws(() => new Virtio9pVfsBridge({ app, db: { access: 'sometimes' } }), /P9_BRIDGE_BAD_DB_ACCESS/u)
  } finally {
    await app.close()
  }
})

test('host helpers: ensureSqlTopic binds a database into a log made without one', async () => {
  const sqliteDriver = await getSqliteDriver()
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'old-sandbox' })
  const genesis = await createLog(host, { creator: identity, domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs'], order: 'arrival' }] })
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const sandbox = new QuickJsSandbox({ sqliteDriver })
  const setup = new LogSession({ logId: genesis.logId, identity, host, domains: genesis.domains, modules: { cas, sandbox } })
  await setup.bootFromHost()
  await bindOsTopics(setup, cas, ['vfs'])
  sandbox.dispose()

  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0, sqliteDriver })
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

test('durable sandboxes: new ones have db, old vfs-only ones get it on reopen, rows persist', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { openDurableOsSession } = await import('../packages/sandbox/src/session.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'chronolog-sql-durable-'))
  try {
    const fresh = await openDurableOsSession({ dataDir: join(dir, 'new'), useSeedPool: false })
    await sqlExec(fresh.app, { sql: 'CREATE TABLE kv (k TEXT PRIMARY KEY, v)' })
    await sqlExec(fresh.app, { sql: 'INSERT INTO kv VALUES (?, ?)', params: ['a', 1] })
    await fresh.close()
    const again = await openDurableOsSession({ dataDir: join(dir, 'new'), useSeedPool: false })
    assert.deepEqual((await sqlQuery(again.app, { sql: 'SELECT * FROM kv' })).rows, [['a', 1]])
    await again.close()

    const legacy = await openDurableOsSession({ dataDir: join(dir, 'old'), useSeedPool: false, topics: ['vfs'] })
    await assert.rejects(sqlQuery(legacy.app, { sql: 'SELECT 1' }), { code: 'db:no_database' })
    await legacy.close()
    const upgraded = await openDurableOsSession({ dataDir: join(dir, 'old'), useSeedPool: false })
    await sqlExec(upgraded.app, { sql: 'CREATE TABLE t (x)' })
    assert.deepEqual((await sqlQuery(upgraded.app, { sql: 'SELECT COUNT(*) FROM t' })).rows, [[0]])
    await upgraded.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a control-file request that throws answers its error to the guest, not EIO', async () => {
  const { app } = await createOsTestSession()
  const errors = []
  const bridge = new Virtio9pVfsBridge({ app, onSpawnChild: async () => { throw Object.assign(new Error('no room for children'), { code: 'SPAWN_FULL' }) } })
  bridge.onError = e => errors.push(e.message)
  try {
    const answer = await (await guest(bridge)).rpc('chronolog/proc/spawn', { pid: 'c1' })
    assert.deepEqual(answer, { ok: false, code: 'SPAWN_FULL', error: 'no room for children' })
    assert.deepEqual(errors, ['no room for children'])
  } finally {
    await app.close()
  }
})
