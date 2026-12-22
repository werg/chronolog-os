// SPDX-License-Identifier: MIT
// Programs' own limits, from their packages (`tool.limits`, Chronolog's docs/WASI_PROCESSES.md,
// "Program limits"): a program gets its package's memory and fuel wherever it starts (run by the
// shell, or started by another program, as make starts cc), clamped to the OS's caps; one that uses
// its own fuel budget ends with SIGXCPU, which the shell reports as bash does and a parent sees in
// waitpid; a run's own fuel still ends a run; a program file run by its path has no limits of its
// own. The image gives its commands limits from their manifests and their imports.
// Needs the Chronolog pin with demo-run-io f6452f04 and a rebuilt chronolog-shell.wasm. Every OS run
// then starts a limited program (the shell), and a run with limits is provable only once
// Chronolog's process proofs commit packages' limits (upstream DX20): this lands with that pin.
// `proveProcess` (zk.mjs, `chronolog zk prove`) builds its own descriptor from a program's bytes,
// without packages, so its proofs do not depend on it.
import assert from 'node:assert/strict'
import test from 'node:test'
import binaryen from 'binaryen'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore, seedStandardModules, wasiProcV3BuildKey } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { COMMAND_MEMORY_BYTES, imagePackages, LEAF_COMMAND_FUEL, PREINSTALLED_FORMAT } from '../packages/wasm-os/src/preinstalled.mjs'
import { prebuildWasiToolBuilds, putWasiToolPackage, toolLimits } from '../packages/wasm-os/src/wasi-package.mjs'
import { quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'

const MIB = 1024 * 1024
const wasm = wat => {
  const module = binaryen.parseText(wat)
  const bytes = module.emitBinary()
  module.dispose()
  // binaryen copies the module out into a fresh array over a plain ArrayBuffer (BufferSource wants that)
  return /** @type {Uint8Array<ArrayBuffer>} */ (bytes)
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
// Starts /pkg/<target> as make starts cc (posix_spawn, then waitpid) and exits with its exit
// status, or 100 plus the signal that ended it.
const runner = target => {
  const path = `/pkg/${target}`
  return wasm(`(module
  (import "wasi_ext" "posix_spawn" (func $spawn (param i32 i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_ext" "waitpid" (func $wait (param i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 64) "${path}")
  (data (i32.const 128) "${target}\\00")
  (func (export "_start") (local $status i32)
    (if (call $spawn (i32.const 64) (i32.const ${path.length}) (i32.const 128) (i32.const ${target.length + 1}) (i32.const 0) (i32.const 0) (i32.const 16))
      (then (call $exit (i32.const 99))))
    (if (call $wait (i32.load (i32.const 16)) (i32.const 20) (i32.const 0)) (then (call $exit (i32.const 98))))
    (local.set $status (i32.load (i32.const 20)))
    (if (i32.and (local.get $status) (i32.const 127))
      (then (call $exit (i32.add (i32.const 100) (i32.and (local.get $status) (i32.const 127))))))
    (call $exit (i32.shr_u (local.get $status) (i32.const 8)))))`)
}

test('a package\'s limits are what the kernel admits: memory in whole pages up to 4 GiB, positive fuel, nothing else', () => {
  assert.deepEqual(toolLimits({ maxMemoryBytes: 64 * MIB }), { maxMemoryBytes: 64 * MIB })
  assert.deepEqual(toolLimits({ maxFuel: 5, maxMemoryBytes: 65536 }), { maxFuel: 5, maxMemoryBytes: 65536 })
  for (const bad of [{}, null, [], { maxFuel: 0 }, { maxFuel: 1.5 }, { maxMemoryBytes: 1000 }, { maxMemoryBytes: 66536 }, { maxMemoryBytes: 4 * 1024 * MIB + 65536 },
    { maxFuel: 1, cpu: 1 }]) {
    assert.throws(() => toolLimits(bad), /WASI_TOOL_LIMITS_INVALID/u, JSON.stringify(bad))
  }
})

test('a prebuilt tool build is pinned under its build key, and a program that cannot be built fails loudly', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const builds = present(await prebuildWasiToolBuilds(cas, GROW, { maxMemoryBytes: 64 * MIB }))
  const sourceHash = Buffer.from(await crypto.subtle.digest('SHA-256', GROW)).toString('hex')
  assert.deepEqual(Object.keys(builds), [wasiProcV3BuildKey(sourceHash, { maxMemoryBytes: 64 * MIB, lowering: 'none' })])
  assert.match(builds[Object.keys(builds)[0]], /^cas:sha256-[0-9a-f]{64}$/u)
  // Nearest rejected case: bytes that are no Wasm module never yield a package without its pins.
  await assert.rejects(prebuildWasiToolBuilds(cas, new Uint8Array([0, 97, 115, 109, 9, 9, 9, 9])), /^Error: WASI_PREBUILD_FAILED:none:[0-9a-f]{64}: /u)
})

test('the image gives a command its index\'s limits, else 64 MiB and, when it cannot start others, a fuel budget', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const files = { 'leaf/bin/grow': GROW, 'spawner/bin/make': runner('cc'), 'big/bin/spin': SPIN }
  const pkg = (attr, name, limits) => ({ attr, pname: attr, version: '1', data: [], commands: [{ name, ...(limits ? { limits } : {}) }] })
  const index = { format: PREINSTALLED_FORMAT, packages: [pkg('leaf', 'grow'), pkg('spawner', 'make'), pkg('big', 'spin', { maxFuel: 7 })] }
  const map = await imagePackages(cas, { index, readFile: async path => files[path] ?? null })
  const expected = async (attr, name, bytes, limits) => (await putWasiToolPackage(cas, { name, version: '1', wasmBytes: bytes, binName: name,
    description: `${attr} 1 (nixpkgs ${attr})`, limits })).ref
  assert.equal(map.grow, await expected('leaf', 'grow', GROW, { maxMemoryBytes: COMMAND_MEMORY_BYTES, maxFuel: LEAF_COMMAND_FUEL }))
  assert.equal(map.make, await expected('spawner', 'make', runner('cc'), { maxMemoryBytes: COMMAND_MEMORY_BYTES }),
    'a program that starts others has no fuel budget, so its children keep theirs')
  assert.equal(map.spin, await expected('big', 'spin', SPIN, { maxFuel: 7 }), 'an index entry sets its own limits')
  await assert.rejects(imagePackages(cas, { index: { ...index, packages: [pkg('big', 'spin', { cpu: 1 })] },
    readFile: async path => files[path] ?? null }), /WASI_TOOL_LIMITS_INVALID/u)
})

test('each program runs within its package\'s limits wherever it starts, clamped to the OS caps', { timeout: 180_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: identity, creatorAccountId: 'builder',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev', 'os/small'] }] })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false } })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
  await app.sync()
  const ref = async (name, wasmBytes, /** @type {{ maxFuel?: number, maxMemoryBytes?: number } | null} */ limits = null) => (await putWasiToolPackage(app.cas, { name, wasmBytes, limits })).ref
  const packages = {
    grow: await ref('grow', GROW),
    'grow-small': await ref('grow-small', GROW, { maxMemoryBytes: 64 * MIB }),
    'grow-big': await ref('grow-big', GROW, { maxMemoryBytes: 128 * MIB }),
    spin: await ref('spin', SPIN),
    'spin-limited': await ref('spin-limited', SPIN, { maxFuel: 50_000_000 }),
    // A starter with little memory and no fuel budget: its children keep their own limits.
    'make-grow': await ref('make-grow', runner('grow-big'), { maxMemoryBytes: 2 * 65536 }),
    'make-grow-small': await ref('make-grow-small', runner('grow-small')),
    'make-spin': await ref('make-spin', runner('spin-limited')),
  }
  await createOs(app, { name: 'dev', packages })
  await createOs(app, { name: 'small', packages, maxMemoryBytes: 80 * MIB })
  const run = async (cmd, /** @type {{ name?: string, maxFuel?: number | null }} */ { name = 'dev', maxFuel = null } = {}) => {
    const ran = await runOnOs(app, { name, cmd, ...(maxFuel !== null ? { maxFuel } : {}) })
    return /** @type {Exclude<typeof ran.result, null | undefined>} a run without a result fails the reads below */ (ran.result ?? { code: ran.code })
  }
  const status = async (cmd, options) => (await run(`${cmd}; echo "status=$?"`, options)).stdout

  // Memory: the package's own maximum, wherever the program starts; the OS's cap without one.
  assert.equal(await status('grow'), 'status=0\n')
  assert.equal(await status('grow-small'), 'status=1\n')
  assert.equal(await status('grow-big'), 'status=0\n')
  assert.equal(await status('make-grow'), 'status=0\n', 'a child started by a program gets its own package\'s memory')
  assert.equal(await status('make-grow-small'), 'status=1\n')
  // Clamped, not refused: the same package in an OS with an 80 MiB cap runs, and cannot grow to 96.
  assert.equal(await status('grow-big', { name: 'small' }), 'status=1\n')

  // Fuel: a program that uses its own budget ends with SIGXCPU; the shell reports it as bash does,
  // and a parent sees the signal in waitpid. Without a budget the same bytes finish.
  const killed = await run('spin-limited; echo "status=$?"')
  assert.equal(killed.stdout, 'status=152\n')
  assert.match(killed.stderr, /^sh: spin-limited: CPU time limit exceeded$/mu)
  assert.equal(await status('make-spin'), 'status=124\n')
  assert.equal(await status('spin'), 'status=0\n')
  // A run's own fuel ends the run.
  assert.deepEqual(await run('spin', { maxFuel: 50_000_000 }), { code: 'os:wasi:fuel_exhausted' })

  // A program file run by its path has no limits of its own.
  const copied = await run('cp /pkg/spin-limited/bin/spin-limited.wasm /mnt/spin.wasm && cd /mnt && ./spin.wasm; echo "status=$?"')
  assert.equal(copied.stdout, 'status=0\n', copied.stderr)
})
