// SPDX-License-Identifier: MIT
//! Small programs for `jet-workers.test.mjs`, run alike on the test's thread and in worker threads:
//! a RISC-V reactor stepping a hot loop through the Cranelift jet, a hello-world WASI module
//! through the Wasmtime jet, and a holder that keeps Wasmtime's pooled instance slots busy.
import { readFileSync } from 'node:fs'
import { JetRegistry as MachineJetRegistry, MACHINE_PAGE_SIZE, QuickJsSandbox } from '@chronolog/materializer'
import { ContentAddressedStore as MachineCas, MemoryBytesStore as MachineBytes, MerklePageFile } from '@chronolog/records'
import * as k from '@chronolog/peer-session/kernel'
import { REACTOR_WASM_PATH } from '../../packages/riscv-core/ts/reactor.mjs'
import { registerRiscvMachineJet } from '../../packages/riscv-core/ts/riscv-jet.mjs'
import { registerJets } from '../../packages/wasi-jet/index.mjs'

const ref = hash => 'cas:sha256-' + hash
const LOOP = `
  import { open } from 'chronolog:machine'
  export default {
    reduce(state, tx) {
      const { emulator, cycles, ramRoot } = tx.payload
      const m = open({ emulator, ramSize: 1048576, ramRoot })
      try {
        const stop = m.step(cycles, 37)
        return { ok: true, state: { ...m.checkpoint(), stop } }
      } finally { m.close() }
    }
  }
`

/**
 * Step an arithmetic loop hot enough to JIT (16,384 iterations) on the reactor, through the native
 * jet (`native`) or the canonical Wasm reactor. Returns the reducer's result (checkpoint, stop and
 * usage), how often the jet opened a machine and how many instructions its JIT retired.
 * @returns {Promise<{ result: any, opens: number, jitted: number }>} `result` is a reducer's open JSON answer
 */
export async function runRiscv({ native = true } = {}) {
  // Each vendored package declares its own copy of the class: the sandbox's `cas` option is the materializer's
  const cas = /** @type {any} */ (new MachineCas({ store: new MachineBytes() }))
  const put = bytes => cas.put(bytes, [], 'public')
  const emulator = await put(readFileSync(REACTOR_WASM_PATH))
  const module = await put(new TextEncoder().encode(LOOP))
  const ram = new MerklePageFile({ cas, dbRoot: null, pageSize: MACHINE_PAGE_SIZE, partition: 'public', onMissingCas: hash => { throw new Error('missing RAM node ' + hash) } })
  const instructions = [0x00020317, 0x00010397, 0x00128293, 0x00533023, 0xffc3b403, 0x000044b7, 0x008282b3, 0xfff48493, 0xfe049ce3, 0x0330000f, 0x00533023]
  const code = Buffer.alloc(instructions.length * 4)
  instructions.forEach((word, i) => code.writeUInt32LE(word, i * 4))
  ram.writeFrom(0, code)
  const data = new Uint8Array(MACHINE_PAGE_SIZE)
  data[0] = 41
  ram.writeFrom(65536, data)
  const ramRoot = ram.commit()
  await cas.looseSettled
  const registry = new MachineJetRegistry()
  const jet = registerRiscvMachineJet(registry, emulator)
  if (jet === null) throw new Error('RISC-V jet unavailable')
  let opens = 0, jitted = 0n
  const invoke = jet.invoke
  jet.invoke = (...args) => {
    opens++
    const outcome = /** @type {any} synchronous here */ (invoke(...args))
    const close = outcome.value.close
    let closed = false
    outcome.value.close = () => {
      if (!closed) { closed = true; jitted += outcome.value.jitInstructions() ?? 0n }
      return close()
    }
    return outcome
  }
  const sandbox = new QuickJsSandbox({ jetRegistry: registry, auditMode: !native })
  try {
    const total = 6 + 3 * 16_384 + 2
    const result = await sandbox.invoke({
      imports: { 'app/loop': ref(module) }, builtins: {},
      machine: { emulators: [emulator], maxRamBytes: 1 << 20 },
      moduleSpecifier: 'app/loop', exportName: 'default', method: 'reduce', logId: 'a'.repeat(64), state: null,
      payload: { emulator: ref(emulator), ramRoot: ref(ramRoot), cycles: total },
      tx: { logId: 'a'.repeat(64), opId: 'b'.repeat(64), author: 'c'.repeat(64), authorTimestampMs: 1, operationId: 'b'.repeat(64) },
      topics: {}, executionState: null, publicOnly: true, cas, casPartition: 'public',
      readOnly: false, maxMemoryBytes: 32 << 20, maxFuel: 1_000_000, reportUsage: true,
    })
    return { result, opens, jitted: Number(jitted) }
  } finally { sandbox.dispose() }
}

function uleb(n) { const out = []; let v = n >>> 0; do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b) } while (v !== 0); return out }
function str(s) { const b = new TextEncoder().encode(s); return [...uleb(b.byteLength), ...b] }
function section(id, body) { return [id, ...uleb(body.length), ...body] }
function i32(n) { const out = [0x41]; let v = n | 0; for (;;) { const b = v & 0x7f; v >>= 7; if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) { out.push(b); return out } out.push(b | 0x80) } }

/** The smallest WASI hello world: `fd_write(1, "hello\n")`. */
export function helloWasm() {
  const msg = new TextEncoder().encode('hello\n')
  const data = new Uint8Array(16 + msg.byteLength)
  new DataView(data.buffer).setUint32(0, 16, true)
  new DataView(data.buffer).setUint32(4, msg.byteLength, true)
  data.set(msg, 16)
  const body = [0, ...i32(1), ...i32(0), ...i32(1), ...i32(8), 0x10, 0x00, 0x1a, 0x0b]
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [2, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]),
    ...section(2, [1, ...str('wasi_snapshot_preview1'), ...str('fd_write'), 0x00, 0]),
    ...section(3, [1, 1]),
    ...section(5, [1, 0x01, 1, 2]),
    ...section(7, [2, ...str('memory'), 0x02, 0, ...str('_start'), 0x00, 1]),
    ...section(10, [1, ...uleb(body.length), ...body]),
    ...section(11, [1, 0x00, ...i32(0), 0x0b, ...uleb(data.byteLength), ...data]),
  ])
}

/** The hello world in a CAS of its own, and the `executeWasiProcV3` options that run it. */
export async function helloSetup() {
  const cas = new k.ContentAddressedStore({ store: new k.MemoryBytesStore() })
  const { hash } = await k.putBlobDag(cas, helloWasm(), 'public')
  const descriptor = { format: k.WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: k.WASI_PROC_V3_PROFILE, program: k.casRef(hash), maxMemoryBytes: 2 * 1024 * 1024, maxFuel: 1_000_000 }
  return { hash, options: { cas, descriptor, inputs: { args: ['hello'] }, context: {}, partition: /** @type {const} */ ('public') } }
}

/**
 * Run the hello world through the Wasmtime jet (`jet`) or canonically: its output and reads, and the jet's instance count.
 * @returns {Promise<{ result: any, instances: number }>} `result` is the run's open JSON output
 */
export async function runWasiHello({ jet = true } = {}) {
  const { hash, options } = await helloSetup()
  const jetRegistry = new k.JetRegistry()
  const [wasmtime] = jet ? registerJets(jetRegistry, { programHashes: [hash] }) : [null]
  const result = await k.executeWasiProcV3({ ...options, ...(jet ? { jetRegistry } : {}) })
  return { result, instances: wasmtime?.stats().instances ?? 0 }
}

/**
 * Keep `hold` Wasmtime instances alive on this thread: the hello world's `fd_write` starts another
 * instance from inside the previous one, and the innermost blocks on `flag` (an Int32Array over a
 * SharedArrayBuffer) until it is set, after `onHeld(level)`. Every instance takes a pooled slot.
 */
export async function holdWasiSlots(/** @type {{ sab?: any, hold?: any, onHeld?: any }} */ { sab, hold, onHeld }) {
  const { hash, options } = await helloSetup()
  const [wasmtime] = registerJets(new k.JetRegistry(), { programHashes: [hash] })
  let instantiate
  void wasmtime.invoke({ runWithEngine: inst => { instantiate = inst; return Promise.resolve(/** @type {any} never read: only the instantiate function is wanted */ (null)) } })
  const flag = new Int32Array(sab)
  let held = 0
  const start = (bytes, imports, engineHash) => {
    const instance = instantiate(bytes, imports, engineHash)
    instance.exports.__chronolog_fuel.value = 1_000_000n
    return instance
  }
  const registry = new k.JetRegistry()
  registry.register({
    jetId: 'slot-holder', version: '1', profileId: 'wasi-proc-v3', programHash: hash,
    // It answers with a bare value: the holder only keeps slots busy, its usage is never read
    /** @returns {Promise<any>} */
    async invoke(/** @type {{ runWithEngine?: any }} */ { runWithEngine }) {
      return {
        value: await runWithEngine((bytes, imports, engineHash) => {
          const nest = level => ({
            ...imports,
            wasi_snapshot_preview1: {
              ...imports.wasi_snapshot_preview1,
              fd_write: () => {
                if (level < hold) start(bytes, nest(level + 1), engineHash).exports._start()
                else { held = level; onHeld(level); Atomics.wait(flag, 0, 0) }
                return 0
              },
            },
          })
          return instantiate(bytes, nest(1), engineHash)
        }),
      }
    },
  })
  await k.executeWasiProcV3({ ...options, jetRegistry: registry })
  return held
}
