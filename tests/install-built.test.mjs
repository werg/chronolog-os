// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import binaryen from 'binaryen'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { installOsPackageFromVfs } from '../packages/wasm-os/src/install-built.mjs'

test('install exactly the reviewed /mnt bytes as a public WASI package in one fact', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'builder' })
  const genesis = await createLog(host, {
    creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev'], order: 'arrival' }],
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
