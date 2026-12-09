//! A shared machine as a durable reducer, end to end: the submitter runs a command and signs the
//! operation and its attestation (an execution claim) into one fact; a replica that trusts it takes
//! the output without running anything; a replica that trusts nobody runs it and gets the same
//! state. A concurrent drive write the command read makes the claim stale, and every replica then
//! runs it against the drive as it is; one the command did not read leaves the claim valid.

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  MACHINE_BUILTIN_ID, MACHINE_DESCRIPTOR_FORMAT, MACHINE_PROFILE, putMachineDescriptor,
  QuickJsSandbox, seedStandardModules, seedStandardPackages,
} from '@chronolog/materializer'
import { createLog, createLogIdentity, LogSession } from '@chronolog/peer-session'
import { MerklePageFile, putPackageDag } from '@chronolog/records'
import { getCasBlob, readMachineCheckpoint } from '../packages/riscv-core/ts/index.mjs'
import { REACTOR_WASM_PATH } from '../packages/riscv-core/ts/reactor.mjs'
import { TendrilMachine } from '../packages/sandbox/src/machine.mjs'
import { fromBridgeState } from '../packages/vm/src/machine-host/server.mjs'
import { createOsTestSession } from './helpers.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))
const HOST_DIR = resolve(import.meta.dirname, '../packages/vm/src/machine-host')
const b64 = s => Buffer.from(s).toString('base64')
const missing = h => { throw new Error(`missing ${h}`) }

async function machineState(cas, checkpointRoot) {
  const manifest = await readMachineCheckpoint({ cas, checkpointRoot })
  const snap = await getCasBlob(cas, manifest.deviceSnapRoot)
  const f = new MerklePageFile({ dbRoot: null, cas, partition: 'public', pageSize: 65536, onMissingCas: missing })
  f.writeFrom(0, snap)
  return {
    format: 'chronolog-machine/v1',
    snapshot: `cas:sha256-${f.commit()}`,
    ramRoot: `cas:sha256-${manifest.ramRoot}`,
    ramSize: manifest.ramSize,
    profile: 1,
    device: { ninep: fromBridgeState(manifest.bridgeState, h => Buffer.from(h, 'hex').toString('base64')), nextPort: 40_000 },
  }
}

/** A sandbox that counts the machine runs (`derive`) made through it. */
function countingSandbox(sandbox) {
  const counter = { runs: 0 }
  const proxy = new Proxy(sandbox, {
    get(target, key) {
      if (key === 'invoke') return input => { if (input.method === 'derive') counter.runs++; return target.invoke(input) }
      const v = target[key]
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  return { sandbox: proxy, counter }
}

test('vm/<name>: one fact carries the command and its attestation; trusting and executing replicas agree', { skip: !HAS_ALPINE, timeout: 1_800_000 }, async () => {
  const { app } = await createOsTestSession()
  const sandbox = new QuickJsSandbox()
  try {
    const cas = app.cas
    // The machine: Linux booted once, checkpointed
    const boot = new TendrilMachine({ id: 'derive-base', app })
    await boot.start()
    const base = await boot.checkpoint({ label: 'base' })
    await boot.close()
    const machine = await machineState(cas, base.checkpointRoot)

    // The descriptor: the canonical emulator and the device host
    const emulator = await cas.put(new Uint8Array(readFileSync(REACTOR_WASM_PATH)), [], 'public')
    const stdPackages = await seedStandardPackages(cas)
    const hostFiles = Object.fromEntries(readdirSync(HOST_DIR).filter(n => n.endsWith('.mjs') && n !== 'vm-topic.mjs').map(n => [n, readFileSync(resolve(HOST_DIR, n), 'utf8')]))
    const hostPkg = await putPackageDag(cas, { name: 'chronolog/machine-host', version: '1.0.0', runtime: 'esm-quickjs', files: hostFiles, exports: { '.': 'entry.mjs' }, builtins: ['chronolog:machine', 'chronolog:crypto'] }, 'public')
    const descriptor = await putMachineDescriptor(cas, {
      format: MACHINE_DESCRIPTOR_FORMAT, profile: MACHINE_PROFILE, emulator: `cas:sha256-${emulator}`, builtin: MACHINE_BUILTIN_ID,
      host: { module: hostPkg.ref, imports: stdPackages }, maxRamBytes: 1 << 30, maxFuel: 1_000_000_000,
    })
    const vmPkg = await putPackageDag(cas, { name: 'chronolog-os/vm-topic', version: '1.0.0', runtime: 'esm-quickjs', files: { 'index.mjs': readFileSync(resolve(HOST_DIR, 'vm-topic.mjs'), 'utf8') }, exports: { '.': 'index.mjs' }, builtins: ['chronolog:derive', 'chronolog:crypto'] }, 'public')

    // The log: a drive and a machine in one domain
    const { host } = await createOsTestSession()
    const alice = createLogIdentity({ accountId: 'alice' })
    const genesis = await createLog(host, { creator: alice, domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'vm/dev'], order: 'arrival' }] })
    const session = async (identity, policy) => {
      const { sandbox: sb, counter } = countingSandbox(sandbox)
      const s = new LogSession({ logId: genesis.logId, identity, host, domains: genesis.domains, modules: { cas, sandbox: sb, derive: { policy } } })
      await s.bootFromHost()
      return { s, counter }
    }
    const submitter = await session(alice, { mode: 'execute' })
    const std = await seedStandardModules(cas)
    for (const [topic, module, imports, config] of [['vfs', std['chronolog/vfs'], std, { allowPublicWrite: true }], ['vm/dev', vmPkg.ref, std, { derive: { descriptors: [descriptor] } }]]) {
      const r = await submitter.s.bindTopic({ domain: 'os', topic, module, imports, config })
      assert.equal(r.ok, true, `bind ${topic}: ${r.code}`)
    }
    const write = async (s, path, text) => {
      const r = await s.authorCommand({ domain: 'os', topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path, base64: b64(text) } } })
      assert.equal(r.provisionalOutcome?.status, 'accepted', JSON.stringify(r.provisionalOutcome))
      return r
    }
    await write(submitter.s, '/input.txt', 'first\n')
    const init = await submitter.s.authorCommand({ domain: 'os', topic: 'vm/dev', command: 'init', input: { machine } })
    assert.equal(init.provisionalOutcome?.status, 'accepted', JSON.stringify(init.provisionalOutcome))
    await submitter.s.syncWithHost()

    const run = (s, cmd, extra = {}) => s.authorCommand({
      domain: 'os', topic: 'vm/dev', command: 'run', input: { command: { cmd, name: 'alice', account: { principal: 'mallory' } }, ...extra },
      more: [{ topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'vm/dev' } } }],
      attest: true,
    })
    const vm = async s => s.query('os', 'vm/dev', null)
    const file = async (s, path) => {
      const r = await s.query('os', 'vfs', { query: 'readRange', arguments: { path, offset: 0, length: 4096, encoding: 'utf8' } })
      return r?.text ?? null
    }

    // 1. The submitter runs it once (attesting) and its own fold reuses the answer
    let t = Date.now()
    const first = await run(submitter.s, 'cat /mnt/input.txt; echo made > /mnt/made.txt')
    console.log(`# attested run: ${Date.now() - t} ms, ${submitter.counter.runs} run(s)`)
    assert.deepEqual(first.provisionalOutcomes.map(o => o.status), ['accepted', 'accepted'], JSON.stringify(first.provisionalOutcomes))
    assert.equal(first.fact.parts.filter(p => p.kind === 'assertion' && p.relation === 'claim').length, 1, 'the fact carries its claim')
    assert.equal(submitter.counter.runs, 1)
    assert.equal((await vm(submitter.s)).last.result.stdout, 'first\n')
    assert.equal((await vm(submitter.s)).last.result.user, 'alice', 'the signer\'s account, whatever principal the command named')
    assert.equal(await file(submitter.s, '/made.txt'), 'made\n')
    await submitter.s.syncWithHost()

    // 2. A replica that trusts the submitter takes the output; one that trusts nobody runs it
    const truster = await session(createLogIdentity({ accountId: 'bob' }), { mode: 'trust', trustedSigners: new Set([Buffer.from(alice.publicKey).toString('hex')]), threshold: 1 })
    const executor = await session(createLogIdentity({ accountId: 'carol' }), { mode: 'execute' })
    assert.equal(truster.counter.runs, 0, 'the trusting replica ran nothing')
    assert.equal(executor.counter.runs, 1, 'the executing replica ran it')
    for (const r of [truster, executor]) {
      assert.deepEqual(await vm(r.s), await vm(submitter.s))
      assert.equal(await file(r.s, '/made.txt'), 'made\n')
    }

    // 3. A concurrent write of a file the command did not read: the claim still holds
    const other = await session(alice, { mode: 'execute' })
    await write(other.s, '/unrelated.txt', 'x\n')
    await other.s.syncWithHost()
    const second = await run(submitter.s, 'cat /mnt/input.txt')
    await submitter.s.syncWithHost()
    await truster.s.syncWithHost()
    assert.equal(truster.counter.runs, 0, 'a write it did not read leaves the claim valid')
    assert.equal((await vm(truster.s)).last.opId, (await vm(submitter.s)).last.opId)
    assert.equal((await vm(truster.s)).last.result.stdout, 'first\n')
    void second

    // 4. A concurrent write of the file it read, ordered first: the claim is stale, and everyone runs it
    await other.s.syncWithHost()
    await write(other.s, '/input.txt', 'second\n')
    await other.s.syncWithHost()
    const third = await run(submitter.s, 'cat /mnt/input.txt') // authored before it sees the write
    assert.equal(third.provisionalOutcomes[0].status, 'accepted')
    await submitter.s.syncWithHost()
    await truster.s.syncWithHost()
    await executor.s.syncWithHost()
    assert.equal(truster.counter.runs, 1, 'a stale claim is recomputed')
    for (const r of [submitter, truster, executor]) {
      const state = await vm(r.s)
      assert.equal(state.last.result.stdout, 'second\n', 'the command saw the drive as ordered')
    }
    assert.deepEqual(await vm(truster.s), await vm(executor.s))
    assert.deepEqual(await vm(submitter.s), await vm(executor.s))

    // 5. Two commands attested concurrently by two devices, both appending to one file: the one
    //    ordered second read a log.txt that is no longer there, so it is run again
    await other.s.syncWithHost()
    const runsBefore = truster.counter.runs
    await run(other.s, 'echo one >> /mnt/log.txt; cat /mnt/log.txt')
    await other.s.syncWithHost()
    await run(submitter.s, 'echo two >> /mnt/log.txt; cat /mnt/log.txt') // concurrent: has not seen "one"
    await submitter.s.syncWithHost()
    await truster.s.syncWithHost()
    await executor.s.syncWithHost()
    assert.equal(truster.counter.runs - runsBefore, 1, 'the first claim holds; the second is recomputed')
    for (const r of [submitter, truster, executor]) {
      assert.equal((await vm(r.s)).last.result.stdout, 'one\ntwo\n')
      assert.equal(await file(r.s, '/log.txt'), 'one\ntwo\n')
    }
    assert.deepEqual(await vm(truster.s), await vm(executor.s))

    // 6. Two concurrent commands that read different files: neither depends on the other, so both
    //    claims hold (a command runs on the image, not on what the one before it left in memory)
    await other.s.syncWithHost()
    await write(other.s, '/a.txt', 'alpha\n')
    await other.s.syncWithHost()
    await submitter.s.syncWithHost()
    const runs6 = truster.counter.runs
    await run(other.s, 'grep -c alpha /mnt/a.txt')
    await other.s.syncWithHost()
    await run(submitter.s, 'grep -c first /mnt/made.txt /mnt/input.txt; true') // concurrent: has not seen the grep above
    await submitter.s.syncWithHost()
    await truster.s.syncWithHost()
    await executor.s.syncWithHost()
    assert.equal(truster.counter.runs - runs6, 0, 'independent commands keep their claims')
    assert.deepEqual(await vm(truster.s), await vm(executor.s))

    // 7. A session continues a computation in memory; the image never sees it, and `requires.step`
    //    is a precondition its author states
    const k1 = await run(submitter.s, 'echo kept > /tmp/s.txt', { session: 'work' })
    assert.equal(k1.provisionalOutcomes[0].status, 'accepted', JSON.stringify(k1.provisionalOutcomes))
    await run(submitter.s, 'cat /tmp/s.txt', { session: 'work', requires: { step: 1 } })
    assert.equal((await vm(submitter.s)).last.result.stdout, 'kept\n')
    await run(submitter.s, 'cat /tmp/s.txt 2>/dev/null || echo absent')
    assert.equal((await vm(submitter.s)).last.result.stdout, 'absent\n', 'a run on the image starts from the image')
    const late = await run(submitter.s, 'true', { session: 'work', requires: { step: 1 } })
    assert.equal(late.provisionalOutcomes[0].status, 'rejected')
    assert.match(JSON.stringify(late.provisionalOutcomes[0]), /vm:precondition_failed/u)
    await submitter.s.syncWithHost()
    await truster.s.syncWithHost()
    await executor.s.syncWithHost()
    assert.equal((await vm(executor.s)).sessions.work.step, 2)
    assert.deepEqual(await vm(truster.s), await vm(executor.s))
  } finally {
    sandbox.dispose()
    await app.close()
  }
})
