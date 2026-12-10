// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { ReactorMachine } from '../packages/riscv-core/ts/reactor-machine.mjs'
import { LiveMachine } from '../packages/sandbox/src/browser/live-machine.mjs'

const rxHash = 'a'.repeat(64)
const replyHash = 'b'.repeat(64)

// Exercise the browser pump and the real JS reactor ABI without booting a guest.
function machine(...stops) {
  const events = []
  const live = new LiveMachine({
    image: { format: 'chronolog-machine/v1' },
    async fetchNode(hash) {
      await Promise.resolve()
      events.push(['fetched', hash])
      return { bytes: new Uint8Array(0), links: [] }
    },
  })
  const reactor = Object.create(ReactorMachine.prototype)
  reactor._withInput = (bytes, send) => send(bytes, bytes.byteLength)
  reactor.read9pRequest = () => Uint8Array.of(41)
  reactor.x = {}
  live.m = reactor
  live.state = 'running'
  live._emitOutput = () => {}
  live._slice = async () => ({ stop: { kind: stops.shift() ?? 'halted' } })
  live.bridge = {
    async handleFrame(request) {
      events.push(['bridge', ...request])
      return Uint8Array.of(42, 0, 255)
    },
  }
  return { live, reactor, events }
}

test('a page miss retries the same RX packet in order and reuses the completed 9P effect', async () => {
  const { live, reactor, events } = machine('virtioMmio9p')
  live._rx.push(Uint8Array.of(1, 2), Uint8Array.of(3))
  let rxAttempts = 0, replyAttempts = 0
  reactor.x.cm_vsock_push = (bytes, n) => {
    events.push(['rx', ...bytes.subarray(0, n)])
    if (++rxAttempts > 1) return 0
    reactor.missingHash = rxHash
    return -2
  }
  reactor.x.cm_9p_complete = (bytes, n) => {
    events.push(['reply', ...bytes.subarray(0, n)])
    if (++replyAttempts > 1) return 0
    reactor.missingHash = replyHash
    return -2
  }
  await live._pump()
  assert.equal(live.state, 'halted')
  assert.deepEqual(live._rx, [])
  assert.deepEqual(events, [
    ['rx', 1, 2], ['fetched', rxHash], ['rx', 1, 2], ['rx', 3],
    ['bridge', 41], ['reply', 42, 0, 255], ['fetched', replyHash], ['reply', 42, 0, 255],
  ])
})

test('closing during a fetch cancels delivery without dropping the queued packet', async () => {
  const { live, reactor, events } = machine()
  live._rx.push(Uint8Array.of(4))
  reactor.x.cm_vsock_push = bytes => {
    events.push(['rx', ...bytes])
    reactor.missingHash = rxHash
    return -2
  }
  const pumping = live._pump()
  await live.close()
  await pumping
  assert.equal(live.state, 'closed')
  assert.deepEqual(live._rx, [Uint8Array.of(4)])
  assert.deepEqual(events, [['rx', 4], ['fetched', rxHash]])
})

test('a lost device page faults the machine and keeps the RX queue intact', async () => {
  const { live, reactor, events } = machine()
  live._rx.push(Uint8Array.of(1), Uint8Array.of(2))
  reactor.x.cm_vsock_push = bytes => {
    events.push(['rx', ...bytes])
    reactor.missingHash = rxHash
    return -3
  }
  await live._pump()
  assert.equal(live.state, 'faulted')
  assert.equal(live.fault.message, 'MACHINE_DEVICE_PAGE_LOST')
  assert.deepEqual(live._rx, [Uint8Array.of(1), Uint8Array.of(2)])
  assert.deepEqual(events, [['rx', 1]])
})

test('a 9P completion without a pending request remains a protocol error', async () => {
  const { live, reactor, events } = machine('virtioMmio9p')
  reactor.x.cm_9p_complete = () => -1
  await live._pump()
  assert.equal(live.state, 'faulted')
  assert.equal(live.fault.message, 'MACHINE_9P_NOT_PENDING')
  assert.deepEqual(events, [['bridge', 41]])
})

test('older reactors accept RX packets with a void return', async () => {
  const { live, reactor, events } = machine()
  live._rx.push(Uint8Array.of(7))
  reactor.x.cm_vsock_push = bytes => { events.push(['rx', ...bytes]) }
  await live._pump()
  assert.equal(live.state, 'halted')
  assert.deepEqual(live._rx, [])
  assert.deepEqual(events, [['rx', 7]])
})

test('a page fault resumes the same time slice with only its unused cycles', async () => {
  const { live, reactor, events } = machine()
  delete live._slice
  const start = 12345n
  let budget
  reactor.x.cm_cycles = () => start
  reactor.step = ({ maxCycles, advanceMtime }) => {
    assert.equal(advanceMtime, 19n)
    budget = BigInt(maxCycles)
    return { stop: { kind: 'pageMissing', hash: rxHash }, mcycle: start + 9n }
  }
  reactor.resume = options => {
    assert.deepEqual(options, { maxCycles: budget - 9n })
    return { stop: { kind: 'cycles' }, mcycle: start + budget }
  }
  assert.equal((await live._slice(19n)).stop.kind, 'cycles')
  assert.equal(live.usage.cycles, start + budget)
  assert.deepEqual(events, [['fetched', rxHash]])
})

test('a stalled page fault or an exhausted slice cannot request extra work', async () => {
  for (const stalled of [true, false]) {
    const { live, reactor, events } = machine()
    delete live._slice
    reactor.x.cm_cycles = () => 10n
    reactor.step = ({ maxCycles }) => ({ stop: { kind: 'pageMissing', hash: rxHash },
      mcycle: 10n + (stalled ? 0n : BigInt(maxCycles)) })
    reactor.resume = () => reactor.step({ maxCycles: 1n })
    await assert.rejects(live._slice(0n), stalled ? /STALLED_PAGE_FAULT/ : /INVALID_CYCLE_COUNT/)
    assert.deepEqual(events, stalled ? [['fetched', rxHash]] : [])
  }
})
