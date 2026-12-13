// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import binaryen from 'binaryen'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { installOsPackageFromVfs } from '../packages/wasm-os/src/install-built.mjs'
import { quickSettlement } from './helpers.mjs'

test('install exactly the reviewed /mnt bytes as a public WASI package in one fact', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'builder' })
  const genesis = await createLog(host, { settlement: quickSettlement(host),
    creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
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
  await assert.rejects(installOsPackageFromVfs(app, { ...opts, path: '/mnt/../etc/test.wasm' }), /OS_BUILD_PATH_INVALID/)
  await assert.rejects(installOsPackageFromVfs(app, { ...opts, sha256: '0'.repeat(64) }), /OS_BUILD_DIGEST_MISMATCH/)
  const installed = await installOsPackageFromVfs(app, opts)
  assert.match(installed.ref, /^cas:sha256-[a-f0-9]{64}$/u)
  const result = await runOnOs(app, { name, cmd: 'seven' })
  assert.equal(result.result?.exitCode, 7, result.code ?? result.result?.stderr)

  // libchronolog-posix's process imports are admitted; any other host import is not.
  const stage = async (wat, file) => {
    const mod = binaryen.parseText(wat)
    const bin = mod.emitBinary()
    mod.dispose()
    const staged = await runOnOs(app, { name, cmd: 'base64 -d > /mnt/' + file, stdin: Buffer.from(bin).toString('base64') })
    assert.equal(staged.result?.exitCode, 0, staged.code ?? staged.result?.stderr)
    return { path: '/mnt/' + file, sha256: createHash('sha256').update(bin).digest('hex') }
  }
  const guest = (module, field) => `(module (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (import "${module}" "${field}" (func $ids (param i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start") (drop (call $ids (i32.const 8))) (call $exit (i32.add (i32.load (i32.const 8)) (i32.const 40)))))`
  for (const [module, field] of [['wasi_ext', 'mmap_shared'], ['chronolog_proc', 'proc_ids'], ['env', 'proc_ids']]) {
    const denied = await stage(guest(module, field), 'denied.wasm')
    await assert.rejects(installOsPackageFromVfs(app, { ...denied, pkgName: 'denied' }), /OS_BUILD_ABI_INVALID/, `${module}.${field}`)
  }
  // The runtime instrumenter accepts wasi_ext.munmap with this signature, so only the
  // install guard's POSIX allowlist can refuse it.
  const munmap = await stage(`(module (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (import "wasi_ext" "munmap" (func $unmap (param i32 i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start") (drop (call $unmap (i32.const 0) (i32.const 0))) (call $exit (i32.const 0))))`, 'munmap.wasm')
  await assert.rejects(installOsPackageFromVfs(app, { ...munmap, pkgName: 'munmap' }), /OS_BUILD_ABI_INVALID/, 'only the POSIX process imports are admitted: wasi_ext.munmap')
  const ids = await stage(guest('wasi_ext', 'proc_ids'), 'ids.wasm')
  await installOsPackageFromVfs(app, { ...ids, pkgName: 'ids' })
  const own = await runOnOs(app, { name, cmd: 'ids' })
  assert.equal(own.result?.exitCode, 41, 'the shell runs the command as process 1')
})

test('install a module larger than a run records inline, which the drive keeps by reference', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'builder' })
  const genesis = await createLog(host, { settlement: quickSettlement(host),
    creator: identity, domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false } })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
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
  assert.match(stat.ref, /^cas:sha256-[a-f0-9]{64}$/u)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await installOsPackageFromVfs(app, { pkgName: 'nine', path: '/mnt/large.wasm', sha256 })
    .catch(error => assert.fail('a module stored by reference must install: ' + error.message))
  assert.equal((await runOnOs(app, { name, cmd: 'nine' })).result?.exitCode, 9)
})

test('a private environment cannot export its build into a public package DAG', async () => {
  const app = { sync: async () => {}, session: {
    domains: [{ domain: 'os', label: 'team' }], domainOfTopic: () => 'os',
    queryFinal: () => assert.fail('private input read'),
  } }
  await assert.rejects(installOsPackageFromVfs(app, {
    pkgName: 'test', path: '/mnt/test.wasm', sha256: '0'.repeat(64),
  }), /OS_BUILD_PRIVATE/)
})

test('install-built admits standardized exceptions only with an explicit OS profile and private tags', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'builder' })
  const genesis = await createLog(host, { settlement: quickSettlement(host),
    creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev', 'os/eh'] }],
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
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
  await app.sync()
  const exceptions = 'wasm-eh-v1'
  await createOs(app, { name: 'dev' })
  await assert.rejects(createOs(app, { name: 'eh', exceptions: 'legacy' }), /OS_EXCEPTIONS_PROFILE_INVALID/)
  await createOs(app, { name: 'eh', exceptions })

  const { wasmEhGuest } = await import('./wasm-eh-fixture.mjs')
  async function stage(bytes, file) {
    const path = '/mnt/' + file
    const built = await runOnOs(app, { name: 'eh', cmd: 'base64 -d > ' + path, stdin: Buffer.from(bytes).toString('base64') })
    assert.equal(built.result?.exitCode, 0, built.code ?? built.result?.stderr)
    return { pkgName: 'caught', path, sha256: createHash('sha256').update(bytes).digest('hex') }
  }
  const opts = await stage(wasmEhGuest(), 'caught.wasm')
  const exported = await stage(wasmEhGuest({ exportTag: true }), 'exported.wasm')
  // Every write this device folded, settled or not: the install reports its own write's outcome
  // and does not wait for the log's watermark
  const factCount = async () => {
    const view = await app.readView()
    try {
      return new Set((await view.readEvents({ topics: ['os/eh'], limit: 1000 })).events.map(e => e.opId)).size
    } finally {
      view.release()
    }
  }
  const before = await factCount()
  await assert.rejects(installOsPackageFromVfs(app, opts), /OS_BUILD_ABI_INVALID/, 'default profile rejects exceptions')
  await assert.rejects(installOsPackageFromVfs(app, { ...opts, name: 'eh', exceptions: 'legacy' }), /OS_EXCEPTIONS_PROFILE_INVALID/)
  await assert.rejects(installOsPackageFromVfs(app, { ...exported, name: 'eh', exceptions }), /OS_BUILD_ABI_INVALID/, 'exported tag rejected')
  assert.equal(await factCount(), before)
  const installed = await installOsPackageFromVfs(app, { ...opts, name: 'eh', exceptions })
  assert.match(installed.ref, /^cas:sha256-[a-f0-9]{64}$/u)
  assert.equal(await factCount(), before + 1)

  const reopened = await open()
  t.after(() => reopened.close())
  await reopened.sync()
  for (const session of [app, reopened]) {
    const result = await runOnOs(session, { name: 'eh', cmd: 'caught' })
    assert.equal(result.result?.exitCode, 0, result.code ?? result.result?.stderr)
    assert.equal(result.result.stdout, 'EH\n')
  }
})
