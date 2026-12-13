//! The host's SQL helpers over a `chronolog/sql` topic (`vm/src/db.mjs`). A shared machine's
//! own `chronolog sql` is answered inside its run (`vm/src/machine-host/log-port.mjs`, `vm-derive`).

import assert from 'node:assert/strict'
import test from 'node:test'
import { QuickJsSandbox } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService, LogSession } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { decodeUtf8, utf8 } from '../packages/wasm-os/src/bytes.mjs'
import { bindOsTopics, ensureSqlTopic, osBuiltins, sqlErrorFrom, sqlExec, sqlQuery } from '../packages/vm/src/db.mjs'
import { createOsTestSession, quickSettlement } from './helpers.mjs'

test('SQL reads the rest of the log: topic state, topic queries and the topic list, in reads and writes', async () => {
  const { app } = await createOsTestSession()
  try {
    const sub = await app.submit({ updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { path: '/a.txt', text: 'hi', label: 'public' } } }] })
    await app.sync()
    assert.equal((await sub.materialized()).outcome, 'accepted')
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
  const genesis = await createLog(host, { settlement: quickSettlement(host), creator: identity, domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs'] }] })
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

test('persistent VFS and SQLite observations reconcile changes from independent real branches', async t => {
  const { observePaths, observeRows, reconcileSurface, diffSurface, planSurfaceChange, restoreSurface } =
    await import('../packages/wasm-os/src/persistent-surface.mjs')
  const { planOperations } = await import('../packages/wasm-os/src/operation.mjs')
  const { app, host, genesis, identity } = await createOsTestSession()
  t.after(() => app.close())
  const scope = app.logId
  const vfs = (path, text) => ({ topic: 'vfs', input: { command: 'writeFile', arguments: { path, text } } })
  const sql = (...queries) => ({ topic: 'db', input: { command: 'exec', arguments: {
    statements: queries.map(sql => ({ sql })) },
  } })
  async function commit(operationId, updates) {
    const op = await app.submit({ operationId, updates })
    await app.sync()
    assert.equal((await op.materialized()).outcome, 'accepted')
  }
  async function capture(source) {
    const [tree, db, rows] = await Promise.all([
      source.query('vfs', { query: 'tree', arguments: {} }),
      source.query('db', null),
      sqlQuery(source, { sql: 'SELECT repo, id, summary, done FROM tasks ORDER BY repo DESC, id DESC' }),
    ])
    return {
      paths: observePaths({ scope, resource: 'vfs', revision: tree.treeRoot, entries: tree.entries }),
      rows: observeRows({ scope, resource: 'db/tasks', revision: db.dbRoot, key: ['repo', 'id'], ...rows }),
    }
  }
  await commit('persistent-surfaces-base', [vfs('/left.txt', 'before left'), vfs('/right.txt', 'before right'), sql(
    'CREATE TABLE tasks (repo TEXT, id INTEGER, summary TEXT, done INTEGER, PRIMARY KEY(repo, id))',
    "INSERT INTO tasks VALUES ('a', 1, 'draft', 0)",
  )])
  const base = await capture(app)
  const branch = await app.branch({ domain: 'os', follow: false, scratchpad: true })
  t.after(() => branch.close())
  const draft = await branch.submit({ updates: [vfs('/left.txt', 'after left'), sql(
    "UPDATE tasks SET summary='review' WHERE repo='a' AND id=1",
    "INSERT INTO tasks VALUES ('b', 1, 'new', 0)",
  )] })
  assert.equal(draft.accepted, true)
  const mine = await capture(branch)
  await commit('persistent-surfaces-peer-edit', [vfs('/right.txt', 'after right'), sql("UPDATE tasks SET done=1 WHERE repo='a' AND id=1")])
  const theirs = await capture(app)
  const paths = reconcileSurface(base.paths, mine.paths, theirs.paths)
  const rows = reconcileSurface(base.rows, mine.rows, theirs.rows)
  assert.deepEqual(paths.conflicts, [])
  assert.deepEqual(rows.conflicts, [])
  assert.deepEqual(diffSurface(theirs.paths, paths.value).changes.map(c => c.key), ['/left.txt'])
  assert.deepEqual(Object.values(rows.value.entries), [['a', 1, 'review', 1], ['b', 1, 'new', 0]])
  assert.deepEqual(restoreSurface(JSON.parse(JSON.stringify(rows.value))), rows.value)
  const planned = await Promise.all([
    planSurfaceChange({ id: 'persistent-surfaces-vfs', before: theirs.paths, after: paths }),
    planSurfaceChange({ id: 'persistent-surfaces-sql', before: theirs.rows, after: rows }),
  ])
  assert.equal(planOperations(planned).length, 2)
  assert.equal(planned[0].basis.revision, theirs.paths.revision)
  assert.deepEqual(Object.keys(planned[1].reads).map(JSON.parse).map(fields => fields[2]), ['entry', 'entry', 'schema'])
  await assert.rejects(planSurfaceChange({ id: 'stale-reconciliation', before: base.rows, after: rows }), /basis changed/u)

  const badKeys = await sqlQuery(app, { sql: 'SELECT id, summary FROM tasks UNION ALL SELECT id, summary FROM tasks' })
  assert.throws(() => observeRows({ scope, key: 'id', ...badKeys }), /duplicate row key/u)
  const ambiguous = await sqlQuery(app, { sql: 'SELECT id AS item, id AS item FROM tasks' })
  assert.throws(() => observeRows({ scope, key: 'item', ...ambiguous }), /ambiguous row schema/u)
  const renamed = await sqlQuery(app, { sql: 'SELECT repo, id, summary AS label, done FROM tasks' })
  const schemaChange = observeRows({ ...theirs.rows, ...renamed })
  assert.ok(diffSurface(theirs.rows, schemaChange).schema)
  const conflict = reconcileSurface(base.rows, mine.rows, schemaChange)
  assert.equal(conflict.conflicts[0].kind, 'schema')
  assert.deepEqual(conflict.proposal, mine.rows)
  await assert.rejects(planSurfaceChange({ id: 'conflicted-schema', before: schemaChange, after: conflict }), /unresolved/u)
  const replica = await createOsTestSession({ host, genesis, identity })
  t.after(() => replica.app.close())
  assert.deepEqual(await capture(replica.app), theirs)
})

test('persistent text splices preserve independent edits and require explicit overlap resolution', async () => {
  const { observeText, observePaths, diffSurface, reconcileSurface, planSurfaceChange } =
    await import('../packages/wasm-os/src/persistent-surface.mjs')
  const { planOperations } = await import('../packages/wasm-os/src/operation.mjs')
  const text = (value, revision = null) => observeText({ scope: 'log', resource: '/note.txt', revision, text: value })
  const base = text('🦉 alpha\nbravo\ncharlie\nmango', 'v1')
  const mine = text('🦉 ALPHA\nbravo\ncharlie\nMANGO')
  const theirs = text('🦉 alpha\nBRAVO\ncharlie\nmango!', 'v2')
  assert.deepEqual(diffSurface(base, mine).changes, [{ start: 2, end: 7, text: 'ALPHA' }, { start: 22, end: 27, text: 'MANGO' }])
  const merged = reconcileSurface(base, mine, theirs)
  assert.deepEqual(merged.conflicts, [])
  assert.equal(merged.value.text, '🦉 ALPHA\nBRAVO\ncharlie\nMANGO!')
  const overlap = reconcileSurface(base, mine, text('🦉 omega\nbravo\ncharlie\nmango', 'v3'))
  assert.ok(overlap.conflicts.some(conflict => conflict.kind === 'text'))
  assert.equal(overlap.proposal.text, mine.text)
  await assert.rejects(planSurfaceChange({ id: 'unsafe-text', before: overlap.basis, after: overlap }), /unresolved/u)
  const conflict = reconcileSurface(text('xy'), text('x1y'), text('x2y'))
  assert.equal(conflict.conflicts[0].kind, 'text', 'different insertions at the same anchor must be preserved as conflict')
  const plan = await planSurfaceChange({ id: 'merge-note', before: theirs, after: merged })
  const other = await planSurfaceChange({ id: 'another-edit', before: theirs, after: text('different') })
  assert.throws(() => planOperations([plan, other]), /unordered access/u)

  const paths = entries => observePaths({ scope: 'log', entries })
  const tree = paths({ '/dir': { kind: 'dir' }, '/dir/old.txt': { kind: 'file', ref: 'a' } })
  const remove = paths({})
  const edit = paths({ ...tree.entries, '/dir/old.txt': { kind: 'file', ref: 'b' } })
  const treeConflict = reconcileSurface(tree, remove, edit)
  assert.equal(treeConflict.conflicts[0].kind, 'ancestor')
  assert.deepEqual(treeConflict.value.entries, edit.entries)
  const competing = await Promise.all([
    planSurfaceChange({ id: 'remove-directory', before: tree, after: remove }),
    planSurfaceChange({ id: 'edit-child', before: tree, after: edit }),
  ])
  assert.throws(() => planOperations(competing), /unordered access/u)
  assert.throws(() => paths([{ path: '/dir' }, { path: '/dir' }]), /ambiguous/u)
})
