// SPDX-License-Identifier: MIT
// Differential parity test for the native Cranelift RV64GC JIT jet (`chronolog_riscv_jet.node`)
// against the canonical WebAssembly reactor (`reactor.wasm`).
//
// Checks for bit-identical `snapshot`, `ramRoot`, `result`, `reads`, and `UsageVector` across:
//   1. Full Linux boot in a derivation
//   2. Shell + 9P VFS read/write command
//   3. Compute-heavy Python workload
//   4. Cold demand-paged RAM faulting (`PAGE_MISSING` + `resume()`)
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { JetRegistry, QuickJsSandbox } from '@chronolog/materializer'
import { DEFAULT_RUNTIME_MANIFEST } from '@chronolog/protocol'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { installMachineHost, linuxBootBundle, putBootBundle } from '../packages/vm/src/machines.mjs'
import { REACTOR_WASM_PATH } from '../packages/riscv-core/ts/reactor.mjs'
import { registerRiscvMachineJet, RISCV_JET_NODE_PATH } from '../packages/riscv-core/ts/riscv-jet.mjs'

let hasArtifacts = existsSync(REACTOR_WASM_PATH) && existsSync(RISCV_JET_NODE_PATH)
if (hasArtifacts) {
  try { linuxBootBundle() } catch { hasArtifacts = false }
}

test('Cranelift RV64GC native jet matches canonical reactor.wasm bit-for-bit on boot, commands, python, and cold faults', {
  skip: !hasArtifacts && 'build Linux artifacts, reactor.wasm, and npm run build:riscv-jet first',
  timeout: 600_000,
}, async t => {
  const store = new MemoryBytesStore()
  // Keep the firmware, Alpine image and warm snapshots resident. The cold
  // case below then faults exactly the nodes selected by its proxy.
  const cas = /** @type {any} each vendored package declares its own copy of the class */ (new ContentAddressedStore({ store, maxCacheBytes: 512 * 1024 * 1024 }))
  const { emulator, host, hostImports: std } = await installMachineHost(cas)
  const { bytes: bundleBytes, profile } = linuxBootBundle()
  const bundle = await putBootBundle(cas, bundleBytes)

  const registry = new JetRegistry()
  const jet = registerRiscvMachineJet(registry, emulator)
  assert.ok(jet, 'native Cranelift RV64GC jet must register')
  let opens = 0
  const invoke = jet.invoke
  jet.invoke = (...args) => { opens++; return invoke(...args) }

  const wasmSandbox = new QuickJsSandbox({ jetRegistry: registry, auditMode: true })
  const jetSandbox = new QuickJsSandbox({ jetRegistry: registry, auditMode: false })

  t.after(() => { wasmSandbox.dispose(); jetSandbox.dispose() })

  const derive = (sandbox, inputs, useCas = cas) => sandbox.invoke({
    imports: { ...std, 'chronolog/machine-host': host },
    builtins: DEFAULT_RUNTIME_MANIFEST.builtins,
    machine: { emulators: [emulator], maxRamBytes: 1 << 30 },
    moduleSpecifier: 'chronolog/machine-host',
    exportName: 'default',
    method: 'derive',
    logId: 'a'.repeat(64),
    state: null,
    payload: { inputs, context: { drive: null, users: [{ principal: 'alice', user: 'alice', uid: 1001 }] }, emulator: `cas:sha256-${emulator}` },
    tx: { logId: 'a'.repeat(64), opId: 'b'.repeat(64), author: 'c'.repeat(64), authorTimestampMs: inputs.timeMs, operationId: 'b'.repeat(64) },
    topics: {},
    executionState: null,
    publicOnly: true,
    cas: useCas,
    casPartition: 'public',
    readOnly: false,
    maxMemoryBytes: 256 * 1024 * 1024,
    maxFuel: 1_000_000_000,
    reportUsage: true,
  })

  async function invokeDerive(sandbox, inputs, useCas) {
    const before = opens
    const result = await derive(sandbox, inputs, useCas)
    assert.ok(result.ok, result.code + ' ' + result.detail)
    assert.equal(opens > before, sandbox === jetSandbox, 'expected engine was invoked')
    assert.ok(result.usage)
    assert.equal(result.value.output.rejected, undefined, result.value.output.console)
    return result
  }

  // 1. Full Linux boot
  const bootInputs = { boot: { bundle, ramSize: 256 * 1024 * 1024, profile }, timeMs: 1_700_000_000_000, author: 'a'.repeat(64), opId: 'b'.repeat(64), maxCycles: 200_000_000_000 }
  const t0 = Date.now()
  const bootWasm = await invokeDerive(wasmSandbox, bootInputs)
  const wasmBootMs = Date.now() - t0

  const t1 = Date.now()
  const bootJet = await invokeDerive(jetSandbox, bootInputs)
  const jetBootMs = Date.now() - t1

  console.log(`# boot: reactor.wasm=${wasmBootMs} ms  cranelift-jet=${jetBootMs} ms  (${(wasmBootMs / Math.max(1, jetBootMs)).toFixed(2)}x)`)
  assert.deepEqual(bootJet.value, bootWasm.value, 'boot machine snapshot, ramRoot, and reads must be bit-identical')
  assert.deepEqual(bootJet.usage, bootWasm.usage, 'boot UsageVector must be bit-identical')

  assert.match(bootWasm.value.output.result.stdout, /CHRONOLOG_ALPINE_READY/u)
  const machine = bootWasm.value.output.machine

  // 2. Shell + VFS command
  const cmdInputs = {
    machine,
    command: { cmd: 'set -e; whoami; echo hello-jet > /mnt/jet.txt; cat /mnt/jet.txt', account: { principal: 'alice', user: 'alice', uid: 1001 } },
    timeMs: 1_700_000_010_000, author: 'a'.repeat(64), opId: 'c'.repeat(64), maxCycles: 20_000_000_000, keep: true,
  }
  const t2 = Date.now()
  const cmdWasm = await invokeDerive(wasmSandbox, cmdInputs)
  const wasmCmdMs = Date.now() - t2
  const t3 = Date.now()
  const cmdJet = await invokeDerive(jetSandbox, cmdInputs)
  const jetCmdMs = Date.now() - t3
  assert.equal(cmdWasm.value.output.result.exitCode, 0, cmdWasm.value.output.result.stderr)
  assert.equal(cmdWasm.value.output.result.stdout, 'alice\nhello-jet\n')
  assert.ok(cmdWasm.value.output.commands.some(c => c.command === 'writeFile' && c.arguments.path === '/jet.txt'))
  console.log(`# shell+vfs: reactor.wasm=${wasmCmdMs} ms  cranelift-jet=${jetCmdMs} ms  (${(wasmCmdMs / Math.max(1, jetCmdMs)).toFixed(2)}x)`)
  assert.deepEqual(cmdJet.value, cmdWasm.value, 'shell+vfs output, machine, commands, reads must be bit-identical')
  assert.deepEqual(cmdJet.usage, cmdWasm.usage, 'shell+vfs UsageVector must be bit-identical')

  // 3. Python compute workload (exercises Cranelift hot loops + Sv39 TLB fast path heavily!)
  const pyInputs = {
    machine,
    command: { cmd: "python3 -c 'print(sum(range(200000)))'", account: { principal: 'alice', user: 'alice', uid: 1001 } },
    timeMs: 1_700_000_020_000, author: 'a'.repeat(64), opId: 'd'.repeat(64), maxCycles: 20_000_000_000, keep: true,
  }
  const t4 = Date.now()
  const pyWasm = await invokeDerive(wasmSandbox, pyInputs)
  const wasmPyMs = Date.now() - t4
  const t5 = Date.now()
  const pyJet = await invokeDerive(jetSandbox, pyInputs)
  const jetPyMs = Date.now() - t5
  assert.equal(pyJet.value.output.result.exitCode, 0, pyJet.value.output.result.stderr)
  console.log(`# python sum(200k): reactor.wasm=${wasmPyMs} ms  cranelift-jet=${jetPyMs} ms  (${(wasmPyMs / Math.max(1, jetPyMs)).toFixed(2)}x)`)
  assert.equal(pyJet.value.output.result.stdout.trim(), '19999900000')
  assert.deepEqual(pyJet.value, pyWasm.value, 'python output, machine checkpoint, and reads must be bit-identical')
  assert.deepEqual(pyJet.usage, pyWasm.usage, 'python UsageVector must be bit-identical')

  // 4. Cold RAM faulting (`PAGE_MISSING` + `resume()`) on the native jet
  const ramRootHash = machine.ramRoot.replace(/^cas:sha256-/u, '')
  const ramNodes = await cas.reachable([ramRootHash])
  const hidden = new Set([...ramNodes].filter(h => h !== ramRootHash))
  let fetches = 0
  const lazyCas = new Proxy(cas, {
    get(target, prop) {
      if (prop === 'getSync') return (h, p) => (hidden.has(h) ? null : target.getSync(h, p))
      if (prop === 'getSyncView') return (h, p) => (hidden.has(h) ? null : target.getSyncView(h, p))
      if (prop === 'hasSync') return (h, p) => !hidden.has(h) && target.hasSync(h, p)
      if (prop === 'ensureLoaded') {
        return async (h, p, opts = {}) => {
          fetches++
          hidden.delete(h)
          const parent = opts.siblingsOf !== undefined ? target.getSync(opts.siblingsOf, 'any') : null
          for (const link of parent?.links ?? []) hidden.delete(link)
          return target.ensureLoaded(h, p, opts)
        }
      }
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  const t6 = Date.now()
  const faultJet = await invokeDerive(jetSandbox, cmdInputs, lazyCas)
  const jetFaultMs = Date.now() - t6
  console.log(`# cold faulting jet: ${jetFaultMs} ms (${fetches} fetches)`)
  assert.ok(fetches > 10, `expected >10 cold page fetches, got ${fetches}`)
  assert.deepEqual(faultJet.value, cmdWasm.value, 'cold faulting jet must match warm reactor.wasm bit-for-bit')
  assert.deepEqual(faultJet.usage, cmdWasm.usage, 'cold faulting jet UsageVector must match warm reactor.wasm bit-for-bit')
})
