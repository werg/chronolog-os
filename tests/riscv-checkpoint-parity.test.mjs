// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { JetRegistry, MACHINE_PAGE_SIZE, QuickJsSandbox } from '@chronolog/materializer'
import { ContentAddressedStore, MemoryBytesStore, MerklePageFile } from '@chronolog/records'
import { REACTOR_WASM_PATH } from '../packages/riscv-core/ts/reactor.mjs'
import { registerRiscvMachineJet, RISCV_JET_NODE_PATH } from '../packages/riscv-core/ts/riscv-jet.mjs'
import { firstSnapshotDifference, snapshotBytes, snapshotFields, sourceSnapshotMagic } from './riscv-snapshot-fields.mjs'
import { present } from './present.mjs'

// This reducer runs without firmware. Both engines must go through the actual
// machine bridge, including checkpoint serialization, page faults and metering.
const reducer = `
  import { open } from 'chronolog:machine'
  export default {
    reduce(state, tx) {
      const { emulator, cycles, ramRoot } = tx.payload
      const m = open({ emulator, ramSize: 1048576, ramRoot, ...state })
      try {
        const stop = m.step(cycles, 37)
        return { ok: true, state: { ...m.checkpoint(), stop } }
      } finally { m.close() }
    }
  }
`
const ref = hash => 'cas:sha256-' + hash
const hashOf = ref => ref.slice('cas:sha256-'.length)
const pageSize = 65536
const file = (cas, dbRoot = null) => new MerklePageFile({
  cas, dbRoot, pageSize: MACHINE_PAGE_SIZE, partition: 'public',
  onMissingCas: hash => assert.fail('Missing RAM node ' + hash),
})

test('RV64 native jet and Wasm exchange checkpoints mid-loop and charge the same after cold resume', {
  skip: (!existsSync(REACTOR_WASM_PATH) || !existsSync(RISCV_JET_NODE_PATH)) && 'build the reactor and RISC-V jet first',
}, async t => {
  const store = new MemoryBytesStore()
  const cas = new ContentAddressedStore({ store })
  const put = bytes => cas.put(bytes, [], 'public')
  const emulator = await put(readFileSync(REACTOR_WASM_PATH))
  const module = await put(new TextEncoder().encode(reducer))
  const ram = file(cas)
  // Write the counter before the page that will fault. Replaying the
  // preceding instructions would produce an incorrect count or meter.
  const instructions = [
    0x00020317, // auipc x6, 32      (destination page)
    0x00010397, // auipc x7, 16      (source page + 4)
    0x00128293, // addi x5, x5, 1
    0x00533023, // sd x5, 0(x6)
    0xffc3b403, // ld x8, -4(x7)
    0x000044b7, // lui x9, 4         (16,384 iterations)
    // M-mode memory loops stay interpreted. This arithmetic loop can JIT.
    0x008282b3, // add x5, x5, x8
    0xfff48493, // addi x9, x9, -1
    0xfe049ce3, // bne x9, x0, -8
    0x0330000f, // fence rw, rw
    0x00533023, // sd x5, 0(x6)
  ]
  const code = Buffer.alloc(instructions.length * 4)
  instructions.forEach((word, i) => code.writeUInt32LE(word, i * 4))
  ram.writeFrom(0, code)
  const data = new Uint8Array(MACHINE_PAGE_SIZE)
  data[0] = 41
  ram.writeFrom(pageSize, data)
  const ramRoot = ram.commit()
  const missing = await put(data)
  await cas.looseSettled

  const registry = new JetRegistry()
  const jet = registerRiscvMachineJet(registry, emulator)
  assert.ok(jet)
  let opens = 0, resumes = 0, jitted = 0n
  const invoke = jet.invoke
  jet.invoke = (...args) => {
    opens++
    const outcome = /** @type {any} synchronous here */ (invoke(...args))
    const backend = outcome.value
    const { resume, close } = backend
    backend.resume = n => { resumes++; return resume(n) }
    let closed = false
    backend.close = () => {
      if (!closed) jitted += backend.jitInstructions()
      closed = true
      return close()
    }
    return outcome
  }
  const canonical = new QuickJsSandbox({ jetRegistry: registry, auditMode: true })
  const native = new QuickJsSandbox({ jetRegistry: registry, auditMode: false })
  t.after(() => { canonical.dispose(); native.dispose() })

  async function run(engine, cycles, /** @type {{ snapshot: string, ramRoot: string } | null} */ prior = null, cache = cas) {
    const before = opens
    const r = await engine.invoke({
      imports: { 'app/loop': ref(module) }, builtins: {},
      machine: { emulators: [emulator], maxRamBytes: 1 << 20 },
      moduleSpecifier: 'app/loop', exportName: 'default', method: 'reduce',
      logId: 'a'.repeat(64),
      state: prior && { snapshot: prior.snapshot, ramRoot: prior.ramRoot },
      payload: { emulator: ref(emulator), ramRoot: ref(ramRoot), cycles },
      tx: { logId: 'a'.repeat(64), opId: 'b'.repeat(64), author: 'c'.repeat(64), authorTimestampMs: 1, operationId: 'b'.repeat(64) },
      topics: {}, executionState: null, publicOnly: true, cas: cache, casPartition: 'public',
      readOnly: false, maxMemoryBytes: 32 << 20, maxFuel: 1_000_000, reportUsage: true,
    })
    assert.ok(r.ok, r.code + ' ' + r.detail)
    assert.equal(opens - before, engine === native ? 1 : 0, 'expected engine was invoked')
    assert.equal(r.value.state.stop.kind, 'cycles')
    assert.ok(r.usage)
    return r
  }

  // Two runs that must agree: both snapshots in this checkout's format (a reactor or jet built
  // before a src/snapshot.rs change writes the old one), then field by field, naming the first
  // field that differs, then the whole result with its usage.
  async function same(actual, expected, label, store = cas) {
    const a = await snapshotBytes(store, actual.value.state.snapshot), b = await snapshotBytes(store, expected.value.state.snapshot)
    for (const bytes of [a, b]) {
      assert.equal(snapshotFields(bytes)[0][1], sourceSnapshotMagic(),
        `${label}: a snapshot in another format than src/snapshot.rs writes: rebuild the reactor and the jet (npm run build:riscv-jet)`)
    }
    assert.equal(firstSnapshotDifference(a, b), null, `${label}: the first snapshot field that differs`)
    assert.deepEqual(actual, expected, label)
  }

  const total = 6 + 3 * 16_384 + 2 // exceeds the Cranelift compilation threshold
  const warm = await run(canonical, total)
  const end = warm.value.state
  assert.equal(end.stop.cycles, total)
  const bytes = file(cas, hashOf(end.ramRoot)).readRange(2 * pageSize, 8)
  assert.equal(Buffer.from(bytes).readBigUInt64LE(), 16_384n * 41n + 1n)
  await same(await run(native, total), warm, 'warm jet checkpoint and usage')
  // Once the loop is hot, compiled code must retire most of its 49,152 instructions.
  assert.ok(jitted > 3n * 8192n, 'the Cranelift JIT retired the hot loop (' + jitted + ' instructions)')

  for (const engine of [canonical, native]) {
    const cold = new ContentAddressedStore({ store })
    async function preload(hash) {
      if (hash === missing) return
      const node = present(await cold.get(hash, 'public'))
      await Promise.all(node.links.map(preload))
    }
    await Promise.all([ramRoot, emulator, module].map(preload))
    assert.equal(cold.getSync(missing, 'public'), null)
    await same(await run(engine, total, null, cold), warm, 'cold resume checkpoint and usage', cold)
    assert.ok(cold.getSync(missing, 'public'))
  }
  assert.ok(resumes > 0, 'the native resume ABI ran')

  // Cut before and after the first store and inside a hot compiled block.
  for (const cut of [3, 4, 5, 32_768, total - 1]) {
    const prefix = await run(canonical, cut)
    const accelerated = await run(native, cut)
    await same(accelerated, prefix, 'jet and Wasm at cut ' + cut)
    const fromNative = await run(canonical, total - cut, accelerated.value.state)
    const fromWasm = await run(native, total - cut, prefix.value.state)
    await same(fromWasm, fromNative, 'resumed across engines from cut ' + cut)
    assert.deepEqual(fromWasm.value.state, end, 'uninterrupted and restored checkpoints agree at cut ' + cut)
  }
})

test('a snapshot comparison names the first field that differs: a register, or the format of a stale build', () => {
  const magic = sourceSnapshotMagic()
  // A snapshot as src/snapshot.rs lays it out: format, profile, ramSize, pc, mode, x0-x31, ... then devices.
  const snapshot = ({ format = magic, x5 = 0n, devices = new Uint8Array(16) } = {}) => {
    const head = new Uint8Array(8 + 1 + 8 + 8 + 1 + 64 * 8 + 4 + 24 * 8 + 20 * 8 + 9 + 5 + 1 + 20 + 32 * 4 + 6 * 4)
    head.set(new TextEncoder().encode(format), 0)
    new DataView(head.buffer).setBigUint64(8 + 1 + 8 + 8 + 1 + 5 * 8, x5, true)
    return new Uint8Array([...head, ...devices])
  }
  assert.equal(firstSnapshotDifference(snapshot(), snapshot()), null)
  assert.deepEqual(firstSnapshotDifference(snapshot({ x5: 0x2a0001n }), snapshot()), { field: 'x5', a: '0x2a0001', b: '0x0' })
  // The 2026-12-15 failure: a reactor built before the 9P mailbox left the format (CRVSNP05, with
  // 29 more bytes of mailbox fields before vmgenid) against a jet built after (CRVSNP06).
  const stale = snapshot({ format: 'CRVSNP05', devices: new Uint8Array(16 + 29) })
  assert.deepEqual(firstSnapshotDifference(stale, snapshot()), { field: 'format', a: 'CRVSNP05', b: magic })
  assert.deepEqual(present(firstSnapshotDifference(snapshot({ devices: new Uint8Array(45) }), snapshot())).field, 'devices (uart, virtio, vmgenid)')
  assert.equal(magic, 'CRVSNP06', 'the format src/snapshot.rs writes')
})
