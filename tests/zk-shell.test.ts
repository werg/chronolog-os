// SPDX-License-Identifier: MIT
// `zk verify` in the OS shell (docs/ZK_PROCESSES.md): the shell runs it as a derivation, and
// the runtime answers its chronolog_proc.zk_verify call with the pinned verifier, which no replica is
// given. The proof is of the image's `base64` (tests/fixtures/zk).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore, casRef, putBlobDag, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { installStarterPackages } from '../packages/wasm-os/src/packages.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

const bundle = readFileSync(new URL('fixtures/zk/base64.reference.bundle.json', import.meta.url), 'utf8')

test('zk verify in the shell accepts a real process proof and refuses a changed one, alike on every replica', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'owner', domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const open = async (who: ReturnType<typeof createLogIdentity>, derive: NonNullable<Parameters<typeof LogApplicationSession.open>[0]['derive']>) => {
    const app = await LogApplicationSession.open({ genesis, identity: who, host, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive })
    t.after(() => app.close())
    await app.sync()
    return app
  }
  const app = await open(identity, { policy: { mode: 'execute' }, attest: false })
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS } })).ok)
  await app.sync()
  const name = 'dev'
  await createOs(app, { name, packages: {} })
  await installStarterPackages(app, { name, packages: ['zk'] })
  // The bundles go into the drive by reference, one write each. The changed one has a byte of its receipt flipped.
  const real = JSON.parse(bundle), { receiptRef } = real.certificate.proof, receipt = Buffer.from(real.blobs[receiptRef], 'base64')
  receipt[receipt.length - 9] = present(receipt[receipt.length - 9]) ^ 1
  const changedRef = casRef((await putBlobDag(app.cas, new Uint8Array(receipt), 'public')).hash), { [receiptRef]: _, ...blobs } = real.blobs
  const changed = { certificate: { ...real.certificate, proof: { ...real.certificate.proof, receiptRef: changedRef } }, blobs: { ...blobs, [changedRef]: receipt.toString('base64') } }
  for (const [path, text] of [['/proof.json', bundle], ['/changed.json', JSON.stringify(changed)]]) {
    const { hash } = await putBlobDag(app.cas, new TextEncoder().encode(text), 'public')
    const input = { command: 'writeFile', arguments: { path, casRef: casRef(hash) } }
    const put = await (await app.submit({ updates: [{ topic: 'vfs', command: 'writeFile', input }] })).materialized()
    assert.equal(put.outcome, 'accepted', put.rejectionCode ?? undefined)
  }
  // Both answers are written to the drive, so each run is a fact every replica folds.
  const verify = async (name_: string, verdict: string) => {
    const ran = await runOnOs(app, { name, cmd: `zk verify /mnt/${name_} --print > /mnt/${verdict} 2>&1; echo "exit $?"; cat /mnt/${verdict}` })
    assert.equal(ran.result?.exitCode, 0, ran.code ?? ran.result?.stderr)
    return present(ran.result).stdout
  }
  const accepted = await verify('proof.json', 'accepted.txt')
  assert.match(accepted, /^exit 0\n/u)
  assert.match(accepted, /cHJvdmVkIGluIHRoZSBmdWxsIGltYWdl/u)
  assert.equal(await verify('changed.json', 'refused.txt'), 'exit 1\nzk: SP1 receipt does not verify\n')
  await app.sync()
  const state = await app.query('os/dev', null)
  const verdicts = async (a: LogApplicationSession) => Promise.all(['/accepted.txt', '/refused.txt'].map(path => a.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })))

  // Another replica that executes the runs itself, opened like the first with no proof option, folds the same.
  const peer = await open(createLogIdentity(), { policy: { mode: 'execute' } })
  assert.equal(peer.session.interruptedFolds.size, 0, JSON.stringify([...peer.session.interruptedFolds.values()]))
  assert.deepEqual(await peer.query('os/dev', null), state)
  assert.deepEqual(await verdicts(peer), await verdicts(app))
})
