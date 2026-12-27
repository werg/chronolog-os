// SPDX-License-Identifier: MIT
// A long text typed or pasted into a terminal arrives whole and in order, in pieces a process has room for.
import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as turn } from 'node:timers/promises'
import binaryen from 'binaryen'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { bindProcTree, deliverToProc, spawnProc } from '../packages/wasm-os/src/proc-tree.ts'
import { explainFailure } from '../packages/wasm-os/src/friendly-errors.ts'
import { present } from './present.ts'
import type { CodedError } from '../packages/wasm-os/src/proc-coprocessor.ts'
import { createTypedInput, INPUT_PIECE_BYTES, isLongInput } from '../packages/wasm-os/src/typed-input.ts'
import { quickSettlement } from './helpers.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

const jsonBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2

/** A process that takes what waits for it when `read` is called, and refuses what it has no room for. */
function program({ room = 48 * 1024, reads = true } = {}) {
  const sent: { offset: number; attempt: number; piece: string; }[] = [], notices: ({ left: number; } | null)[] = [], stops: { error: unknown; unsent: string; }[] = []
  let step = 0, taken = '', refusals = 0
  let proc: { pid: string, status: string, waitReason: string, inbox: { kind: string, data: string }[], stateRoot: string, signalled?: boolean } = { pid: 'p', status: 'waiting', waitReason: 'stdin', inbox: [], stateRoot: '0' }
  const move = (change: Partial<typeof proc>) => { proc = { ...proc, ...change, stateRoot: String(++step) } }
  const read = () => { taken += proc.inbox.map(d => d.data).join(''); move({ inbox: [] }) }
  const input = createTypedInput({
    getProc: () => proc as Partial<import('../packages/wasm-os/src/shapes.ts').ProcRecord>,
    send: async (piece, at) => {
      await turn()
      if (proc.status === 'exited') throw Object.assign(new Error('refused'), { reason: 'proc:terminated' })
      if ([...proc.inbox, { data: piece }].reduce((n, d) => n + jsonBytes(d.data), 0) > room) {
        refusals++
        throw Object.assign(new Error('refused'), { reason: 'proc:inbox_full' })
      }
      sent.push({ piece, ...at })
      move({ inbox: [...proc.inbox, { kind: 'stdin', data: piece }] })
      if (reads) read()
    },
    interrupt: async () => { move({ inbox: [], signalled: true }) },
    onWaiting: waiting => notices.push(waiting),
    onStop: (error, unsent) => stops.push({ error, unsent }),
  })
  const settled = async () => { for (let i = 0; i < 200; i++) await turn() }
  return { input, sent, notices, stops, settled, read, move, fill: (data: string) => move({ inbox: [{ kind: 'stdin', data }] }),
    get proc() { return proc }, get taken() { return taken }, get refusals() { return refusals } }
}

test('a long text arrives whole, between characters, and what is typed meanwhile follows it', async () => {
  const p = program()
  const text = ('x"\\\n\u0001é漢😀'.repeat(8) + 'plain text ').repeat(1500)
  assert.equal(isLongInput(text), true)
  p.input.type(text)
  assert.equal(p.input.busy, true)
  await turn()
  p.input.type('l')
  p.input.type('s\n')
  await p.settled()
  assert.equal(p.taken, text + 'ls\n')
  assert.deepEqual([p.input.busy, p.refusals, p.stops, p.notices], [false, 0, [], []])
  for (const { piece } of p.sent) {
    assert.ok(jsonBytes(piece) <= INPUT_PIECE_BYTES)
    assert.equal(piece.isWellFormed(), true)
  }
  assert.equal(new Set(p.sent.map(s => s.offset)).size, p.sent.length)
})

test('a key sequence stays in one piece', async () => {
  const p = program()
  const text = 'a'.repeat(INPUT_PIECE_BYTES - 3) + '\x1b[201~' + 'b'
  p.input.type(text)
  await p.settled()
  assert.deepEqual(p.sent.map(s => s.piece), ['a'.repeat(INPUT_PIECE_BYTES - 3), '\x1b[201~b'])
})

test('a program without room is asked again only once it moved, and the person is told', async () => {
  const p = program({ reads: false })
  const text = 'y'.repeat(100_000)
  p.input.type(text)
  await p.settled()
  assert.equal(p.taken + p.proc.inbox.map(d => d.data).join(''), text.slice(0, INPUT_PIECE_BYTES))
  assert.deepEqual([p.refusals, p.notices], [1, [{ left: text.length - INPUT_PIECE_BYTES }]])
  // The page changes, the process does not
  for (let i = 0; i < 5; i++) { p.input.changed(); await p.settled() }
  assert.equal(p.refusals, 1)
  for (let i = 0; i < 20; i++) { p.read(); p.input.changed(); await p.settled() }
  assert.equal(p.taken, text)
  assert.deepEqual([p.input.busy, p.stops, p.notices.at(-1)], [false, [], null])
  assert.match(explainFailure('proc:input_waiting')?.title ?? '', /has not read all of your input yet/u)
})

test('Ctrl-C drops what waits, reaches a program without room as a signal, and typing goes on', async () => {
  const p = program({ reads: false })
  p.input.type('z'.repeat(200_000))
  await p.settled()
  p.fill('w'.repeat(48 * 1024))
  p.input.type('\x03')
  p.input.type('ls\n')
  await p.settled()
  assert.equal(p.proc.signalled, true)
  p.read()
  assert.equal(p.taken, 'ls\n')
  assert.deepEqual([p.input.busy, p.stops], [false, []])
})

test('a program that ends before it read everything: the rest is not sent, and the person gets it back', async () => {
  const p = program()
  const text = 'q'.repeat(100_000)
  p.input.type(text)
  while (p.sent.length < 1) await turn()
  p.move({ status: 'exited' })
  await p.settled()
  assert.deepEqual([p.sent.length, p.refusals], [1, 0])
  assert.equal(p.stops.length, 1)
  assert.equal(present(p.stops[0]).unsent, text.slice(INPUT_PIECE_BYTES))
  assert.equal(explainFailure(present(p.stops[0]).error)?.title, 'The program ended before it read all of your input.')
})

test('a program with little room of its own gets smaller pieces, and one with none a refusal', async () => {
  const p = program({ room: 10_000 })
  p.input.type('s'.repeat(50_000))
  await p.settled()
  assert.equal(p.taken, 's'.repeat(50_000))
  assert.deepEqual([p.refusals, p.notices, p.stops], [2, [], []])
  const none = program({ room: 0 })
  none.input.type('s')
  await none.settled()
  assert.deepEqual(none.stops.map(s => [(s.error as CodedError).reason, s.unsent]), [['proc:inbox_full', 's']])
})

// Writes what it reads, and waits for more.
const CAT = `(module
  (import "chronolog_proc" "await_input" (func $input (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 2 4)
  (func (export "_start") (loop $main
    (i32.store (i32.const 0) (i32.const 1024)) (i32.store (i32.const 4) (i32.const 65536))
    (drop (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)))
    (if (i32.eqz (i32.load (i32.const 8))) (then (loop $w (br_if $w (i32.eqz (call $input (i32.const 0)))))) (else
      (i32.store (i32.const 4) (i32.load (i32.const 8)))
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))))
    (br $main))))`

test('200 KB delivered to a running process, again under the same id, and stopped part way', { timeout: 120_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'procs'] }] })
  const app = await LogApplicationSession.open({ genesis, identity: alice, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: 'all' } })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  const module = binaryen.parseText(CAT)
  module.setFeatures(binaryen.Features.All)
  const wasmBytes = module.emitBinary()
  module.dispose()
  const bound = await bindProcTree(app, { maxMemoryBytes: 262144, programs: [{ name: 'cat', wasmBytes, maxMemoryBytes: 262144 }] })
  await spawnProc(app, { pid: 'cat', descriptorRef: present(bound.programs.cat).descriptorRef })

  const text = Array.from({ length: 10_000 }, (_, i) => `line ${i} é "quoted"\n`).join('')
  const options = ({ pid: 'cat', kind: 'stdin', data: text, step: true, operationId: 'paste-1' } as const)
  const proc = await deliverToProc(app, options)
  assert.deepEqual([proc?.status, proc?.inbox.length, proc?.stdoutBytes], ['waiting', 0, Buffer.byteLength(text)])
  assert.ok(proc?.stdout.endsWith('line 9999 é "quoted"\n'))
  // The same delivery again is the same writes
  assert.equal((await deliverToProc(app, options))?.stdoutBytes, Buffer.byteLength(text))

  const stop = new AbortController()
  const going = deliverToProc(app, { ...options, operationId: 'paste-2', signal: stop.signal })
  const off = app.onChange(() => stop.abort(new Error('Ctrl-C')))
  const stopped = await going.catch(error => error as Error & { unsent: string })
  off()
  if (!(stopped instanceof Error)) assert.fail('expected abort')
  assert.equal(stopped.message, 'Ctrl-C')
  // What it says was not delivered is just what did not arrive
  const after = await app.query('procs', { query: 'get', arguments: { pid: 'cat' } })
  assert.ok(stopped.unsent.length > 0 && stopped.unsent.length < text.length)
  assert.equal(after.stdoutBytes, Buffer.byteLength(text) * 2 - Buffer.byteLength(stopped.unsent))
})
