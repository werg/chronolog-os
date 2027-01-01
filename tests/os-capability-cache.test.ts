// SPDX-License-Identifier: MIT
// Regression test for `osWriteCapability()` caching: repeated read-only `runOnOs()` commands
// must reuse the cached environment policy + topic list (0 extra `vm.query` calls) while
// invalidating immediately when the OS topic state or domain bindings change.
import test from 'node:test'
import assert from 'node:assert/strict'
import { LogApplicationSession, LogService, createLog, createLogIdentity, notaryPolicy, perfCounters, resetPerfCounters } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { bindOsTopic, osWriteCapability } from '../packages/wasm-os/src/os-browser.ts'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { applyEnv, lockEnv } from '../packages/wasm-os/src/env.ts'
import type { OsApp } from '../packages/wasm-os/src/shapes.ts'

test('what was read before a change, or could not be read, is not kept as the capability', async () => {
  let writes = ['db'], changed = (_: { changedTopics: string[] }) => {}, during = () => {}, failing = false
  const app = {
    onChange(listener: typeof changed) { changed = listener; return () => {} },
    async readView() {
      const policy = { writes }
      return { topics: ['db', 'mail', 'os/dev'], release() {}, async query() {
        during()
        if (failing) throw new Error('not here yet')
        return { policy }
      } }
    },
  } as unknown as OsApp
  during = () => { during = () => {}; writes = ['mail']; changed({ changedTopics: ['os/dev'] }) }
  await osWriteCapability(app, 'os/dev')
  assert.deepEqual(await osWriteCapability(app, 'os/dev'), ['mail'], 'the policy changed while it was read')
  changed({ changedTopics: ['os/dev'] })
  failing = true
  await osWriteCapability(app, 'os/dev')
  failing = false
  assert.deepEqual(await osWriteCapability(app, 'os/dev'), ['mail'])
})

test('osWriteCapability caches environment policy across read-only commands and invalidates on policy change', async t => {
  const hostStore = new MemoryBytesStore()
  const store = new MemoryBytesStore()
  const identity = createLogIdentity()
  const host = new LogService({ identity: createLogIdentity(), store: hostStore })
  const genesis = await createLog(host, {
    finality: notaryPolicy(createLogIdentity().id),
    creator: identity,
    creatorAccountId: 'cap-cache',
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store, syncIntervalMs: 0, derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  assert.equal(await bindOsTopic(app, 'vfs', { accountsTopic: 'os/dev' }), true)
  await createOs(app, { name: 'dev', packages: {} })

  // First run claims the Unix account on `os/dev` (`stored: true`); second run is read-only and populates the cache.
  const first = await runOnOs(app, { name: 'dev', cmd: 'echo one' })
  assert.equal(first.result?.stdout, 'one\n')
  const warm = await runOnOs(app, { name: 'dev', cmd: 'echo two' })
  assert.equal(warm.result?.stdout, 'two\n')
  assert.equal(warm.stored, false)

  // Repeated read-only commands should execute 0 `vm.query` calls for osWriteCapability().
  resetPerfCounters()
  for (let i = 0; i < 4; i++) {
    const res = await runOnOs(app, { name: 'dev', cmd: `echo ${i}` })
    assert.equal(res.result?.stdout, `${i}\n`)
    assert.equal(res.stored, false)
  }
  const afterReads = perfCounters()
  assert.equal(afterReads['vm.query'] ?? 0, 0, `expected 0 vm.query calls on cached read-only runs, got ${afterReads['vm.query']}`)

  // Changing the OS environment policy (binding `db` + setting policy.writes = ['db']) must invalidate the cache.
  assert.equal(await bindOsTopic(app, 'db', { accountsTopic: 'os/dev' }), true)
  const lock = await lockEnv({
    format: 'chronolog-env/v1',
    runtime: 'wasm-os',
    packages: {},
    policy: { writes: ['db'] },
  }, { cas: app.cas })
  await applyEnv(app, { lock })
  const caps = await osWriteCapability(app, 'os/dev')
  assert.deepEqual(caps, ['db'])

  // Removing `db` from policy.writes must also invalidate immediately.
  const lockNone = await lockEnv({
    format: 'chronolog-env/v1',
    runtime: 'wasm-os',
    packages: {},
    policy: { writes: [] },
  }, { cas: app.cas })
  await applyEnv(app, { lock: lockNone })
  const capsAfter = await osWriteCapability(app, 'os/dev')
  assert.deepEqual(capsAfter, [])
})
