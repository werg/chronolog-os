// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import binaryen from 'binaryen'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { installOsPackageFromVfs } from '../packages/wasm-os/src/install-built.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

test('install exactly the reviewed /mnt bytes as a public WASI package in one fact', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'builder',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await app.sync()
  const name = 'dev'
  await createOs(app, { name })
  const module = binaryen.parseText('(module (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32))) (memory (export "memory") 1) (func (export "_start") (call $exit (i32.const 7))))')
  const bytes = module.emitBinary()
  module.dispose()
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const cmd = 'base64 -d > /mnt/test.wasm'
  const built = await runOnOs(app, { name, cmd, stdin: Buffer.from(bytes).toString('base64') })
  assert.equal(built.result?.exitCode, 0, built.code ?? built.result?.stderr)
  const opts = { pkgName: 'seven', path: '/mnt/test.wasm', sha256 }
  await assert.rejects(installOsPackageFromVfs(app, { ...opts, sha256: '0'.repeat(64) }), /OS_BUILD_DIGEST_MISMATCH/)
  const installed = await installOsPackageFromVfs(app, opts)
  assert.match(installed.ref, /^cas:sha256-[a-f0-9]{64}$/u)
  const result = await runOnOs(app, { name, cmd: 'seven' })
  assert.equal(result.result?.exitCode, 7, result.code ?? result.result?.stderr)

  // libchronolog-posix's process imports are admitted; any other host import is not.
  const stage = async (wat: string, file: string) => {
    const mod = binaryen.parseText(wat)
    const bin = mod.emitBinary()
    mod.dispose()
    const staged = await runOnOs(app, { name, cmd: 'base64 -d > /mnt/' + file, stdin: Buffer.from(bin).toString('base64') })
    assert.equal(staged.result?.exitCode, 0, staged.code ?? staged.result?.stderr)
    return { path: '/mnt/' + file, sha256: createHash('sha256').update(bin).digest('hex') }
  }
  const guest = (module: string, field: string) => `(module (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (import "${module}" "${field}" (func $ids (param i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start") (drop (call $ids (i32.const 8))) (call $exit (i32.add (i32.load (i32.const 8)) (i32.const 40)))))`
  await assert.rejects(installOsPackageFromVfs(app, { ...await stage(guest('chronolog_proc', 'proc_ids'), 'denied.wasm'), pkgName: 'denied' }),
    /OS_BUILD_ABI_INVALID/, 'a package gets no kernel imports')
  await assert.rejects(installOsPackageFromVfs(app, { ...await stage(guest('wasi_ext', 'no_such_call'), 'unknown.wasm'), pkgName: 'unknown' }),
    /OS_BUILD_ABI_INVALID/, 'a call the runtime does not have')
  const ids = await stage(guest('wasi_ext', 'proc_ids'), 'ids.wasm')
  await installOsPackageFromVfs(app, { ...ids, pkgName: 'ids' })
  const own = await runOnOs(app, { name, cmd: 'ids' })
  // As one of the image's: the shell is process 1 and stays, for it still says in which folder it ended
  assert.equal(own.result?.exitCode, 42, 'a process that the shell starts')
})

test('install a module larger than a run records inline, which the drive keeps by reference', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'builder', domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false } })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await app.sync()
  const name = 'dev'
  await createOs(app, { name, packages: {} })
  // 20 KB of data: over the 16 KiB a run records inline.
  const module = binaryen.parseText(`(module (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1) (data (i32.const 0) "${'ab'.repeat(10_000)}")
    (func (export "_start") (call $exit (i32.const 9))))`)
  const bytes = module.emitBinary()
  module.dispose()
  assert.ok(bytes.length > 16 * 1024)
  const staged = await runOnOs(app, { name, cmd: 'base64 -d > /mnt/large.wasm', stdin: Buffer.from(bytes).toString('base64') })
  assert.equal(staged.result?.exitCode, 0, staged.code ?? staged.result?.stderr)
  const stat = await app.query('vfs', { query: 'stat', arguments: { path: '/large.wasm' } })
  assert.equal(stat.pageRoot, null)
  assert.match(stat.ref as string, /^cas:sha256-[a-f0-9]{64}$/u)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await installOsPackageFromVfs(app, { pkgName: 'nine', path: '/mnt/large.wasm', sha256 })
    .catch(error => assert.fail('a module stored by reference must install: ' + error.message))
  assert.equal((await runOnOs(app, { name, cmd: 'nine' })).result?.exitCode, 9)
})

test('a command named c++ installs and runs, and the shell runs a program file by its path as POSIX shells do', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'builder', domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false } })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await app.sync()
  const name = 'dev'
  await createOs(app, { name, packages: {} })
  // Copies up to 64 bytes of stdin to stdout and exits with its argument count.
  const module = binaryen.parseText(`(module
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "args_sizes_get" (func $sizes (param i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1)
    (func (export "_start")
      (i32.store (i32.const 0) (i32.const 64)) (i32.store (i32.const 4) (i32.const 64))
      (drop (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)))
      (i32.store (i32.const 4) (i32.load (i32.const 8)))
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
      (drop (call $sizes (i32.const 16) (i32.const 20)))
      (call $exit (i32.load (i32.const 16)))))`)
  const bytes = module.emitBinary()
  module.dispose()
  const sh = async (cmd: string) => {
    const run = await runOnOs(app, { name, cmd })
    assert.ok(run.result, run.code)
    return run.result
  }
  const staged = await runOnOs(app, { name, cmd: 'mkdir -p /mnt/bin /mnt/sub && base64 -d > /mnt/bin/tool', stdin: Buffer.from(bytes).toString('base64') })
  assert.equal(staged.result?.exitCode, 0, staged.code ?? staged.result?.stderr)
  const sha256 = createHash('sha256').update(bytes).digest('hex')

  await installOsPackageFromVfs(app, { name, pkgName: 'c++', path: '/mnt/bin/tool', sha256 })
  const plus = await sh('printf in | c++ a b')
  assert.deepEqual([plus.stdout, plus.exitCode], ['in', 3])

  // A command with a slash runs that file, resolved against the working directory, with its
  // arguments, stdin and output; argv[0] is the word as typed.
  for (const cmd of ['printf hi | /mnt/bin/tool a b', 'cd /mnt && printf hi | ./bin/tool a b', 'cd /mnt/sub && printf hi | ../bin/tool a b']) {
    const ran = await sh(cmd)
    assert.deepEqual([ran.stdout, ran.stderr, ran.exitCode], ['hi', '', 3], cmd)
  }
  // The nearest refusals: no such file (127), a file that is not executable and a directory (126).
  const missing = await sh('/mnt/bin/none; echo "status=$?"')
  assert.equal(missing.stdout, 'status=127\n')
  assert.match(missing.stderr, /\/mnt\/bin\/none: No such file or directory/u)
  const text = await sh('printf "#!/bin/sh\\n" > /mnt/bin/script && /mnt/bin/script; echo "status=$?"')
  assert.equal(text.stdout, 'status=126\n')
  assert.match(text.stderr, /\/mnt\/bin\/script: Permission denied/u)
  const dir = await sh('cd /mnt && ./bin; echo "status=$?"')
  assert.equal(dir.stdout, 'status=126\n')
})

test('a private environment cannot export its build into a public package DAG', async () => {
  const app = { caughtUp: async () => {}, session: {
    domains: [{ domain: 'os', privacy: { content: { group: 'team' } } }], domainOfTopic: () => 'os',
    queryFinal: () => assert.fail('private input read'),
  } }
  await assert.rejects(installOsPackageFromVfs(app as unknown as import('../packages/wasm-os/src/shapes.ts').Session, {
    pkgName: 'test', path: '/mnt/test.wasm', sha256: '0'.repeat(64),
  }), /OS_BUILD_PRIVATE/)
})

test('install-built admits a program with exceptions, whether or not it shares its tag with libraries', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'builder',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const store = new MemoryBytesStore()
  const open = () => LogApplicationSession.open({
    genesis, identity, host, store, syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  const app = await open()
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await app.sync()
  await createOs(app, { name: 'dev' })

  const { wasmEhGuest } = await import('./wasm-eh-fixture.ts')
  async function stage(bytes: Uint8Array, file: string) {
    const path = '/mnt/' + file
    const built = await runOnOs(app, { name: 'dev', cmd: 'base64 -d > ' + path, stdin: Buffer.from(bytes).toString('base64') })
    assert.equal(built.result?.exitCode, 0, built.code ?? built.result?.stderr)
    return { pkgName: 'caught', path, sha256: createHash('sha256').update(bytes).digest('hex') }
  }
  const opts = await stage(wasmEhGuest(), 'caught.wasm')
  const shared = { ...await stage(wasmEhGuest({ exportTag: true }), 'shared.wasm'), pkgName: 'shared' }
  // Every write this device folded, settled or not: the install reports its own write's outcome
  // and does not wait for the log's watermark
  const factCount = async () => {
    const view = await app.readView()
    try {
      return new Set((await view.readEvents({ topics: ['os/dev'], limit: 1000 })).events.map(e => e.opId)).size
    } finally {
      view.release()
    }
  }
  const before = await factCount()
  const installed = await installOsPackageFromVfs(app, opts)
  assert.match(installed.ref, /^cas:sha256-[a-f0-9]{64}$/u)
  assert.equal(await factCount(), before + 1)
  await installOsPackageFromVfs(app, shared)

  const reopened = await open()
  t.after(() => reopened.close())
  await reopened.caughtUp()
  for (const session of [app, reopened]) for (const cmd of ['caught', 'shared']) {
    const result = await runOnOs(session, { name: 'dev', cmd })
    assert.equal(result.result?.exitCode, 0, result.code ?? result.result?.stderr)
    assert.equal(result.result.stdout, 'EH\n')
  }
})
