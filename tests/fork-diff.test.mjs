// SPDX-License-Identifier: MIT
// A fork's diff reads each drive's index once instead of walking it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { snapshotVfsEntries } from '../packages/wasm-os/src/fork.mjs'
import { createOsTestSession } from './helpers.mjs'

test('a fork diff reads each drive with one tree query and sees what a full walk sees', async () => {
  const { app } = await createOsTestSession()
  const write = args => app.submit({ updates: [{ topic: 'vfs', input: { command: 'writeFile', arguments: { ...args, base64: Buffer.from(args.text).toString('base64'), text: undefined } } }] }).then(s => s.finalized())
  await app.submit({ updates: [{ topic: 'vfs', input: { command: 'mkdir', arguments: { path: '/work/deep', parents: true } } }] }).then(s => s.finalized())
  await write({ path: '/work/a.txt', text: 'alpha\n' })
  await write({ path: '/work/deep/b.txt', text: 'beta beta\n' })
  await write({ path: '/top.txt', text: 'top\n' })
  const queries = []
  const counted = { query: (topic, input) => { queries.push(input.query); return app.query(topic, input) } }
  const walked = { query: (topic, input) => input.query === 'tree' ? Promise.reject(Error('no tree')) : app.query(topic, input) }
  const fromTree = await snapshotVfsEntries(counted, 'vfs')
  assert.deepEqual(queries, ['tree'], 'one query for the whole drive')
  const fromWalk = await snapshotVfsEntries(walked, 'vfs')
  assert.deepEqual([...fromTree.keys()].sort(), ['/top.txt', '/work', '/work/a.txt', '/work/deep', '/work/deep/b.txt'])
  assert.deepEqual(new Map([...fromTree].sort()), new Map([...fromWalk].sort()), 'the same entries as a walk')
  assert.equal(/** @type {{ size: number }} a file */ (fromTree.get('/work/deep/b.txt')).size, 10)
})
