// SPDX-License-Identifier: MIT
// The machine's timeline: its moments, a folder brought back from an earlier machine, and the
// difference between two machines. The past here is a frozen local branch taken before the
// change, a real read-only machine; tests/machine-timeline-at.u-tt.mjs reads the same past with
// `readViewAt` (Chronolog U-TT; machine-timeline-at.test.ts runs it on a real session).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  diffMachines, machineMoments, restoreFromPast, restoreOperationId,
} from '../packages/wasm-os/src/timeline.ts'
import { forkComputer } from '../packages/wasm-os/src/fork.ts'
import { createOsTestSession } from './helpers.ts'
import { present } from './present.ts'

type Session = import('../packages/wasm-os/src/shapes.ts').Session
type TopicReader = import('../packages/wasm-os/src/shapes.ts').TopicReader

const vfs = (name: string, args: Record<string, unknown>) => ({ topic: 'vfs', input: { command: name, arguments: args } })
const b64 = (text: string) => Buffer.from(text).toString('base64')
const settle = async (op: import('../packages/wasm-os/src/shapes.ts').Submitted) => {
  const done = await present(op.materialized)()
  assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined)
  return done
}
const run = (app: Session, ...updates: import('../packages/wasm-os/src/shapes.ts').LogTopicUpdate[]) => app.submit({ updates }).then(settle)
const read = async (target: TopicReader, path: string) => (await target.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }) as { text?: string } | null)?.text ?? null
const project = async (app: Session) => {
  await run(app, vfs('mkdir', { path: '/project/src', parents: true }))
  await run(app, vfs('writeFile', { path: '/project/README.md', base64: b64('# Project\n') }))
  await run(app, vfs('writeFile', { path: '/project/src/main.py', base64: b64('print("hi")\n') }))
}

test('the machine lists each accepted change as a moment with a plain label, oldest first', async () => {
  const { app } = await createOsTestSession()
  await project(app)
  await run(app, vfs('delete', { path: '/project' }))
  // A refused write changed nothing and is no moment
  const refused = await (await app.submit({ updates: [vfs('writeFile', { path: '/nope.txt', base64: b64('x'), expectedVersion: 7, onConflict: 'reject' })] })).materialized()
  assert.equal(refused.outcome, 'rejected')
  const { moments, more } = await machineMoments(app)
  assert.equal(more, false)
  assert.deepEqual(moments.map(m => m.label), [
    'Made folder /project/src', 'Wrote /project/README.md', 'Wrote /project/src/main.py', 'Deleted /project',
  ], 'a refused command is no moment')
  assert.deepEqual(moments.map(m => m.kind), ['files', 'files', 'files', 'files'])
  assert.deepEqual(present(moments.at(-1)).paths, ['/project'])
  assert.ok(moments.every((m, i) => i === 0 || present(m.atMs) >= present(present(moments[i - 1]).atMs)), 'oldest first')
  // Pages: two at a time reach the same moments
  const first = await machineMoments(app, { limit: 2 })
  assert.ok(first.next)
  assert.equal(first.moments.length, 2)
  assert.equal(first.more, true)
  const rest = await machineMoments(app, { cursor: first.next })
  assert.deepEqual([...first.moments, ...rest.moments].map(m => m.id), moments.map(m => m.id))
})

test('a deleted folder comes back from an earlier machine byte for byte, once, and only that folder', async () => {
  const { app } = await createOsTestSession()
  await project(app)
  await run(app, vfs('writeFile', { path: '/other.txt', base64: b64('other\n') }))
  const past = await app.branch({ domain: 'os', follow: false })
  try {
    await run(app, vfs('delete', { path: '/project' }))
    await run(app, vfs('delete', { path: '/other.txt' }))
    await run(app, vfs('writeFile', { path: '/notes.txt', base64: b64('after\n') }))
    assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/project' } }), null)
    const operationId = await restoreOperationId('f'.repeat(64), '/project')
    assert.equal(operationId, await restoreOperationId('f'.repeat(64), '/project'), 'stable across retries')
    assert.notEqual(operationId, await restoreOperationId('f'.repeat(64), '/project', 'replace'))
    const before = (await machineMoments(app)).moments.length
    // Two tabs (or a retry) restore at once with the one operation id: it happens once
    const [restoredRaw, twinRaw] = await Promise.all([1, 2].map(() => restoreFromPast(app, past, '/project', { operationId })))
    const restored = present(restoredRaw), twin = present(twinRaw)
    await settle(present(restored.operation))
    await settle(present(twin.operation))
    assert.deepEqual(twin.created, restored.created)
    assert.deepEqual(restored.created, ['/project', '/project/README.md', '/project/src', '/project/src/main.py'], 'only the chosen folder is restored')
    assert.deepEqual([restored.replaced, restored.kept], [[], []])
    assert.equal(await read(app, '/project/README.md'), '# Project\n')
    assert.equal(await read(app, '/project/src/main.py'), 'print("hi")\n')
    assert.equal((await app.query('vfs', { query: 'stat', arguments: { path: '/project/README.md' } })).version, 1)
    assert.equal((await machineMoments(app)).moments.length, before + 1, 'one restore moment')
    // Outside the folder the present stays as it is
    assert.equal(await read(app, '/notes.txt'), 'after\n')
    assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/other.txt' } }), null, 'only the chosen folder is restored')
    // Restoring what is already there has nothing to do
    const noop = await restoreFromPast(app, past, '/project')
    assert.equal(noop.operation, null)
    assert.equal(noop.same.length, 4)
  } finally {
    await past.close()
  }
})

test('a restore never overwrites what changed since unless asked, and a change in between refuses it whole', async () => {
  const { app } = await createOsTestSession()
  await project(app)
  const past = await app.branch({ domain: 'os', follow: false })
  try {
    await run(app, vfs('delete', { path: '/project/src' }))
    await run(app, vfs('writeFile', { path: '/project/README.md', base64: b64('# Rewritten\n') }))
    // Refused: README.md holds something else now
    await assert.rejects(restoreFromPast(app, past, '/project'), (e: unknown) => {
      const err = e as { code?: string, paths?: string[] }
      return err.code === 'RESTORE_CONFLICT' && err.paths?.join() === '/project/README.md'
    },
      'a path changed since then is not overwritten unless asked')
    assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/project/src' } }), null, 'nothing restored')
    await assert.rejects(restoreFromPast(app, past, '/elsewhere'), { code: 'RESTORE_NOT_FOUND' })
    await assert.rejects(restoreFromPast(app, past, '/'), { code: 'RESTORE_INVALID_PATH' })
    // Keep both: the old README lands beside the new one
    const kept = await restoreFromPast(app, past, '/project', { onConflict: 'keep-both', label: '14.03' })
    await settle(present(kept.operation))
    assert.deepEqual(kept.kept, ['/project/README (restored 14.03).md'])
    assert.equal(await read(app, '/project/README.md'), '# Rewritten\n')
    assert.equal(await read(app, '/project/README (restored 14.03).md'), '# Project\n')
    assert.equal(await read(app, '/project/src/main.py'), 'print("hi")\n')
    // Replace: written over the version this device saw
    const replaced = await restoreFromPast(app, past, '/project/README.md', { onConflict: 'replace' })
    await settle(present(replaced.operation))
    assert.deepEqual(replaced.replaced, ['/project/README.md'])
    assert.equal(await read(app, '/project/README.md'), '# Project\n')

    // Someone writes the folder's file between the plan and the operation: the whole restore is refused
    await run(app, vfs('delete', { path: '/project/src' }))
    const racing = Object.create(app, { submit: { value: async (submission: Parameters<Session['submit']>[0]) => {
      await run(app, vfs('mkdir', { path: '/project/src', parents: true }), vfs('writeFile', { path: '/project/src/main.py', base64: b64('print("theirs")\n') }))
      return app.submit(submission)
    } } })
    const raced = await restoreFromPast(racing, past, '/project/src')
    assert.ok(raced.operation)
    assert.ok(raced.operation)
    assert.ok(raced.operation.materialized)
    const outcome = await present(raced.operation.materialized)()
    assert.equal(outcome.outcome, 'rejected', 'a write made between the plan and the restore stands')
    assert.equal(await read(app, '/project/src/main.py'), 'print("theirs")\n', 'their write stands')
  } finally {
    await past.close()
  }
})

test('two machines differ in files, processes and windows, and a machine does not differ from itself', async () => {
  const { app } = await createOsTestSession()
  await project(app)
  const fork = await forkComputer(app, { follow: false })
  try {
    await fork.submit({ updates: [vfs('writeFile', { path: '/project/new.txt', base64: b64('new') })] })
    await fork.submit({ updates: [vfs('writeFile', { path: '/project/README.md', base64: b64('# Changed\n') })] })
    await fork.submit({ updates: [vfs('delete', { path: '/project/src' })] })
    const diff = await diffMachines(app, fork.branch)
    assert.deepEqual(diff.vfs, { added: ['/project/new.txt'], modified: ['/project/README.md'], deleted: ['/project/src', '/project/src/main.py'] })
    assert.deepEqual(diff.procs, [])
    assert.deepEqual(await fork.diff(), { vfs: diff.vfs, procs: [] }, 'a fork diff is the same comparison')
    const none = await diffMachines(app, app)
    assert.deepEqual(none.vfs, { added: [], modified: [], deleted: [] })
  } finally {
    await fork.discard()
  }
  // Windows and processes, from any two machines that answer the queries
  const machine = (windows: Record<string, unknown>, procs: unknown[]) => ({ query: async (topic: string, input?: { query?: string }) => topic === 'wm' ? { windows } : topic === 'procs' ? procs : input?.query === 'treeRoot' ? 'cas:sha256-' + '0'.repeat(64) : { entries: [] } })
  const left = machine({ a: { title: 'A', points: [{ id: 1 }] }, b: { title: 'B' }, c: { title: 'C', pid: 'p1' } },
    [{ pid: 'p1', status: 'waiting', step: 3, checkpointRoot: 'r3' }, { pid: 'p2', status: 'waiting', step: 1 }])
  const right = machine({ a: { title: 'A', points: [{ id: 1 }, { id: 2 }] }, c: { title: 'C', pid: 'p1' }, d: { title: 'D' } },
    [{ pid: 'p1', status: 'waiting', step: 4, checkpointRoot: 'r4' }, { pid: 'p3', status: 'running', step: 0 }])
  const diff = await diffMachines(left, right, { wmTopic: 'wm' })
  assert.deepEqual(diff.windows, { opened: ['d'], closed: ['b'], changed: ['a'] })
  assert.deepEqual(diff.procs, [
    { pid: 'p1', before: 'waiting', after: 'waiting', step: 4 },
    { pid: 'p2', before: 'waiting', after: null, step: null },
    { pid: 'p3', before: null, after: 'running', step: 0 },
  ])
  assert.deepEqual(diff.vfs, { added: [], modified: [], deleted: [] }, 'one root on both sides: no walk')
})
