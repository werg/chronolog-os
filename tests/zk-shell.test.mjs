// SPDX-License-Identifier: MIT
// `zk verify` in the OS shell (docs/ZK_PROCESSES.md): the shell runs it as a derivation, and the
// session's pinned verifier answers its chronolog_proc.zk_verify call. The bundle is Chronolog's
// reference proof of a drive and pipeline run (tests/fixtures/zk).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { installStarterPackages } from '../packages/wasm-os/src/packages.mjs'
import { zkDeriveOptions } from '../packages/wasm-os/src/zk.mjs'
import { quickSettlement } from './helpers.mjs'

const bundle = readFileSync(new URL('fixtures/zk/pipeline.reference.bundle.json', import.meta.url), 'utf8')

test('zk verify in the shell answers on every replica holding the verifier and on no other', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity({ accountId: 'owner' })
  const genesis = await createLog(host, { settlement: quickSettlement(host),
    creator: identity, domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const open = async (who, derive) => {
    const app = await LogApplicationSession.open({ genesis, identity: who, host, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open(identity, { policy: { mode: 'execute' }, attest: false, ...zkDeriveOptions() })
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok)
  await app.sync()
  const name = 'dev'
  await createOs(app, { name, packages: {} })
  await installStarterPackages(app, { name, packages: ['zk'] })
  // The 300 KB bundle goes into the drive's pages in 30 KB appends: a shell run's output, which
  // records what it writes, is capped at 64 KiB.
  for (let at = 0; at < bundle.length; at += 30_000) {
    const input = { command: 'append', arguments: { path: '/proof.json', text: bundle.slice(at, at + 30_000) } }
    const part = await (await app.submit({ domain: 'os', updates: [{ topic: 'vfs', command: 'append', input }] })).materialized()
    assert.equal(part.outcome, 'accepted', part.rejectionCode)
  }
  // The verdict is written to the drive, so the run is a fact every replica folds.
  const verified = await runOnOs(app, { name, cmd: 'zk verify /mnt/proof.json --print > /mnt/verdict.txt && cat /mnt/verdict.txt' })
  assert.equal(verified.result?.exitCode, 0, verified.code ?? verified.result?.stderr)
  assert.match(verified.result.stdout, /^verified \{"format":"chronolog-wasi-process-run\/v2"/u)
  assert.match(verified.result.stdout, /ALPHA\nBETA GAMMA\nchild status 0\n/u)
  // A bundle without its blobs does not verify (changed blobs: tests/zk-processes.test.mjs).
  const stripped = JSON.stringify({ certificate: JSON.parse(bundle).certificate, blobs: {} })
  const broken = await runOnOs(app, { name, cmd: 'cat > /mnt/broken.json && zk verify /mnt/broken.json', stdin: stripped })
  assert.ok(broken.result && broken.result.exitCode !== 0, 'a bundle without its blobs must not verify')
  await app.sync()
  const state = await app.query('os/dev', null)
  const readVerdict = a => a.query('vfs', { query: 'readRange', arguments: { path: '/verdict.txt', encoding: 'utf8' } })
  assert.match(JSON.stringify(await readVerdict(app)), /verified \{/u)

  // Another executing replica with the verifier folds the same state.
  const peer = await open(createLogIdentity({ accountId: 'peer' }), { policy: { mode: 'execute' }, ...zkDeriveOptions() })
  assert.equal(peer.session.interruptedFolds.size, 0, JSON.stringify([...peer.session.interruptedFolds.values()]))
  assert.deepEqual(await peer.query('os/dev', null), state)
  assert.deepEqual(await readVerdict(peer), await readVerdict(app))
  // One without it stops at the verifying command instead of folding another verdict.
  const bare = await open(createLogIdentity({ accountId: 'bare' }), { policy: { mode: 'execute' } })
  const stopped = bare.session.interruptedFolds.get('os')
  assert.equal(stopped?.reason, 'host-fault')
  assert.match(stopped.message, /the pinned process-proof verifier is not loaded/u)
})
