// SPDX-License-Identifier: MIT
// The machine's timeline: its moments, a folder brought back from an earlier machine, and the
// difference between two machines. The past here is a frozen local branch taken before the
// change, a real read-only machine; tests/machine-timeline-at.u-tt.mjs reads the same past with
// `readViewAt` (Chronolog U-TT; machine-timeline-at.test.mjs runs it on a real session).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MACHINE_TOPICS, describeMoment, diffMachines, machineMoments, openPast, planRestore, restoreFromPast, restoreOperationId, restoredName, supportsPageRoot,
} from '../packages/wasm-os/src/timeline.mjs'
import { forkComputer } from '../packages/wasm-os/src/fork.mjs'
import { createOsTestSession } from './helpers.mjs'
import { present } from './present.mjs'

const vfs = (name, args) => ({ topic: 'vfs', input: { command: name, arguments: args } })
const b64 = text => Buffer.from(text).toString('base64')
const settle = async op => {
  const done = await op.materialized()
  assert.equal(done.outcome, 'accepted', done.rejectionCode)
  return done
}
const run = (app, ...updates) => app.submit({ updates }).then(settle)
const read = async (target, path) => (await target.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }))?.text ?? null
const project = async app => {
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
  for (const m of moments) {
    assert.match(m.id, /^[0-9a-f]{64}$/u)
    assert.ok(Number.isFinite(m.atMs))
  }
  assert.ok(moments.every((m, i) => i === 0 || present(m.atMs) >= present(moments[i - 1].atMs)), 'oldest first')
  // Pages: two at a time reach the same moments
  const first = await machineMoments(app, { limit: 2 })
  assert.ok(first.next)
  assert.equal(first.moments.length, 2)
  assert.equal(first.more, true)
  const rest = await machineMoments(app, { cursor: first.next })
  assert.deepEqual([...first.moments, ...rest.moments].map(m => m.id), moments.map(m => m.id))
})

test('a moment says what a shell command, an input, a window step and a multi-file write did', () => {
  assert.deepEqual(describeMoment({ parts: [
    { topic: 'os/desktop', command: 'run', input: { command: { cmd: 'rm -rf ~/project', cwd: '/home/ada' } } },
    { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'os/desktop' } } },
    { topic: 'os/journals', command: 'record', input: { command: 'record', arguments: { stream: 'sh-1' } } },
  ] }), { label: 'Ran rm -rf ~/project', kind: 'shell', paths: [] })
  assert.deepEqual(describeMoment({ parts: [{ topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: { pid: 'sh-7', data: 'ls\n' } } }] }),
    { label: 'Input to sh-7', kind: 'input', paths: [] })
  assert.deepEqual(describeMoment({ parts: [
    { topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path: '/shared/.gui-a-0' } } },
    { topic: 'wm', command: 'saveGui', input: { command: 'saveGui', arguments: { id: 'gui-1', point: { label: 'Saved', action: { summary: 'Slide 9 left' } } } } },
  ] }).label, 'Wrote /shared/.gui-a-0')
  assert.equal(describeMoment({ parts: [{ topic: 'wm', command: 'saveGui', input: { command: 'saveGui', arguments: { point: { action: { summary: 'Slide 9 left' } } } } }] }).label, 'Slide 9 left')
  assert.deepEqual(describeMoment({ parts: [vfs('writeFile', { path: '/a' }), vfs('move', { path: '/b', to: '/c' })] }),
    { label: 'Changed 2 files', kind: 'files', paths: ['/a', '/b', '/c'] })
  assert.equal(describeMoment({ parts: [] }).label, 'A change')
  assert.deepEqual([...MACHINE_TOPICS], ['vfs', 'procs', 'wm', 'os/desktop', 'os/journals', 'db'])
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
    const [restored, twin] = await Promise.all([1, 2].map(() => restoreFromPast(app, past, '/project', { operationId })))
    await settle(restored.operation)
    await settle(twin.operation)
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
    await assert.rejects(restoreFromPast(app, past, '/project'), (/** @type {any} */ e) => e.code === 'RESTORE_CONFLICT' && e.paths.join() === '/project/README.md',
      'a path changed since then is not overwritten unless asked')
    assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/project/src' } }), null, 'nothing restored')
    await assert.rejects(restoreFromPast(app, past, '/elsewhere'), { code: 'RESTORE_NOT_FOUND' })
    await assert.rejects(restoreFromPast(app, past, '/'), { code: 'RESTORE_INVALID_PATH' })
    // Keep both: the old README lands beside the new one
    const kept = await restoreFromPast(app, past, '/project', { onConflict: 'keep-both', label: '14.03' })
    await settle(kept.operation)
    assert.deepEqual(kept.kept, ['/project/README (restored 14.03).md'])
    assert.equal(await read(app, '/project/README.md'), '# Rewritten\n')
    assert.equal(await read(app, '/project/README (restored 14.03).md'), '# Project\n')
    assert.equal(await read(app, '/project/src/main.py'), 'print("hi")\n')
    // Replace: written over the version this device saw
    const replaced = await restoreFromPast(app, past, '/project/README.md', { onConflict: 'replace' })
    await settle(replaced.operation)
    assert.deepEqual(replaced.replaced, ['/project/README.md'])
    assert.equal(await read(app, '/project/README.md'), '# Project\n')

    // Someone writes the folder's file between the plan and the operation: the whole restore is refused
    await run(app, vfs('delete', { path: '/project/src' }))
    const racing = Object.create(app, { submit: { value: async submission => {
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

test('kept-both names go before the extension and a folder renames everything beneath it', () => {
  assert.equal(restoredName('/a/notes.txt', '14:03'), '/a/notes (restored 14:03).txt')
  assert.equal(restoredName('/a/Makefile', '14:03'), '/a/Makefile (restored 14:03)')
  assert.equal(restoredName('/a/.bashrc', '14:03'), '/a/.bashrc (restored 14:03)')
  const past = new Map([['/p', { kind: 'dir' }], ['/p/a', { kind: 'file', size: 1, pageRoot: 'x' }], ['/q', { kind: 'dir' }]])
  const now = new Map([['/p', { kind: 'file', size: 1, pageRoot: 'y' }]])
  assert.deepEqual(planRestore(past, now, '/p'), { create: ['/p/a'], conflicts: ['/p'], same: [], found: true })
  assert.deepEqual(planRestore(past, now, '/pq').found, false)
})

test('looking at or forking from an earlier moment says plainly when a session cannot', async () => {
  // A session without Chronolog U-TT's readViewAt (the real one has it: machine-timeline-at.test.mjs)
  const app = { branch: async () => { throw Error('forked the present') } }
  await assert.rejects(openPast(/** @type {any} a partial fake */ (app), { factId: 'a'.repeat(64) }), { code: 'TIME_TRAVEL_UNAVAILABLE' })
  await assert.rejects(openPast(/** @type {any} a partial fake */ (app), /** @type {any} names no moment */ ({})), { code: 'TIME_TRAVEL_UNKNOWN_FACT' })
  await assert.rejects(forkComputer(/** @type {any} a partial fake */ (app), { at: { factId: 'a'.repeat(64) } }), { code: 'TIME_TRAVEL_UNAVAILABLE' })
})

test('a view of the past says what it could not show: steps it did not run, private domains, and whether the moment is final', async () => {
  // The session's LogMomentView (Chronolog U-TT): `at` and `cost` as readViewAt gives them
  let released = 0
  const at = { factId: 'f'.repeat(64), authorTimeMs: 1234, final: false,
    pending: [{ domain: 'os', factId: 'e'.repeat(64), reason: 'DERIVATION_AWAITING_ATTESTATION:d1' }],
    withheld: [{ domain: 'notes', access: 'now' }] }
  const app = { readViewAt: async target => ({ at, cost: { reused: 40, folded: 2 }, grants: {}, query: () => 'q', release: () => { released += 1 } }) }
  const past = await openPast(/** @type {any} a partial fake */ (app), { factId: at.factId })
  assert.deepEqual({ ...past.at }, { factId: at.factId, atMs: 1234, final: false, pending: at.pending, withheld: at.withheld })
  assert.deepEqual({ ...past.cost }, { reused: 40, folded: 2 })
  // A view that names none of them shows none, never a guess
  const plain = await openPast(/** @type {any} a partial fake */ ({ readViewAt: async () => ({ at: { factId: null, authorTimeMs: 5, final: true }, query: () => null }) }), { atMs: 5 })
  assert.deepEqual([plain.at.pending, plain.at.withheld, plain.at.final, { ...plain.cost }], [[], [], true, { reused: 0, folded: 0 }])
  await past.release(); await past.release()
  assert.equal(released, 1)
})

// A present that records each write's form, and answers the probe as a drive with or without
// writeFile { pageRoot } would (`pageRoot`), refusing by-reference writes with `refuse`
function recordingPresent(/** @type {{ pageRoot?: boolean, refuse?: string | null }} */ { pageRoot = true, refuse = null } = {}) {
  const sent = []
  const app = {
    query: async (topic, input) => (input?.query === 'tree' ? { entries: [] } : null),
    simulate: async (/** @type {{ updates?: any }} */ { updates }) => {
      const args = updates[0].input.arguments
      const rejected = pageRoot && args.pageRoot !== undefined && args.base64 !== undefined
      return { outcomes: [{ topic: 'vfs', command: 'writeFile', outcome: rejected ? 'rejected' : 'accepted', reason: rejected ? 'vfs:invalid_ref' : null, fuel: 0 }], states: {} }
    },
    submit: async (/** @type {{ operationId?: any, updates?: any }} */ { operationId, updates }) => {
      const files = updates.filter(u => u.input.command === 'writeFile').map(u => u.input.arguments)
      sent.push({ operationId, forms: files.map(a => (a.pageRoot !== undefined ? 'pages' : 'bytes')), files })
      const byRef = files.some(a => a.pageRoot !== undefined)
      const rejectionCode = byRef && refuse ? refuse : null
      return { operationId, materialized: async () => (rejectionCode ? { outcome: 'rejected', rejectionCode } : { outcome: 'accepted' }) }
    },
  }
  return { app, sent }
}
const pastWith = files => ({
  at: { factId: 'f'.repeat(64) },
  query: async (topic, input) => {
    if (input?.query === 'tree') return { entries: [{ path: '/p', kind: 'dir' }, ...files.map(([path, text, pageRoot]) => ({ path, kind: 'file', size: text.length, ...(pageRoot ? { pageRoot } : {}) }))] }
    if (input?.query === 'stat') { const f = files.find(([path]) => path === input.arguments.path); return f ? { path: f[0], kind: 'file', size: f[1].length, ...(f[2] ? { pageRoot: f[2] } : {}) } : null }
    if (input?.query === 'readRange') {
      const f = files.find(([path]) => path === input.arguments.path)
      return f ? { base64: b64(f[1]), size: f[1].length, offset: 0, length: f[1].length, pageRoot: f[2] ?? null } : null
    }
    return null
  },
})

test('a restore from the past sends each file\'s pages, not its bytes, when the drive can take them', async () => {
  const root = 'a'.repeat(64)
  const { app, sent } = recordingPresent()
  const done = await restoreFromPast(/** @type {any} a partial fake */ (app), pastWith([['/p/a.txt', 'hello', root], ['/p/b.txt', 'no pages', null]]), '/p', { operationId: 'restore.1' })
  assert.ok(done.operation)
  assert.equal((await present(done.operation.materialized)()).outcome, 'accepted')
  assert.equal(done.form, 'pages')
  assert.deepEqual(sent.map(s => s.forms), [['pages', 'bytes']], 'a file whose stat names its pages sends them; one without sends its bytes')
  assert.deepEqual(sent[0].files[0], { path: '/p/a.txt', pageRoot: root, expectedVersion: 0, onConflict: 'reject' })
  assert.equal(done.operation.operationId, 'restore.1', 'the operation is the session\'s own')
})

test('a restore sends bytes to a drive without copies by reference, and again with bytes when pages of another size are refused', async () => {
  const root = 'a'.repeat(64)
  const old = recordingPresent({ pageRoot: false })
  const before = await restoreFromPast(/** @type {any} a partial fake */ (old.app), pastWith([['/p/a.txt', 'hello', root]]), '/p')
  assert.ok(before.operation)
  await present(before.operation.materialized)()
  assert.deepEqual([before.form, old.sent.map(s => s.forms)], ['bytes', [['bytes']]], 'an older drive never gets pageRoot alone (it would write an empty file)')
  // Nearest refused: the drive refuses the pages' size, and the bytes go under their own id
  const sized = recordingPresent({ refuse: 'vfs:page_size_mismatch' })
  const retried = await restoreFromPast(/** @type {any} a partial fake */ (sized.app), pastWith([['/p/a.txt', 'hello', root]]), '/p', { operationId: 'restore.2' })
  assert.ok(retried.operation)
  assert.equal((await present(retried.operation.materialized)()).outcome, 'accepted', 'the bytes are sent when the pages are refused')
  assert.deepEqual(sized.sent.map(s => [s.operationId, s.forms]), [['restore.2', ['pages']], ['restore.2.bytes', ['bytes']]])
  assert.equal(retried.form, 'bytes')
  assert.equal(new TextDecoder().decode(Buffer.from(sized.sent[1].files[0].base64, 'base64')), 'hello')
  // Any other refusal is the answer: nothing is sent again
  const other = recordingPresent({ refuse: 'vfs:version_conflict' })
  const conflict = await restoreFromPast(/** @type {any} a partial fake */ (other.app), pastWith([['/p/a.txt', 'hello', root]]), '/p')
  assert.ok(conflict.operation)
  assert.equal((await present(conflict.operation.materialized)()).rejectionCode, 'vfs:version_conflict')
  assert.equal(other.sent.length, 1)
  // Not a view of the past (a fork): bytes, since its pages may be on this device only
  const fork = recordingPresent()
  const { at: _at, ...forked } = pastWith([['/p/a.txt', 'hello', root]])
  assert.equal((await restoreFromPast(/** @type {any} a partial fake */ (fork.app), forked, '/p')).form, 'bytes', 'a fork\'s pages may be on this device only')
})

test('this Chronolog\'s drive is asked, not assumed: an older one gets bytes and the files keep their contents', async () => {
  const { app } = await createOsTestSession()
  await project(app)
  const past = await app.branch({ domain: 'os', follow: false })
  try {
    await run(app, vfs('delete', { path: '/project' }))
    const restored = await restoreFromPast(app, past, '/project', { byReference: true })
    await settle(restored.operation)
    const entry = await app.query('vfs', { query: 'stat', arguments: { path: '/project/README.md' } })
    const ref = await supportsPageRoot(app, 'vfs', undefined, { to: '/probe.txt', entry, guard: { expectedVersion: 0, onConflict: 'reject' } })
    assert.equal(restored.form, ref ? 'pages' : 'bytes')
    assert.equal(await read(app, '/project/README.md'), '# Project\n', 'never an empty file')
    assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/probe.txt' } }), null, 'asking writes nothing')
  } finally {
    await past.close?.()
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
  const machine = (windows, procs) => ({ query: async (topic, input) => topic === 'wm' ? { windows } : topic === 'procs' ? procs : input.query === 'treeRoot' ? 'cas:sha256-' + '0'.repeat(64) : { entries: [] } })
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

test('machine diffs distinguish unbound topics from unreadable processes and windows', async () => {
  const failure = new Error('read interrupted')
  const machine = failed => ({ async query(topic) {
    if (topic === 'vfs') return 'same-root'
    if (topic === failed) throw failure
    throw new Error('UNKNOWN_TOPIC:' + topic)
  } })
  const diff = failed => diffMachines(machine(null), machine(failed), { wmTopic: 'wm' })
  assert.deepEqual((await diff(null)).procs, [])
  for (const topic of ['wm', 'procs']) await assert.rejects(diff(topic), error => error === failure)
})
