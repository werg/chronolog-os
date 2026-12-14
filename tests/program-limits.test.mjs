// SPDX-License-Identifier: MIT
// An image command's own limits (createOs `programLimits`, by default from the image's manifests
// such as clang.json): a run whose command line names the command gets its memory and fuel, any
// other run keeps the OS's, and an installed package of the same name gets nothing extra.
import assert from 'node:assert/strict'
import test from 'node:test'
import binaryen from 'binaryen'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, installOsPackage, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { putWasiToolPackage } from '../packages/wasm-os/src/wasi-package.mjs'
import { quickSettlement } from './helpers.mjs'

const MIB = 1024 * 1024
const wasm = wat => {
  const module = binaryen.parseText(wat)
  const bytes = module.emitBinary()
  module.dispose()
  return bytes
}
// Grows its memory to 96 MiB: exit 0 if it could, 1 if not.
const GROW = wasm(`(module (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (func (export "_start") (call $exit (i32.eq (memory.grow (i32.const 1535)) (i32.const -1)))))`)
// Counts to 20 million: about 10^8 fuel.
const SPIN = wasm(`(module (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (func (export "_start") (local $i i32)
    (loop $l (local.set $i (i32.add (local.get $i) (i32.const 1))) (br_if $l (i32.lt_u (local.get $i) (i32.const 20000000))))
    (call $exit (i32.const 0))))`)

test('a run that names an image command gets its memory and fuel; other runs keep the OS limits', { timeout: 120_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'builder' })
  const genesis = await createLog(host, { settlement: quickSettlement(host), creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }] })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false } })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
  await app.sync()
  const ref = async (name, wasmBytes) => (await putWasiToolPackage(app.cas, { name, wasmBytes })).ref
  const packages = { big: await ref('big', GROW), grow: await ref('grow', GROW), spin: await ref('spin', SPIN), 'spin-big': await ref('spin-big', SPIN) }
  // A limit must name an image package.
  await assert.rejects(createOs(app, { name: 'dev', packages, programLimits: { cc: { maxFuel: 1, maxMemoryBytes: 64 * MIB } } }), /OS_INVALID_PROGRAM_LIMITS/)
  const limits = { maxFuel: 400_000_000, maxMemoryBytes: 128 * MIB }
  await createOs(app, { name: 'dev', packages, maxFuel: 50_000_000, programLimits: { big: limits, 'spin-big': limits } })
  const run = async cmd => {
    const ran = await runOnOs(app, { name: 'dev', cmd })
    return ran.result ?? { code: ran.code }
  }

  // Memory: the OS's 64 MiB refuses the grow, the command's 128 MiB allows it. The same bytes
  // under a name without limits are refused, and so is a run that reaches `big` without naming it.
  assert.equal((await run('big')).exitCode, 0)
  assert.equal((await run('cd /mnt && /pkg/big; echo "status=$?"')).stdout, 'status=0\n')
  assert.equal((await run('grow')).exitCode, 1)
  assert.equal((await run('n=bi; ${n}g; echo "status=$?"')).stdout, 'status=1\n')

  // Fuel: about 10^8, over the OS's 5 * 10^7 and under the command's 4 * 10^8.
  assert.equal((await run('spin-big')).exitCode, 0)
  assert.deepEqual(await run('spin; echo "status=$?"'), { code: 'os:wasi:fuel_exhausted' }, 'the OS ceiling stops the same program under another name')

  // An installed package of that name replaces the image's command, and its limits with it.
  await installOsPackage(app, { name: 'dev', pkgName: 'big', ref: packages.grow })
  assert.equal((await run('big; echo "status=$?"')).stdout, 'status=1\n')
})
