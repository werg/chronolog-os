// SPDX-License-Identifier: MIT
// What somebody types into a process, as drafts of a real log (process-input.ts), with a program that says what it got.
import assert from 'node:assert/strict'
import test from 'node:test'
import { putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { actUpdates, openProcessInput, withAct, type ProcessAct } from '../packages/wasm-os/src/process-input.ts'
import type { ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { openJobOs, signalProgram, TTY } from './job-helpers.ts'
import { present } from './present.ts'

const get = (pid: string) => ({ query: 'get', arguments: { pid } })

/** A program at a terminal that echoes. The input is told that it takes single keys, as an editor does: what is typed goes on at once. */
async function room(t: { after(run: () => unknown): void }) {
  const g = await openJobOs(t, async cas => ({ says: await putJobProgram(cas, await signalProgram({ raise: false })) }))
  await g.exec(['says'], 'p')
  let now = await g.proc('p')
  const input = openProcessInput({ app: g.app, pid: 'p', proc: () => now, shown: () => ({ ...now, tty: { ...TTY, raw: true, echo: false } }) })
  const until = async (what: string, holds: () => boolean) => {
    for (const end = Date.now() + 15_000; !holds(); await new Promise(resolve => setTimeout(resolve, 20))) {
      if (Date.now() > end) assert.fail(`${what}: ${JSON.stringify([input.open, input.refused, input.waiting, now.stdout])}`)
      now = await g.proc('p')
    }
  }
  const shown = async () => (await (await g.app.drafts.view()).query('procs', { query: 'get', arguments: { pid: 'p' } }) as ProcRecord).stdout
  return { ...g, input, until, shown, said: () => now.stdout }
}

test('acts of one draft: text goes on, the last of two sizes in a row counts, and a message replaces the one it names', () => {
  const said = (...acts: ProcessAct[]) => acts.reduce<ProcessAct[]>(withAct, [])
  assert.deepEqual(said({ kind: 'text', data: 'a' }, { kind: 'text', data: 'b' }, { kind: 'resize', cols: 1, rows: 1 }, { kind: 'resize', cols: 2, rows: 2 }, { kind: 'text', data: 'c' }),
    [{ kind: 'text', data: 'ab' }, { kind: 'resize', cols: 2, rows: 2 }, { kind: 'text', data: 'c' }])
  assert.deepEqual(said({ kind: 'message', data: 1, replaces: 'sort' }, { kind: 'message', data: 2 }, { kind: 'message', data: 3, replaces: 'sort' }),
    [{ kind: 'message', data: 2 }, { kind: 'message', data: 3, replaces: 'sort' }])
  assert.deepEqual(actUpdates('p', said({ kind: 'resize', cols: 2, rows: 2 }, { kind: 'text', data: 'c' }), 'procs', null).map(u => u.input.arguments),
    [{ pid: 'p', cols: 2, rows: 2, step: false }, { pid: 'p', kind: 'stdin', data: 'c', step: true, inputAfter: null }])
})

test('what is typed is shown before it is written, and is one write when it ends', { timeout: 60_000 }, async t => {
  const g = await room(t)
  g.input.act({ kind: 'text', data: 'hel' })
  g.input.act({ kind: 'text', data: 'lo' })
  assert.equal(await g.shown(), 'hello')
  assert.equal((await g.proc('p')).stdout, '')
  assert.deepEqual(g.input.open, [{ kind: 'text', data: 'hello' }])
  // By itself, once nobody types any more
  await g.until('written', () => g.said() !== '')
  assert.deepEqual([g.said(), g.input.open, g.input.refused, g.input.busy], ['hello', [], null, false])
})

test('who types on at once answers what they typed themselves: each lands, in their order', { timeout: 60_000 }, async t => {
  const g = await room(t)
  for (const data of ['one', '2', 'two', '3', 'three']) g.input.act({ kind: 'text', data }, { now: data.length === 1 })
  assert.equal(g.input.busy, true)
  await g.until('all written', () => /three/u.test(g.said()) && !g.input.busy)
  assert.deepEqual([g.said(), g.input.refused], ['one2two3three', null])
})

test('what somebody typed does not land once somebody else typed first, and is kept to be seen', { timeout: 60_000 }, async t => {
  const g = await room(t)
  g.input.act({ kind: 'text', data: 'mine' })
  await g.send('p', 'theirs')
  g.input.finish()
  await g.until('refused', () => g.input.refused !== null)
  assert.deepEqual(g.input.refused, { acts: [{ kind: 'text', data: 'mine' }], code: 'proc:input_moved' })
  assert.equal((await g.proc('p')).stdout, 'theirs')
  // Typing on answers what is there now
  g.input.act({ kind: 'text', data: 'again' }, { now: true })
  assert.equal(g.input.refused, null)
  await g.until('lands', () => /again/u.test(g.said()))
  // Where both may type into the same text, it lands behind the other's
  const both = openProcessInput({ app: g.app, pid: 'p', proc: () => null, together: () => true })
  both.act({ kind: 'text', data: 'mine' })
  await g.send('p', 'more')
  both.finish()
  await g.until('lands too', () => /more[^]*mine/u.test(g.said()))
  assert.equal(both.refused, null)
})

test('what is held or not shown by the terminal stays here until it is finished, and can be taken back', { timeout: 60_000 }, async t => {
  const g = await room(t), drafts = () => g.app.drafts.list().length
  g.input.act({ kind: 'text', data: 'held' }, { hold: true })
  assert.deepEqual([drafts(), g.input.open], [0, [{ kind: 'text', data: 'held' }]])
  g.input.discard()
  assert.deepEqual([g.input.open, g.input.busy], [[], false])
  const proc = { ...await g.proc('p'), tty: { ...TTY, echo: false, raw: false } }
  const secret = openProcessInput({ app: g.app, pid: 'p', proc: () => proc })
  secret.act({ kind: 'text', data: 'pass' })
  secret.act({ kind: 'text', data: 'phrase' })
  assert.equal(drafts(), 0)
  g.input.act({ kind: 'text', data: 'shown' })
  assert.equal(drafts(), 1)
  g.input.discard()
  assert.equal(drafts(), 0)
  assert.equal((await g.proc('p')).stdout, '')
  secret.finish()
  await g.until('sent', () => g.said() !== '')
  assert.equal(g.said(), 'passphrase')
})
