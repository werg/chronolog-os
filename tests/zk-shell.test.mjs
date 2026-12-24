// SPDX-License-Identifier: MIT
// `zk verify` in the OS shell (docs/ZK_PROCESSES.md): the shell runs it as a derivation, and
// the runtime answers its chronolog_proc.zk_verify call: no process proof is taken at present. The
// bundle is Chronolog's reference proof of a drive and pipeline run (tests/fixtures/zk).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, casRef, putBlobDag, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { installStarterPackages } from '../packages/wasm-os/src/packages.mjs'
import { zkDeriveOptions } from '../packages/wasm-os/src/zk.mjs'
import { quickSettlement } from './helpers.mjs'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.mjs'

const bundle = readFileSync(new URL('fixtures/zk/pipeline.reference.bundle.json', import.meta.url), 'utf8')

test('zk verify in the shell refuses a process proof alike on every replica, with the verifier or without', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'owner', domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const open = async (who, derive) => {
    const app = await LogApplicationSession.open({ genesis, identity: who, host, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open(identity, { policy: { mode: 'execute' }, attest: false, ...zkDeriveOptions() })
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await app.sync()
  const name = 'dev'
  await createOs(app, { name, packages: {} })
  await installStarterPackages(app, { name, packages: ['zk'] })
  // The 300 KB bundle goes into the drive by reference, in one write.
  const { hash } = await putBlobDag(app.cas, new TextEncoder().encode(bundle), 'public')
  const input = { command: 'writeFile', arguments: { path: '/proof.json', casRef: casRef(hash) } }
  const put = await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input }] })).materialized()
  assert.equal(put.outcome, 'accepted', put.rejectionCode ?? undefined)
  // The refusal is written to the drive, so the run is a fact every replica folds.
  const verified = await runOnOs(app, { name, cmd: 'zk verify /mnt/proof.json --print 2> /mnt/verdict.txt; echo "exit $?"; cat /mnt/verdict.txt' })
  assert.equal(verified.result?.exitCode, 0, verified.code ?? verified.result?.stderr)
  assert.equal(verified.result.stdout, 'exit 1\nzk: receipt does not verify\n')
  // A bundle without its blobs does not verify (changed blobs: tests/zk-processes.test.mjs).
  const stripped = JSON.stringify({ certificate: JSON.parse(bundle).certificate, blobs: {} })
  const broken = await runOnOs(app, { name, cmd: 'cat > /mnt/broken.json && zk verify /mnt/broken.json', stdin: stripped })
  assert.ok(broken.result && broken.result.exitCode !== 0, 'a bundle without its blobs must not verify')
  await app.sync()
  const state = await app.query('os/dev', null)
  const readVerdict = a => a.query('vfs', { query: 'readRange', arguments: { path: '/verdict.txt', encoding: 'utf8' } })
  assert.match(JSON.stringify(await readVerdict(app)), /zk: receipt does not verify/u)

  // Another executing replica folds the same state, with the verifier or without it.
  for (const verifier of [zkDeriveOptions(), {}]) {
    const peer = await open(createLogIdentity(), { policy: { mode: 'execute' }, ...verifier })
    assert.equal(peer.session.interruptedFolds.size, 0, JSON.stringify([...peer.session.interruptedFolds.values()]))
    assert.deepEqual(await peer.query('os/dev', null), state)
    assert.deepEqual(await readVerdict(peer), await readVerdict(app))
  }
})
