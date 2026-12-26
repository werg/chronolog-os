// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, installOsPackage, runOnOs } from '../packages/wasm-os/src/os.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

test('compile, inspect, verify and install a WASI command from WAT in the sandbox', async t => {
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
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })
  const wasmBytes = readFileSync(new URL('../packages/wasm-os-tools/artifacts/wasm-tools.wasm', import.meta.url))
  await installOsPackage(app, { name: 'dev', pkgName: 'wasm-tools', wasmBytes })
  const run = async (cmd: string, stdin: string | null = null, code = 0) => {
    const op = await runOnOs(app, { name: 'dev', cwd: '/mnt', cmd, stdin })
    assert.equal(op.result?.exitCode, code, [cmd, op.code, op.result?.stderr].join(' '))
    return op.result
  }
  const wat = String.raw`(module
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 0) "\10\00\00\00\03\00\00\00")
    (data (i32.const 16) "ok\0a")
    (func (export "_start")
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))))`
  await run('mkdir work && cd work && cat > tool.wat && wasm-tools parse tool.wat -o tool.wasm', wat)
  await run('wasm-tools validate work/tool.wasm')
  const text = await run('wasm-tools print work/tool.wasm')
  assert.match(text.stdout, /wasi_snapshot_preview1/u)
  assert.match(text.stdout, /_start/u)
  await run('wasm-tools parse - | wasm-tools validate -', text.stdout)
  const invalid = await run('wasm-tools parse -o work/tool.wasm', '(module (func (result i32)))', 1)
  assert.match(invalid.stderr, /wasm-tools:/u)
  // Failed conversion must leave the previously compiled binary intact.
  const output = await run('base64 work/tool.wasm')
  const bytes = Buffer.from(output.stdout.trim(), 'base64')
  assert.equal(WebAssembly.validate(bytes), true)
  await installOsPackage(app, { name: 'dev', pkgName: 'hello', wasmBytes: bytes })
  assert.equal((await run('hello')).stdout, 'ok\n')
})
