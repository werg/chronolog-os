//! A shared machine as a durable reducer, end to end: the submitter runs a command and signs the
//! operation and its attestation (an execution claim) into one fact; a replica that trusts it takes
//! the output without running anything; a replica that trusts nobody runs it and gets the same
//! state. A concurrent drive write the command read makes the claim stale, and every replica then
//! runs it against the drive as it is; one the command did not read leaves the claim valid.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { QuickJsSandbox, seedStandardModules } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService, LogSession } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { createMachine, installMachineHost, linuxBootBundle, putBootBundle, runOnMachine, vmTopicConfig, vmTopicState } from '../packages/vm/src/machines.mjs'
import { createOsTestSession, quickSettlement } from './helpers.mjs'
import { osBuiltins } from '../packages/vm/src/db.mjs'

const LINUX_DIR = resolve(import.meta.dirname, '../artifacts/linux')
const HAS_ALPINE = ['fw_jump.bin', 'Image', 'alpine-riscv64-initramfs.cpio'].every(f => existsSync(resolve(LINUX_DIR, f)))
const b64 = s => Buffer.from(s).toString('base64')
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
  const sandbox = /** @type {any} */ (new QuickJsSandbox({ builtins: /** @type {any} each vendored package declares its own copy of the class */ (osBuiltins()) }))
  try {
    const cas = /** @type {any} */ (app.cas) // each vendored package declares its own copy of the class
    // The machine's boot: firmware, kernel and initrd, in the store
    const linux = linuxBootBundle({ linuxDir: LINUX_DIR })
    const bundle = await putBootBundle(cas, linux.bytes)
    const { descriptor, module: vmModule } = await installMachineHost(cas)

    // The log: a drive and a machine in one domain
    const { host } = await createOsTestSession()
    const alice = createLogIdentity()
    const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice', domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'db', 'vm/dev'] }] })
    const session = async (identity, policy, attest = false) => {
      const { sandbox: sb, counter } = countingSandbox(sandbox)
      const s = new LogSession({ logId: genesis.logId, identity, host, domains: genesis.domains, modules: { cas, sandbox: sb, derive: { policy, attest } } })
      await s.bootFromHost()
      return { s, counter }
    }
    const submitter = await session(alice, { mode: 'execute' })
    const std = await seedStandardModules(cas)
    for (const [topic, module, imports, config, initialState] of /** @type {any[][]} mixed bindings */ ([['vfs', std['chronolog/vfs'], std, { allowPublicWrite: true }], ['db', std['chronolog/sql'], std, { allowPublicWrite: true }], ['vm/dev', vmModule, std, vmTopicConfig(descriptor), vmTopicState(null)]])) {
      const r = await submitter.s.bindTopic({ domain: 'os', topic, module, imports, config, ...(initialState !== undefined ? { initialState } : {}) })
      assert.equal(r.ok, true, `bind ${topic}: ${/** @type {any} */ (r).code}`)
    }
    const write = async (s, path, text) => {
      const r = await s.authorCommand({ domain: 'os', topic: 'vfs', command: 'writeFile', input: { command: 'writeFile', arguments: { path, base64: b64(text) } } })
      assert.equal(r.provisionalOutcome?.status, 'accepted', JSON.stringify(r.provisionalOutcome))
      return r
    }
    // 0. The image is made by a derivation too: Linux booted to a quiet machine, attested in the fact
    let t0 = Date.now()
    const booted = await submitter.s.authorCommand({ domain: 'os', topic: 'vm/dev', command: 'boot', input: { bundle, profile: linux.profile }, content: [bundle.slice('cas:sha256-'.length)], attest: true })
    console.log(`# boot in a derivation: ${Date.now() - t0} ms`)
    assert.equal(booted.provisionalOutcome?.status, 'accepted', JSON.stringify(booted.provisionalOutcome))
    assert.match((/** @type {any} */ (await submitter.s.query('os', 'vm/dev', null))).results.at(-1).result.stdout, /CHRONOLOG_ALPINE_READY/u)
    submitter.counter.runs = 0
    await write(submitter.s, '/input.txt', 'first\n')
    await submitter.s.syncWithHost()

    const run = (s, cmd, extra = {}) => s.authorCommand({
      domain: 'os', topic: 'vm/dev', command: 'run', input: { command: { cmd, name: 'alice' }, ...extra },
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
    assert.equal((await vm(submitter.s)).results.at(-1).result.stdout, 'first\n')
    assert.equal((await vm(submitter.s)).results.at(-1).result.user, 'alice', 'the signer\'s account')
    // A command names no account (or anything else it may not choose): it runs as its signer
    const impostor = await submitter.s.authorCommand({ domain: 'os', topic: 'vm/dev', command: 'run', input: { command: { cmd: 'id', account: { principal: 'mallory' } } } })
    assert.match(JSON.stringify(impostor.provisionalOutcome), /vm:invalid_command/u)
    assert.equal(await file(submitter.s, '/made.txt'), 'made\n')
    await submitter.s.syncWithHost()

    // 2. A replica that trusts the submitter takes the output; one that trusts nobody runs it
    const truster = await session(createLogIdentity(), { mode: 'trust', trustedSigners: new Set([Buffer.from(alice.publicKey).toString('hex')]), threshold: 1 })
    const executor = await session(createLogIdentity(), { mode: 'execute' })
    assert.equal(truster.counter.runs, 0, 'the trusting replica ran nothing')
    assert.equal(executor.counter.runs, 2, 'the executing replica ran the boot and the command')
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
    assert.equal((await vm(truster.s)).results.at(-1).operationId, (await vm(submitter.s)).results.at(-1).operationId)
    assert.equal((await vm(truster.s)).results.at(-1).result.stdout, 'first\n')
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
      assert.equal(state.results.at(-1).result.stdout, 'second\n', 'the command saw the drive as ordered')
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
      assert.equal((await vm(r.s)).results.at(-1).result.stdout, 'one\ntwo\n')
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
    assert.equal((await vm(submitter.s)).results.at(-1).result.stdout, 'kept\n')
    await run(submitter.s, 'cat /tmp/s.txt 2>/dev/null || echo absent')
    assert.equal((await vm(submitter.s)).results.at(-1).result.stdout, 'absent\n', 'a run on the image starts from the image')
    const late = await run(submitter.s, 'true', { session: 'work', requires: { step: 1 } })
    assert.equal(late.provisionalOutcomes[0].status, 'rejected')
    assert.match(JSON.stringify(late.provisionalOutcomes[0]), /vm:precondition_failed/u)
    await submitter.s.syncWithHost()
    await truster.s.syncWithHost()
    await executor.s.syncWithHost()
    assert.equal((await vm(executor.s)).sessions.work.step, 2)
    assert.deepEqual(await vm(truster.s), await vm(executor.s))

    // 8. A replica that runs nothing (claims-only, trusting an attester): a stale claim makes it
    //    wait, not decide; the attester's sync publishes the claim for the command as ordered
    const erin = createLogIdentity()
    // An attestation is a fact of the log: its signer writes here
    assert.equal((await submitter.s.submitAuthority([{ relation: 'admit', principalHex: Buffer.from(erin.publicKey).toString('hex'), accountId: 'erin' }])).ok, true)
    await submitter.s.syncWithHost()
    const attester = await session(erin, { mode: 'execute' }, true)
    await attester.s.syncWithHost() // what it ran for others while catching up, attested
    const reader = await session(createLogIdentity(), { mode: 'claims-only', trustedSigners: new Set([Buffer.from(alice.publicKey).toString('hex'), Buffer.from(erin.publicKey).toString('hex')]), threshold: 1 })
    assert.equal(reader.counter.runs, 0, 'a claims-only replica never runs a machine')
    assert.deepEqual(await vm(reader.s), await vm(executor.s), 'every earlier command was attested')
    await other.s.syncWithHost()
    await write(other.s, '/input.txt', 'third\n')
    await other.s.syncWithHost()
    await run(submitter.s, 'cat /mnt/input.txt') // authored before it sees the write: its claim is stale
    await submitter.s.syncWithHost()
    await reader.s.syncWithHost()
    const waiting = reader.s.interruptedFolds.get('os')
    assert.ok(waiting, 'the reader waits for an attestation')
    assert.match(waiting.message, /DERIVATION_AWAITING_ATTESTATION/u)
    const before = attester.counter.runs
    await attester.s.syncWithHost() // runs it, attests, and sends the claim
    assert.equal(attester.counter.runs - before, 1)
    await reader.s.syncWithHost()
    assert.equal(reader.s.interruptedFolds.has('os'), false, 'the attestation let it go on')
    assert.equal(reader.counter.runs, 0)
    assert.equal((await vm(reader.s)).results.at(-1).result.stdout, 'third\n')
    await executor.s.syncWithHost()
    assert.deepEqual(await vm(reader.s), await vm(executor.s))

    // 9. One machine, many people: a signer is one Linux user on every device of its account, users
    //    are numbered in log order, and a home is its user's on the drive: Linux itself refuses a
    //    write into someone else's
    const hexOf = id => Buffer.from(id.publicKey).toString('hex')
    const bobId = createLogIdentity()
    const laptopId = createLogIdentity()
    assert.equal((await submitter.s.submitAuthority([
      { relation: 'admit', principalHex: hexOf(bobId), accountId: 'bob' },
      { relation: 'admit', principalHex: hexOf(laptopId), accountId: 'alice' },
    ])).ok, true)
    await submitter.s.syncWithHost()
    const as = async (identity, cmd, name) => {
      const s = (await session(identity, { mode: 'execute' })).s
      const r = await s.authorCommand({
        domain: 'os', topic: 'vm/dev', command: 'run', input: { command: { cmd, name } },
        more: [{ topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'vm/dev' } } }],
        attest: true,
      })
      assert.deepEqual(r.provisionalOutcomes.map(o => o.status), ['accepted', 'accepted'], JSON.stringify(r.provisionalOutcomes))
      await s.syncWithHost()
      return (await vm(s)).results.at(-1)
    }
    const bobRun = await as(bobId, 'id -un; id -u; ls -ld /home/alice | tr -s " " | cut -d" " -f1,3; (echo hi > /home/alice/x) 2>/dev/null || echo denied; echo mine > ~/note; ls -n ~/note | tr -s " " | cut -d" " -f3', 'alice')
    // `ls` names alice: another user, looked up through `chronolog nscd`, so the run depends on her
    assert.equal(bobRun.result.stdout, 'alice2\n1002\ndrwxr-xr-x alice\ndenied\n1002\n', bobRun.result.stderr)
    assert.equal(bobRun.user, 'alice2', 'a taken name is never another\'s: bob suggested alice')
    const laptopRun = await as(laptopId, 'id -un; id -u; cat /home/alice2/note; stat -c %U /home/alice2/note; grep -c "^alice:x:1001:1000::/home/alice:" /etc/passwd', 'laptop')
    // /etc/passwd holds the one user, with an empty GECOS field: no account id for other users to read
    assert.equal(laptopRun.result.stdout, 'alice\n1001\nmine\nalice2\n1\n', 'another device of the account is the same user, and the drive holds every home')
    await submitter.s.syncWithHost()
    assert.equal(await file(submitter.s, '/home/alice2/note'), 'mine\n')
    assert.deepEqual(Object.values((await vm(submitter.s)).accounts).map(a => [a.user, a.uid]).sort(), [['alice', 1001], ['alice2', 1002]])

    // 10. The log from inside: a command reads the log as its fact sees it and writes the SQL topics
    //     it declares, in its own fact; what it read decides where its attestation holds
    const migrated = await submitter.s.authorCommand({ domain: 'os', topic: 'db', command: 'migrate', input: { command: 'migrate', arguments: { statements: ['CREATE TABLE notes (who TEXT, body TEXT)'] } } })
    assert.equal(migrated.provisionalOutcome?.status, 'accepted', JSON.stringify(migrated.provisionalOutcome))
    await submitter.s.syncWithHost()
    const runLog = (s, cmd, writes = []) => s.authorCommand({
      domain: 'os', topic: 'vm/dev', command: 'run', input: { command: { cmd, name: 'alice' }, ...(writes.length > 0 ? { writes } : {}) },
      more: ['vfs', ...writes].map(topic => ({ topic, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'vm/dev' } } })),
      attest: true,
    })
    const notes = async s => (await s.query('os', 'db', { query: 'sql', arguments: { sql: 'SELECT who, body FROM notes ORDER BY rowid' } })).rows
    const inserted = await runLog(submitter.s, `chronolog sql "INSERT INTO notes VALUES (?, ?)" "$(id -un)" hello && echo rc=$? && chronolog query vfs '{"query":"stat","arguments":{"path":"/input.txt"}}' | grep -Fc '"kind":"file"'`, ['db'])
    assert.deepEqual(inserted.provisionalOutcomes.map(o => o.status), ['accepted', 'accepted', 'accepted'], JSON.stringify(inserted.provisionalOutcomes))
    assert.equal((await vm(submitter.s)).results.at(-1).result.stdout, 'rc=0\n1\n', (await vm(submitter.s)).results.at(-1).result.stderr)
    assert.deepEqual(await notes(submitter.s), [['alice', 'hello']], 'the write landed with the command')
    const undeclared = await runLog(submitter.s, 'chronolog sql "INSERT INTO notes VALUES (\'x\', \'y\')" 2>&1; echo rc=$?')
    assert.match((await vm(submitter.s)).results.at(-1).result.stdout, /vm:undeclared_write[\s\S]*rc=1/u, 'a write it did not declare fails in the guest')
    void undeclared
    assert.deepEqual(await notes(submitter.s), [['alice', 'hello']])
    await submitter.s.syncWithHost()
    await truster.s.syncWithHost()
    await executor.s.syncWithHost()
    assert.deepEqual(await notes(executor.s), [['alice', 'hello']], 'an executing replica ran it to the same write')
    assert.deepEqual(await vm(truster.s), await vm(executor.s))
    // A read it made, then a concurrent write of what it read ordered first: the claim is stale
    const select = 'chronolog sql --csv "SELECT who, body FROM notes ORDER BY rowid"'
    const runs10 = truster.counter.runs
    await runLog(submitter.s, select)
    await submitter.s.syncWithHost()
    await truster.s.syncWithHost()
    assert.equal(truster.counter.runs - runs10, 0, 'a valid read: the claim holds')
    await other.s.syncWithHost()
    const more = await other.s.authorCommand({ domain: 'os', topic: 'db', command: 'exec', input: { command: 'exec', arguments: { statements: [{ sql: 'INSERT INTO notes VALUES (?, ?)', params: ['carol', 'hi'] }] } } })
    assert.equal(more.provisionalOutcome?.status, 'accepted', JSON.stringify(more.provisionalOutcome))
    await other.s.syncWithHost()
    await runLog(submitter.s, select) // authored before it sees carol's note
    await submitter.s.syncWithHost()
    await truster.s.syncWithHost()
    await executor.s.syncWithHost()
    assert.equal(truster.counter.runs - runs10, 1, 'what it read changed: it runs again')
    for (const r of [submitter, truster, executor]) {
      assert.equal((await vm(r.s)).results.at(-1).result.stdout, 'who,body\nalice,hello\ncarol,hi\n', 'the command read the log as ordered')
    }
    assert.deepEqual(await vm(truster.s), await vm(executor.s))
  } finally {
    sandbox.dispose()
    await app.close()
  }
})

test('createMachine: a second machine with a boot key this device booted starts from its image and boots nothing', { skip: !HAS_ALPINE, timeout: 1_800_000 }, async t => {
  const prior = process.env.CHRONOLOG_VM_IMAGE_INDEX
  process.env.CHRONOLOG_VM_IMAGE_INDEX = '0' // this process's index only
  t.after(() => { if (prior === undefined) delete process.env.CHRONOLOG_VM_IMAGE_INDEX; else process.env.CHRONOLOG_VM_IMAGE_INDEX = prior })
  const sandbox = /** @type {any} */ (new QuickJsSandbox({ builtins: /** @type {any} */ (osBuiltins()) })) // each vendored package declares its own copy of the sandbox class
  const counter = { boots: 0, runs: 0 }
  const counted = new Proxy(sandbox, {
    get(target, key) {
      if (key === 'invoke') return input => { if (input.method === 'derive') counter[input.payload?.inputs?.boot ? 'boots' : 'runs']++; return target.invoke(input) }
      const v = target[key]
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice', domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'vm/a', 'vm/b'] }] })
  const app = await LogApplicationSession.open({ genesis, identity: alice, host, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: counted, derive: { policy: { mode: 'execute' }, attest: true } })
  try {
    await app.sync()
    const std = await seedStandardModules(/** @type {any} */ (app.cas)) // each vendored package declares its own copy of the class
    assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { allowPublicWrite: true } })).ok, true)
    await app.sync()
    const linux = linuxBootBundle({ linuxDir: LINUX_DIR })
    let t0 = Date.now()
    const a = await createMachine(app, { name: 'a', boot: linux })
    console.log(`# createMachine, booting: ${Date.now() - t0} ms`)
    assert.equal(a.bootedFrom, 'boot')
    assert.equal(counter.boots, 1)
    t0 = Date.now()
    const b = await createMachine(app, { name: 'b', boot: linux })
    console.log(`# createMachine, from the booted image: ${Date.now() - t0} ms`)
    assert.equal(b.bootedFrom, 'image')
    assert.equal(counter.boots, 1, 'the second machine with the same boot key performs no boot')
    assert.deepEqual(b.state.image, a.state.image)
    const r = await runOnMachine(app, { name: 'b', cmd: 'echo warm', accountName: 'alice' })
    assert.equal(r.result?.stdout, 'warm\n', JSON.stringify(r))
    assert.equal(counter.boots, 1)
  } finally {
    await app.close()
    sandbox.dispose()
  }
})
