// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { processTreeTopic } from '../packages/wasm-os/src/jobs.ts'
import { liveAnswer, liveDigest, liveLines, type LiveRows } from '../packages/wasm-os/src/live-lines.ts'
import { serveLiveProcesses } from '../packages/wasm-os/src/live-process.ts'
import { leaveSeat, liveTree, openLiveProcessIn, openLiveSession, takeSeat } from '../packages/wasm-os/src/live-session.ts'
import { LIVE_IDLE_MS, type LiveTree } from '../packages/wasm-os/src/live-tree.ts'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.ts'
import type { ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { quickSettlement } from './helpers.ts'
import { liveFixtureProgram, liveSum } from './live-fixture.ts'
import { present } from './present.ts'

const TOPIC = processTreeTopic('game')

async function room(t: test.TestContext) {
  const clock = { ms: Date.now() }, now = () => clock.ms
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), now }), owner = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: owner, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs'] }] })
  const open = async (identity = createLogIdentity(), role: 'writer' | null = 'writer') => {
    if (role !== null) await admitPrincipal(host, genesis.logId, { admitter: owner, principalHex: identity.publicKeyHex, role })
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, now, derive: { policy: { mode: 'execute' } } })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  /** One write; what refused it, or null. */
  const say = async (app: LogApplicationSession, ...commands: [string, object][]) => {
    clock.ms += 10
    const { outcome, rejectionCode } = await (await app.submit({ updates: commands.map(([command, args]) => ({ topic: TOPIC, command, input: { command, arguments: args } })) })).materialized()
    return outcome === 'accepted' ? null : rejectionCode ?? outcome
  }
  const live = (app: LogApplicationSession) => app.query<LiveTree | null>(TOPIC, { query: 'live', arguments: {} })
  const proc = async (app: LogApplicationSession) => present(await app.query<ProcRecord | null>(TOPIC, { query: 'get', arguments: { pid: 'game' } }))
  return { clock, owner, open, say, live, proc }
}

test('a stretch played live runs again in the process, on every device, and only as it was', { timeout: 120_000 }, async t => {
  const { clock, owner, open, say, live, proc } = await room(t)
  // Whoever starts the game is a member and nothing more
  const [ada, bob, eve] = [await open(), await open(), await open()], apps = [ada, bob, eve]
  const sync = async () => { for (const app of [...apps, ...apps]) await app.sync() }
  const { descriptorRef } = await bindProcTree(ada, { rootPid: 'game', compiledProgram: await liveFixtureProgram(), maxFuel: 50_000_000 })
  const halt = { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 50_000_000, quantumFuel: 50_000_000 }
  const spawn = { pid: 'game', descriptorRef, halt, tty: { cols: 80, rows: 25 }, permissions: { deliver: 'writers' }, runFirstQuantum: true }
  assert.equal(await say(ada, ['spawn', spawn], ['openLive', { pid: 'game', seats: 2 }]), null)
  assert.deepEqual(await live(ada), { pid: 'game', tick: 0, digest: liveSum([]), seats: [null, null] })
  await sync()
  assert.deepEqual([await say(ada, ['seat', {}]), await say(ada, ['seat', {}])], [null, null], 'one seat for each, however often it is asked for')
  await sync()
  assert.equal(await say(bob, ['seat', { slot: 0 }]), 'proc:seat_taken')
  assert.equal(await say(bob, ['seat', {}]), null)
  await sync()
  assert.equal(await say(eve, ['seat', {}]), 'proc:seat_taken')
  assert.deepEqual(present(await live(eve)).seats.map(seat => seat?.key), [ada.id, bob.id])

  const digest = (played: readonly (readonly [number, string[]])[], seats: (LogApplicationSession | null)[] = [ada, bob]) => liveDigest(liveSum(played), seats.map(app => app?.id ?? null))
  // What isn't an input counts as none, here as in the players' runs
  const rows: [number, string[]][] = [[300, ['3', '-']], [1, ['3', '5']], [224, ['-', '9']]], played = { from: 0, runs: [...rows.slice(0, 2), [224, ['no input', '9']]], digest: digest(rows) }
  const before = [await live(ada), await proc(ada)]
  assert.equal(await say(ada, ['live', { ...played, digest: digest([]) }]), 'proc:live_digest')
  assert.equal(await say(ada, ['live', { ...played, digest: digest(rows, [ada, null]) }]), 'proc:live_digest', 'played before Bob sat down')
  assert.equal(await say(ada, ['live', { ...played, from: 1 }]), 'proc:live_tick')
  assert.equal(await say(ada, ['live', { ...played, runs: [[0, ['1', '1']]] }]), 'proc:invalid_live')
  assert.equal(await say(eve, ['live', played]), 'proc:live_denied', 'who has no seat says nothing for the players')
  assert.equal(await say(bob, ['deliver', { pid: 'game', data: '0 1 - - -\n', step: true }]), 'proc:live_input', 'nothing else gets to its input')
  assert.deepEqual([await live(ada), await proc(ada)], before, 'what was refused left nothing')

  assert.equal(await say(bob, ['live', played]), null)
  await sync()
  const more: [number, string[]][] = [[60, ['1', '1']]]
  assert.equal(await say(ada, ['live', { from: 525, runs: more, digest: digest([...rows, ...more]) }]), null)
  await sync()
  const cold = await open(owner, null)
  for (const app of [...apps, cold]) {
    const now = present(await live(app))
    assert.deepEqual([now.tick, now.digest], [585, liveSum([...rows, ...more])])
    assert.deepEqual(await proc(app), await proc(ada))
  }
  assert.equal((await proc(ada)).step, 4, 'its start, the opening and two stretches')

  // Ada's tab is gone. After a while the seat is free, that of whoever plays is not
  clock.ms += LIVE_IDLE_MS
  assert.equal(await say(bob, ['live', { from: 585, runs: [[1, ['-', '2']]], digest: digest([...rows, ...more, [1, ['-', '2']]]) }]), null)
  await sync()
  assert.equal(await say(eve, ['seat', { slot: 1 }]), 'proc:seat_taken')
  assert.equal(await say(eve, ['seat', {}]), null)
  await sync()
  assert.deepEqual(present(await live(bob)).seats.map(seat => seat?.key), [eve.id, bob.id])
  assert.equal(await say(eve, ['seat', { slot: 1, leave: true }]), 'proc:seat_denied')
  // Whoever runs the process frees a seat, and only of the one that they mean
  assert.equal(await say(ada, ['seat', { slot: 0, leave: true, of: ada.id }]), null)
  assert.deepEqual(present(await live(ada)).seats.map(seat => seat?.key), [eve.id, bob.id])
  assert.equal(await say(ada, ['seat', { slot: 0, leave: true, of: eve.id }]), null)
  assert.equal(await say(ada, ['seat', { slot: 0, of: eve.id }]), 'proc:invalid_seat')
  assert.deepEqual(present(await live(ada)).seats.map(seat => seat?.key), [undefined, bob.id])
  await sync()
  assert.equal(await say(bob, ['seat', { leave: true }]), null)
})

for (const where of ['in this thread', 'in a worker'] as const) test(`a process runs live ${where}: ticks are in no command, and what is sealed the log's own run comes to`, { timeout: 120_000 }, async t => {
  const { owner, open, say, live, proc } = await room(t), [ada, bob] = [await open(), await open()]
  const { descriptorRef } = await bindProcTree(ada, { rootPid: 'game', compiledProgram: await liveFixtureProgram(), maxFuel: 50_000_000 })
  const halt = { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 50_000_000, quantumFuel: 50_000_000 }
  assert.equal(await say(ada, ['spawn', { pid: 'game', descriptorRef, halt, tty: { cols: 80, rows: 25 }, permissions: { deliver: 'writers' }, runFirstQuantum: true }]), null)
  let worker: MessagePort | undefined
  if (where === 'in a worker') {
    const { port1, port2 } = new MessageChannel()
    t.after(() => { port1.close(); port2.close() })
    serveLiveProcesses(port2)
    worker = port1
  }
  const faults: string[] = [], options = { topic: TOPIC, hz: 100, segment: 50, every: 5, onFault: (e: Error) => { faults.push(e.message) }, ...(worker === undefined ? {} : { worker }) }
  assert.equal(await liveTree(ada, TOPIC), null)
  await assert.rejects(openLiveSession(ada, options), /LIVE_PROCESS_NOT_OPEN/u)
  await openLiveProcessIn(ada, TOPIC, { pid: 'game', seats: 2 })
  await takeSeat(ada, TOPIC)
  const sync = async () => { for (const app of [ada, bob, ada, bob]) await app.sync() }
  await sync()
  await assert.rejects(takeSeat(bob, TOPIC, 0), /proc:seat_taken/u)

  const run = await openLiveSession(ada, options)
  t.after(() => run.close())
  assert.deepEqual([run.tick, run.seat], [0, 0])
  const before = await proc(ada), until = async (tick: number) => {
    for (const end = Date.now() + 40_000; run.tick < tick && Date.now() < end;) {
      const out = await run.step('3')
      if (out !== null) assert.deepEqual(out.picture, { frame: null, shown: {} })
      await new Promise(done => setTimeout(done, 5))
    }
  }
  await until(30)
  assert.deepEqual([await proc(ada), run.counts.refused], [before, 0], 'the log knows of no tick yet')
  await run.seal()
  const first = present(await live(ada))
  assert.ok(first.tick >= 20, String(first.tick))
  // The first input is for every tick that is open by then, so none may be without, or some; then it is the same one for each
  const without = Array.from({ length: first.tick }, (_, n) => n).find(n => first.digest === liveSum([[n, ['-', '-']], [first.tick - n, ['3', '-']]]))
  assert.ok(without !== undefined, `${first.digest} after ${first.tick} ticks`)

  // Somebody else sits down: the run goes on from the log's state, with the new seat
  await sync()
  await takeSeat(bob, TOPIC)
  await sync()
  await until(first.tick + 40)
  await run.seal()
  const second = present(await live(ada))
  assert.ok(second.tick > first.tick)
  assert.deepEqual([second.seats.map(seat => seat?.key), run.counts.refused, faults], [[ada.id, bob.id], 0, []])
  // A device that was never there runs the commands and comes to the same
  await sync()
  const cold = await open(owner, null), there = present(await live(cold))
  assert.deepEqual([there.tick, there.digest, await proc(cold)], [second.tick, second.digest, await proc(ada)])
  run.close()
  await leaveSeat(ada, TOPIC)
  assert.equal(present(await live(ada)).seats[0], null)
})

test('a game goes on from a moment of another one, at that one\'s tick and no other', { timeout: 60_000 }, async t => {
  const { open, say, proc } = await room(t), ada = await open(), again = processTreeTopic('again')
  const { descriptorRef } = await bindProcTree(ada, { rootPid: 'game', compiledProgram: await liveFixtureProgram(), maxFuel: 50_000_000 })
  const halt = { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 50_000_000, quantumFuel: 50_000_000 }
  const spawn = { descriptorRef, halt, tty: { cols: 80, rows: 25 }, permissions: { deliver: 'writers' }, runFirstQuantum: true }
  const rows: [number, string[]][] = [[40, ['3', '-']]], digest = liveDigest(liveSum(rows), [ada.id, null])
  assert.equal(await say(ada, ['spawn', { ...spawn, pid: 'game' }], ['openLive', { pid: 'game', seats: 2 }], ['seat', {}], ['live', { from: 0, runs: rows, digest }]), null)
  const checkpointRoot = present((await proc(ada)).checkpointRoot)
  await bindProcTree(ada, { rootPid: 'again', descriptors: [present(descriptorRef)] })
  const from = async (tick: number) => {
    const updates = [['spawn', { ...spawn, pid: 'again', initialCheckpointRoot: checkpointRoot }], ['openLive', { pid: 'again', seats: 2, tick }]] as const
    const { outcome, rejectionCode } = await (await ada.submit({ updates: updates.map(([command, args]) => ({ topic: again, command, input: { command, arguments: args } })) })).materialized()
    return outcome === 'accepted' ? null : rejectionCode ?? outcome
  }
  assert.equal(await from(39), 'proc:live_ended')
  assert.equal(await liveTree(ada, again), null)
  assert.equal(await from(40), null)
  assert.deepEqual(await liveTree(ada, again), { pid: 'again', tick: 40, digest: liveSum(rows), seats: [null, null] })
})

test('a program that doesn\'t speak the protocol is not opened, and stays as it was', { timeout: 60_000 }, async t => {
  const { canvasFixtureProgram } = await import('./canvas-fixture.ts')
  const { open, say, live, proc } = await room(t), ada = await open()
  const { descriptorRef } = await bindProcTree(ada, { rootPid: 'game', compiledProgram: await canvasFixtureProgram(), maxFuel: 2_000_000 })
  const halt = { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 2_000_000 }
  assert.equal(await say(ada, ['spawn', { pid: 'game', descriptorRef, halt, runFirstQuantum: true }]), null)
  const before = await proc(ada)
  assert.equal(await say(ada, ['openLive', { pid: 'game', seats: 2 }]), 'proc:live_not_ready')
  assert.deepEqual([await live(ada), await proc(ada)], [null, before])
  assert.equal(await say(ada, ['live', { from: 0, runs: [[1, ['1']]], digest: '' }]), 'proc:not_live')
})

test('the lines of rows tell what happened from a tick on, and ask once for the picture and the digest', () => {
  const rows: LiveRows = [[10, ['a', 'b c']], [5, ['a']]]
  assert.equal(liveLines(100, rows, 2, { events: 104, draw: 1, digest: true }), '100 4 - a -\n104 6 e a -\n110 5 1de a -\n')
  assert.equal(liveLines(100, rows, 2), '100 10 - a -\n110 5 - a -\n')
  assert.equal(liveLines(7, [], 2, { draw: 0 }), '7 0 0 - -\n')
  assert.equal(liveLines(7, [], 2, { draw: 0, preview: true, digest: true }), '7 0 0pd - -\n')
  assert.equal(liveLines(7, [], 2), '')
  assert.deepEqual(liveAnswer('{"tick":104,"events":[1]}\n{"tick":115,"digest":"x","events":[2,3],"players":[]}\n'), { tick: 115, digest: 'x', events: [1, 2, 3], shown: { players: [] } })
  assert.equal(liveAnswer('no json\n'), null)
  assert.equal(liveAnswer(''), null)
})
