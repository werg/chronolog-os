//! The host's SQL helpers over a `chronolog/sql` topic (`wasm-os/src/sql.ts`).

import assert from 'node:assert/strict'
import test from 'node:test'
import { sqlExec, sqlQuery } from '../packages/wasm-os/src/sql.ts'
import type { OsApp } from '../packages/wasm-os/src/shapes.ts'
import type { LogSubmission } from '@chronolog/peer-session'
type LogSubmissionUpdate = LogSubmission['updates'][number]
import { createOsTestSession } from './helpers.ts'
import { present } from './present.ts'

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
    assert.deepEqual(topics.rows.map(r => r[0]), ['db', 'vfs'])
    await sqlExec(app, { statements: [{ sql: 'CREATE TABLE seen(size INTEGER)' }, { sql: `INSERT INTO seen SELECT json_extract(${stat}, '$.size')` }] })
    assert.deepEqual((await sqlQuery(app, { sql: 'SELECT size FROM seen', params: [] })).rows, [[2]])
  } finally {
    await app.close()
  }
})

test('persistent VFS and SQLite observations reconcile changes from independent real branches', async t => {
  const { observePaths, observeRows, reconcileSurface, diffSurface, planSurfaceChange, restoreSurface } =
    await import('../packages/wasm-os/src/persistent-surface.ts')
  const { planOperations } = await import('../packages/wasm-os/src/operation.ts')
  const { app, host, genesis, identity } = await createOsTestSession()
  t.after(() => app.close())
  const scope = app.logId
  const vfs = (path: string, text: string) => ({ topic: 'vfs', input: { command: 'writeFile', arguments: { path, text } } })
  const sql = (...queries: string[]) => ({ topic: 'db', input: { command: 'exec', arguments: {
    statements: queries.map(q => ({ sql: q })) },
  } })
  async function commit(operationId: string, updates: LogSubmissionUpdate[]) {
    const op = await app.submit({ operationId, updates })
    await app.sync()
    assert.equal((await op.materialized()).outcome, 'accepted')
  }
  async function capture(source: OsApp) {
    const [tree, db, rows] = await Promise.all([
      source.query('vfs', { query: 'tree', arguments: {} }) as Promise<{ treeRoot: string | null, entries: Parameters<typeof observePaths>[0]['entries'] }>,
      source.query('db', null) as Promise<{ dbRoot: string | null }>,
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
  assert.deepEqual(diffSurface(theirs.paths, paths.value).changes.map(c => (c as import('../packages/wasm-os/src/persistent-surface.ts').EntryChange).key), ['/left.txt'])
  assert.deepEqual(Object.values((rows.value as import('../packages/wasm-os/src/persistent-surface.ts').RowSurface).entries), [['a', 1, 'review', 1], ['b', 1, 'new', 0]])
  assert.deepEqual(restoreSurface(JSON.parse(JSON.stringify(rows.value))), rows.value)
  const planned = await Promise.all([
    planSurfaceChange({ id: 'persistent-surfaces-vfs', before: theirs.paths, after: paths }),
    planSurfaceChange({ id: 'persistent-surfaces-sql', before: theirs.rows, after: rows }),
  ])
  assert.equal(planOperations(planned).length, 2)
  assert.equal((planned[0].basis as { revision?: string | null }).revision, theirs.paths.revision) // an operation's basis is kind-specific
  assert.deepEqual(Object.keys(planned[1].reads).map(key => JSON.parse(key)).map(fields => fields[2]), ['entry', 'entry', 'schema'])
  await assert.rejects(planSurfaceChange({ id: 'stale-reconciliation', before: base.rows, after: rows }), /basis changed/u)

  const replica = await createOsTestSession({ host, genesis, identity })
  t.after(() => replica.app.close())
  assert.deepEqual(await capture(replica.app), theirs)
})

test('persistent text splices preserve independent edits and require explicit overlap resolution', async () => {
  const { observeText, observePaths, diffSurface, reconcileSurface, planSurfaceChange } =
    await import('../packages/wasm-os/src/persistent-surface.ts')
  const { planOperations } = await import('../packages/wasm-os/src/operation.ts')
  const text = (value: string, revision: string | null = null) => observeText({ scope: 'log', resource: '/note.txt', revision, text: value })
  const base = text('🦉 alpha\nbravo\ncharlie\nmango', 'v1')
  const mine = text('🦉 ALPHA\nbravo\ncharlie\nMANGO')
  const theirs = text('🦉 alpha\nBRAVO\ncharlie\nmango!', 'v2')
  assert.deepEqual(diffSurface(base, mine).changes, [{ start: 2, end: 7, text: 'ALPHA' }, { start: 22, end: 27, text: 'MANGO' }])
  const merged = reconcileSurface(base, mine, theirs)
  assert.deepEqual(merged.conflicts, [])
  assert.equal((merged.value as import('../packages/wasm-os/src/persistent-surface.ts').TextSurface).text, '🦉 ALPHA\nBRAVO\ncharlie\nMANGO!')
  const overlap = reconcileSurface(base, mine, text('🦉 omega\nbravo\ncharlie\nmango', 'v3'))
  assert.ok(overlap.conflicts.some(conflict => conflict.kind === 'text'))
  assert.equal((overlap.proposal as import('../packages/wasm-os/src/persistent-surface.ts').TextSurface).text, (mine as import('../packages/wasm-os/src/persistent-surface.ts').TextSurface).text)
  await assert.rejects(planSurfaceChange({ id: 'unsafe-text', before: overlap.basis, after: overlap }), /unresolved/u)
  const conflict = reconcileSurface(text('xy'), text('x1y'), text('x2y'))
  assert.equal(present(conflict.conflicts[0]).kind, 'text', 'different insertions at the same anchor must be preserved as conflict')
  const plan = await planSurfaceChange({ id: 'merge-note', before: theirs, after: merged })
  const other = await planSurfaceChange({ id: 'another-edit', before: theirs, after: text('different') })
  assert.throws(() => planOperations([plan, other]), /unordered access/u)

  const paths = (entries: Parameters<typeof observePaths>[0]['entries']) => observePaths({ scope: 'log', entries })
  const tree = paths({ '/dir': { kind: 'dir' }, '/dir/old.txt': { kind: 'file', ref: 'a' } })
  const remove = paths({})
  const edit = paths({ ...tree.entries, '/dir/old.txt': { kind: 'file', ref: 'b' } })
  const treeConflict = reconcileSurface(tree, remove, edit)
  assert.equal(present(treeConflict.conflicts[0]).kind, 'ancestor')
  assert.deepEqual((treeConflict.value as import('../packages/wasm-os/src/persistent-surface.ts').PathSurface).entries, (edit as import('../packages/wasm-os/src/persistent-surface.ts').PathSurface).entries)
  const competing = await Promise.all([
    planSurfaceChange({ id: 'remove-directory', before: tree, after: remove }),
    planSurfaceChange({ id: 'edit-child', before: tree, after: edit }),
  ])
  assert.throws(() => planOperations(competing), /unordered access/u)
  assert.throws(() => paths([{ path: '/dir' }, { path: '/dir' }]), /ambiguous/u)
})

test('SQL retains the simulation identity after an uncertain submission', async () => {
  const submitted: (string | undefined)[] = []
  const app = {
    async simulate({ operationId }: { operationId?: string }) { return { operationId: operationId ?? 'sim.db', outcomes: [{ outcome: 'accepted' }] } },
    async submit({ operationId }: { operationId?: string }) {
      submitted.push(operationId)
      if (submitted.length === 1) throw Error('reply lost')
      return { async materialized() { return { outcome: 'accepted', opId: 'original' } } }
    },
    async caughtUp() {},
    async query() { return { dbRoot: 'root' } },
  } as unknown as OsApp
  const sql = 'INSERT INTO seen VALUES (2)'
  await assert.rejects(sqlExec(app as unknown as import('@chronolog/peer-session').LogApplicationSession, { sql }), (e: Error & { operationId?: string, phase?: string }) => e.operationId === 'sim.db' && e.phase === 'submit')
  assert.deepEqual(await sqlExec(app as unknown as import('@chronolog/peer-session').LogApplicationSession, { sql, operationId: 'sim.db' }), { opId: 'original', dbRoot: 'root' })
  assert.deepEqual(submitted, ['sim.db', 'sim.db'])
})
