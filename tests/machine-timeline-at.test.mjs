// SPDX-License-Identifier: MIT
// Time travel on a real session (Chronolog U-TT: `readViewAt`, `branch({ at })`). Tests here:
//   - a folder removed later is there at an earlier moment, and Restore brings it back from it
//   - a fork from a moment is that moment's machine exactly, then goes its own way
//   - a fresh replica reads the same moment the same (warm and cold reads agree)
//   - an unknown moment is refused by name
import test from 'node:test'
import assert from 'node:assert/strict'
import { diffMachines, machineMoments, openPast, restoreFromPast, restoreOperationId } from '../packages/wasm-os/src/timeline.mjs'
import { forkComputer } from '../packages/wasm-os/src/fork.mjs'
import { createOsTestSession } from './helpers.mjs'
import { present } from './present.mjs'

const vfs = (name, args) => ({ topic: 'vfs', input: { command: name, arguments: args } })
const b64 = text => Buffer.from(text).toString('base64')
const run = async (app, ...updates) => {
  const done = await (await app.submit({ updates })).materialized()
  assert.equal(done.outcome, 'accepted', done.rejectionCode)
}
const read = async (target, path) => (await target.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }))?.text ?? null
const root = target => target.query('vfs', { query: 'treeRoot', arguments: {} })
// What a drive holds, without when or by whom each entry was written (a restore writes it now)
const contents = async target => (await target.query('vfs', { query: 'tree', arguments: { path: '/' } })).entries
  .map(({ path, kind, mode, size = null, pageRoot = null, target: link = null }) => ({ path, kind, mode, size, pageRoot, link }))

async function rmRfProject(app) {
  await run(app, vfs('mkdir', { path: '/project/src', parents: true }))
  await run(app, vfs('writeFile', { path: '/project/README.md', base64: b64('# Project\n') }))
  await run(app, vfs('writeFile', { path: '/project/src/main.py', base64: b64('print("hi")\n') }))
  await run(app, vfs('delete', { path: '/project' }))
  const { moments } = await machineMoments(app)
  assert.equal(present(moments.at(-1)).label, 'Deleted /project')
  return { before: moments.at(-2), deleted: moments.at(-1) }
}

test('a folder removed later is there at an earlier moment, and Restore brings it back from it', async () => {
  const { app } = await createOsTestSession()
  const { before, deleted } = await rmRfProject(app)
  const past = await openPast(app, { factId: present(before).id })
  try {
    assert.equal(past.at.factId, present(before).id)
    // Nothing here needed a step run again, and nothing is private
    assert.deepEqual([past.at.pending, past.at.withheld], [[], []])
    assert.ok(Number.isSafeInteger(past.cost.reused) && Number.isSafeInteger(past.cost.folded))
    assert.equal(await read(past, '/project/src/main.py'), 'print("hi")\n')
    assert.equal(new TextDecoder().decode(present(await past.readFile('/project/README.md'))), '# Project\n')
    assert.equal(typeof /** @type {any} */ (past).submit, 'undefined', 'the past is read only') // the view type declares no `submit`
    const after = await openPast(app, { factId: present(deleted).id })
    assert.equal(await after.query('vfs', { query: 'stat', arguments: { path: '/project' } }), null)
    await after.release()
    const restored = await restoreFromPast(app, past, '/project', { operationId: await restoreOperationId(present(before).id, '/project') })
    assert.ok(restored.operation)
    assert.equal((await present(restored.operation.materialized)()).outcome, 'accepted')
    assert.equal(await read(app, '/project/src/main.py'), 'print("hi")\n')
    assert.deepEqual(await contents(app), await contents(past), 'the present drive is the earlier one again')
  } finally {
    await past.release()
  }
  await assert.rejects(past.query('vfs', { query: 'treeRoot' }), { code: 'TIME_TRAVEL_RELEASED' })
})

test('a fork from a moment is that moment\'s machine exactly, then goes its own way', async () => {
  const { app } = await createOsTestSession()
  const { before } = await rmRfProject(app)
  const past = await openPast(app, { factId: present(before).id })
  const fork = await forkComputer(app, { at: { factId: present(before).id } })
  try {
    assert.equal(await root(fork.branch), await root(past))
    assert.deepEqual(await diffMachines(past, fork.branch, { wmTopic: null }), { vfs: { added: [], modified: [], deleted: [] }, procs: [], windows: { opened: [], closed: [], changed: [] } })
    await fork.submit({ updates: [vfs('writeFile', { path: '/project/fork.txt', base64: b64('mine') })] })
    const diff = await diffMachines(past, fork.branch)
    assert.deepEqual(diff.vfs, { added: ['/project/fork.txt'], modified: [], deleted: [] })
    assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/project' } }), null, 'the present is untouched')
    // Later changes to the present do not reach a fork of the past
    await run(app, vfs('writeFile', { path: '/later.txt', base64: b64('later') }))
    assert.equal(await fork.branch.query('vfs', { query: 'stat', arguments: { path: '/later.txt' } }), null)
  } finally {
    await fork.discard()
    await past.release()
  }
})

test('a fresh replica reads the same moment the same, and an unknown moment is refused by name', async () => {
  const first = await createOsTestSession()
  const { before } = await rmRfProject(first.app)
  const warm = await openPast(first.app, { factId: present(before).id })
  // The writes reach the service when the first device syncs; the second replica reads them cold
  await first.app.sync()
  const second = await createOsTestSession({ host: first.host, genesis: first.genesis })
  const cold = await openPast(second.app, { factId: present(before).id })
  try {
    assert.equal(await root(cold), await root(warm))
    assert.equal(await read(cold, '/project/README.md'), '# Project\n')
  } finally {
    await warm.release()
    await cold.release()
  }
  await assert.rejects(openPast(first.app, { factId: '0'.repeat(64) }), { code: 'TIME_TRAVEL_UNKNOWN_FACT' })
})
