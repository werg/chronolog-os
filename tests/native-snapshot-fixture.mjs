import { createHash } from 'node:crypto'
import binaryen from 'binaryen'
const PAGE = 65_536
const hash = value => createHash('sha256').update(value).digest('hex')

// Small, actual Asyncify module for exercising the real adapter's admission and
// cold reconstruction path. This tests that path, not Linux or an accepted guest
// compiler. Real source-built Linux remains covered by the pinned kernel gates.
export function nativeSnapshotFixture(/** @type {{ maximumPages?: number, trapAt?: number | null }} */ { maximumPages = 2, trapAt = null } = {}) {
  const module = binaryen.parseText(`(module
    (import "env" "memory" (memory 1 ${maximumPages} shared))
    (import "ledger" "fuel" (global $fuel (mut i64)))
    (import "ledger" "depth" (global $depth (mut i32)))
    (import "ledger" "poll" (func $poll))
    (global $current_task (export "current_task") (mut i32) (i32.const 0))
    (global $poll_enabled (export "poll_enabled") (mut i32) (i32.const 0))
    (export "__chronolog_fuel" (global $fuel))
    (export "__chronolog_depth" (global $depth))
    (func (export "boot")
      (loop $again
        (i32.store (i32.const 0) (i32.add (i32.load (i32.const 0)) (i32.const 1)))
        ${trapAt === null ? "" : `(if (i32.eq (i32.load (i32.const 0)) (i32.const ${trapAt})) (then unreachable))`}
        (global.set $fuel (i64.sub (global.get $fuel) (i64.const 1)))
        (if (i64.lt_s (global.get $fuel) (i64.const 0)) (then unreachable))
        (call $poll)
        (br $again))))`)
  const passKeys = ['asyncify-imports', 'asyncify-in-secondary-memory', 'asyncify-secondary-memory-size']
  const prior = passKeys.map(key => binaryen.getPassArgument(key))
  try {
    module.setFeatures(binaryen.Features.All)
    binaryen.setPassArgument('asyncify-imports', 'ledger.poll')
    binaryen.setPassArgument('asyncify-in-secondary-memory', '1')
    binaryen.setPassArgument('asyncify-secondary-memory-size', '1')
    module.runPasses(['asyncify'])
    module.addMemoryExport('asyncify_memory', 'stack')
    const globals = []
    for (let index = 0; index < module.getNumGlobals(); index++) {
      const info = binaryen.getGlobalInfo(module.getGlobalByIndex(index))
      if (!info.mutable || info.init === 0) continue
      const name = `saved_${index}`
      module.addGlobalExport(info.name, name); globals.push(name)
    }
    const bytes = new Uint8Array(module.emitBinary())
    const exports = Array.from({ length: module.getNumExports() }, (_, index) => binaryen.getExportInfo(module.getExportByIndex(index)))
    const savedAlias = internal => globals.find(name => exports.some(item => item.name === name && item.value === internal))
    const getter = binaryen.getExportInfo(module.getExport('asyncify_get_state'))
    // a `global.get` body: binaryen's ExpressionInfo declares no `name`, the global.get one has it
    const state = /** @type {any} */ (binaryen.getExpressionInfo(binaryen.getFunctionInfo(module.getFunction(getter.value)).body)).name
    const program = {
      hash: hash(bytes), sourceHash: hash(bytes), bytes, module: new WebAssembly.Module(bytes),
      transform: 'test-native-continuation/v1', maxMemoryBytes: maximumPages * PAGE, maxFuelDebit: 1,
      constructorFuelLimit: 1000, stackPages: 1, stackExport: 'stack', pollEnabledExport: 'poll_enabled',
      fuelImport: { module: 'ledger', name: 'fuel' }, depthImport: { module: 'ledger', name: 'depth' },
      pollImport: { module: 'ledger', name: 'poll' }, globals, mutable: [{ internal: 'current_task', exported: 'current_task' }],
      inventory: { tables: [], asyncifyStateGlobal: savedAlias(state), pollEnabledGlobal: savedAlias('poll_enabled') },
    }
    return { programs: { kernel: program, user: { ...program, maxMemoryBytes: 256 * PAGE } },
      boot: { initialPages: 1, maximumPages, guestSliceFuel: 100, bootTaskAddress: 4,
        deviceTree: new Uint8Array(), initcpio: new Uint8Array(), initramfs: new Uint8Array(), initcpioAddress: 0,
        clock: { epochNs: 0n, incrementPerReadNs: 1n } } }
  } finally {
    module.dispose(); passKeys.forEach((key, index) => binaryen.setPassArgument(key, prior[index]))
  }
}
