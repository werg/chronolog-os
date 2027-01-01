// SPDX-License-Identifier: MIT
// A page whose content only its members read: what an OS stores there is theirs alone.
import assert from 'node:assert/strict'
import test from 'node:test'
import binaryen from 'binaryen'
import { admitPrincipal, createLog, createLogIdentity, generateEpochKey, groupEpoch, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { installOsPackage } from '../packages/wasm-os/src/os-browser.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'

const GROUP = 'a1'.repeat(32)

async function privatePage(t: test.TestContext) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const ann = createLogIdentity(), bob = createLogIdentity(), key = generateEpochKey()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: ann, creatorAccountId: 'ann',
    settings: { '/': { readers: { group: GROUP } } },
    initialGroups: [groupEpoch(GROUP, key)] })
  await admitPrincipal(host, genesis.logId, { admitter: ann, principalHex: bob.publicKeyHex, role: 'writer', accountId: 'bob' })
  const open = async (identity: ReturnType<typeof createLogIdentity>) => {
    const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' } } })
    t.after(() => app.close())
    app.session.setGroupKey(GROUP, key)
    await app.sync()
    return app
  }
  const app = await open(ann)
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await app.sync()
  await createOs(app, { name: 'dev', packages: {} })
  return { host, app, bob: () => open(bob) }
}

const SECRET = 'only for the members of this page'
/** A program that prints SECRET. */
function secretProgram() {
  const module = binaryen.parseText(`(module (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1) (data (i32.const 64) "${SECRET}")
    (func (export "_start") (i32.store (i32.const 0) (i32.const 64)) (i32.store (i32.const 4) (i32.const ${SECRET.length}))
      (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))))`)
  const bytes = module.emitBinary()
  module.dispose()
  return bytes
}

test('a program installed on a private page runs for its members, and none of it is public', async t => {
  const { app, bob } = await privatePage(t)
  const { ref, wasmRef } = await installOsPackage(app, { name: 'dev', pkgName: 'secret', wasmBytes: secretProgram() })
  assert.ok(wasmRef)
  assert.equal((await runOnOs(app, { name: 'dev', cmd: 'secret' })).result?.stdout, SECRET)
  await app.sync()
  const other = await bob()
  assert.equal((await runOnOs(other, { name: 'dev', cmd: 'secret' })).result?.stdout, SECRET)
  for (const each of [app, other]) {
    for (const part of [ref, wasmRef]) assert.equal(await each.cas.get(part.slice(11), 'public'), null, 'not in the open')
  }
  await assert.rejects(installOsPackage(app, { name: 'dev', pkgName: 'broken', wasmBytes: Uint8Array.of(1, 2, 3) }), (error: { code?: string }) => /^WASM_/u.test(error.code ?? ''))
})
