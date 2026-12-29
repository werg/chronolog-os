// SPDX-License-Identifier: MIT
// What somebody types into a process, as drafts of a real log (process-input.ts), with a program that says what it got.
import assert from 'node:assert/strict'
import test from 'node:test'
import { putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { actUpdates, openProcessInput, withAct, writtenAtOnce, type ProcessAct } from '../packages/wasm-os/src/process-input.ts'
import type { ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { connectLogApplication, serveLogApplication } from '@chronolog/peer-session/log-service'
import { openJobOs, signalProgram, TTY } from './job-helpers.ts'

const get = (pid: string) => ({ query: 'get', arguments: { pid } })

/** A program at a terminal that echoes. The input is told that it takes single keys, as an editor does: what is typed goes on at once. */
async function room(t: { after(run: () => unknown): void }) {
  const g = await openJobOs(t, async cas => ({ says: await putJobProgram(cas, await signalProgram({ raise: false })) }))
  await g.exec(['says'], 'p')
  let now = await g.proc('p')
  // As a page has it: its session is in a worker
  const { port1, port2 } = new MessageChannel(), stop = serveLogApplication(g.app, port1, { access: 'write' }), app = await connectLogApplication(port2)
  t.after(() => { app.close(); stop(); port1.close(); port2.close() })
  const input = openProcessInput({ app, pid: 'p', proc: () => now, shown: () => ({ ...now, tty: { ...TTY, raw: true, echo: false } }) })
  const until = async (what: string, holds: () => boolean) => {
    for (const end = Date.now() + 15_000; !holds(); await new Promise(resolve => setTimeout(resolve, 20))) {
      if (Date.now() > end) assert.fail(`${what}: ${JSON.stringify([input.open, input.refused, input.waiting, now.stdout])}`)
      now = await g.proc('p')
    }
  }
  const shown = async () => (await app.drafts.query('procs', { query: 'get', arguments: { pid: 'p' } }) as ProcRecord).stdout
  return { ...g, app, input, until, shown, said: () => now.stdout }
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

test('a size written before or after what somebody types is no input of theirs', { timeout: 60_000 }, async t => {
  const g = await room(t)
  // A window that has just opened says its size, then somebody types at once
  g.input.act({ kind: 'resize', cols: 100, rows: 30 }, { now: true })
  g.input.act({ kind: 'text', data: 'one' }, { now: true })
  await g.until('typed after a size', () => !g.input.busy && (g.said() === 'one' || g.input.refused !== null))
  // And one that changes while they type goes with what was typed before it
  g.input.act({ kind: 'text', data: 'two' })
  g.input.act({ kind: 'resize', cols: 90, rows: 30 }, { now: true })
  g.input.act({ kind: 'text', data: 'three' }, { now: true })
  await g.until('typed after both', () => !g.input.busy && (g.said() === 'onetwothree' || g.input.refused !== null))
  assert.deepEqual([g.said(), g.input.refused], ['onetwothree', null])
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

test('a checked answer goes as a draft too, and lands only on the process it was read from', { timeout: 60_000 }, async t => {
  const g = await room(t), answer = (data: string) => ({ kind: 'steps' as const, steps: [{ data, expect: { status: 'stdin' as const } }] })
  g.input.act(answer('yes'), { now: true })
  await g.until('answered', () => g.said() === 'yes' || g.input.refused !== null)
  assert.deepEqual([g.input.refused, g.said()], [null, 'yes'])
  // Read before somebody else typed: the program has moved on
  const read = await g.proc('p')
  await g.send('p', 'theirs')
  const late = openProcessInput({ app: g.app, pid: 'p', proc: () => read })
  late.act(answer('no'), { now: true })
  await g.until('refused', () => late.refused !== null)
  assert.equal(late.refused?.code, 'proc:state_moved')
  assert.equal((await g.proc('p')).stdout, 'yestheirs')
})

test('what is held or not shown by the terminal stays here until it is finished, and can be taken back', { timeout: 60_000 }, async t => {
  const g = await room(t), drafts = () => g.app.drafts.list().then(all => all.length)
  g.input.act({ kind: 'text', data: 'held' }, { hold: true })
  assert.deepEqual([await drafts(), g.input.open], [0, [{ kind: 'text', data: 'held' }]])
  g.input.discard()
  assert.deepEqual([g.input.open, g.input.busy], [[], false])
  const proc = { ...await g.proc('p'), tty: { ...TTY, echo: false, raw: false } }
  const secret = openProcessInput({ app: g.app, pid: 'p', proc: () => proc })
  secret.act({ kind: 'text', data: 'pass' })
  secret.act({ kind: 'text', data: 'phrase' })
  assert.equal(await drafts(), 0)
  g.input.act({ kind: 'text', data: 'shown' })
  assert.equal(await drafts(), 1)
  g.input.discard()
  assert.equal(await drafts(), 0)
  assert.equal((await g.proc('p')).stdout, '')
  secret.finish()
  await g.until('sent', () => g.said() !== '')
  assert.equal(g.said(), 'passphrase')
})

test('nothing is lost where a draft ends by itself while somebody types on', { timeout: 60_000 }, async t => {
  const g = await room(t)
  let all = ''
  for (const end = Date.now() + 6_500; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 7))) {
    const key = String.fromCharCode(97 + all.length % 26)
    all += key
    g.input.act({ kind: 'text', data: key })
  }
  await g.until('all written', () => !g.input.busy && g.said().replaceAll('got ', '').length === all.length)
  assert.equal(g.said().replaceAll('got ', ''), all)
  assert.equal(g.input.refused, null)
})

test('what came too late for a draft that ended where the log is goes into the next one, in its order', async () => {
  const wrote: string[] = [], ends: (() => void)[] = []
  const text = (updates: readonly { readonly input: unknown }[]) => updates.map(u => (u.input as { arguments: { data: string } }).arguments.data).join('')
  const input = openProcessInput({
    pid: 'p', proc: () => null, together: () => true,
    app: {
      draft({ updates }) {
        let says = text(updates), over = false, settle = () => {}
        const ended = new Promise<{ operationId: string, commandIds: string[], materialized(): Promise<{ outcome: string }>, finalized(): Promise<{ outcome: string }> }>(resolve => {
          const done = () => Promise.resolve({ outcome: 'accepted' })
          settle = () => { if (over) return; over = true; wrote.push(says); resolve({ operationId: 'o', commandIds: [], materialized: done, finalized: done }) }
        })
        ends.push(settle)
        return {
          operationId: 'o', ended, end: () => { settle(); return ended }, drop() {},
          // Its answer takes a while
          amend: async next => { const holds = !over; if (holds) says = text(next.updates); await new Promise(resolve => setTimeout(resolve, 5)); return holds },
        }
      },
    },
  })
  const settled = () => new Promise(resolve => setTimeout(resolve, 20))
  for (const data of ['a', 'b']) input.act({ kind: 'text', data })
  await settled()
  ends[0]!()
  for (const data of ['c', 'd', 'e']) input.act({ kind: 'text', data })
  await settled()
  assert.deepEqual([wrote, input.open], [['ab'], [{ kind: 'text', data: 'cde' }]])
  input.act({ kind: 'text', data: 'f' }, { now: true })
  await settled()
  assert.deepEqual([wrote.join('|'), input.busy], ['ab|cdef', false])
})

test('input that nobody else sees is written at once, and what was typed while a step ran goes together', async () => {
  const wrote: unknown[] = []
  const input = openProcessInput({
    pid: 'p', proc: () => null,
    app: writtenAtOnce(async updates => { wrote.push(updates.map(u => (u.input.arguments as { data?: string }).data)); await new Promise(resolve => setTimeout(resolve, 10)); return ['c' + wrote.length] }),
  })
  for (const data of ['a', 'b', 'c']) { input.act({ kind: 'text', data }); await Promise.resolve() }
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual([wrote, input.busy, input.refused], [[['a'], ['bc']], false, null])
  const refuses = openProcessInput({ pid: 'p', proc: () => null, app: writtenAtOnce(() => Promise.reject(new Error('proc:not_running'))) })
  refuses.act({ kind: 'signal', signal: 'SIGINT' }, { now: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(refuses.refused, { acts: [{ kind: 'signal', signal: 'SIGINT' }], code: 'proc:not_running' })
})

test('a shape that is being drawn is a write of its own, and only with its last act', async () => {
  const said: string[] = []
  const input = openProcessInput({
    pid: 'p', proc: () => ({}),
    app: {
      draft({ updates, untilEnd = false }) {
        let settle!: (write: { operationId: string, commandIds: string[], materialized: () => Promise<object>, finalized: () => Promise<object> } | null) => void
        const ended = new Promise<Parameters<typeof settle>[0]>(resolve => { settle = resolve }), done = () => Promise.resolve({ outcome: 'accepted' })
        const say = (what: string, now: typeof updates) => said.push(`${what}${untilEnd ? ' until its end' : ''}: ${now.map(u => (u.input as unknown as { arguments: { data: string } }).arguments.data).join(' ')}`)
        let now = updates
        say('opens', now)
        return {
          operationId: 'o', ended,
          amend: next => { now = next.updates; say('says', now); return Promise.resolve(true) },
          end: async () => { say('ends', now); settle({ operationId: 'o', commandIds: ['c'], materialized: done, finalized: done }); return (await ended)! },
          drop: () => { say('drops', now); settle(null) },
        }
      },
    },
  })
  const written = () => new Promise(resolve => setTimeout(resolve, 5))
  const draw = (id: number, data: string, now = false) => input.act({ kind: 'message', data, replaces: `stroke:${id}` }, { whole: true, now })
  input.act({ kind: 'message', data: 'sort' })
  draw(1, '-')
  await written()
  draw(1, '--')
  draw(1, '---', true)
  await written()
  draw(2, '|')
  input.discard()
  assert.deepEqual(said, ['opens: sort', 'ends: sort', 'opens until its end: -', 'says until its end: --', 'says until its end: ---', 'ends until its end: ---',
    'opens until its end: |', 'drops until its end: |'])
})
