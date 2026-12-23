// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { extractClaimAssertions, signClaimFact } from '@chronolog/derivations'
import { DerivationClaimIndex, DerivationTable, QuickJsSandbox, seedStandardModules } from '@chronolog/materializer'
import { admitPrincipal, createLog, DEFAULT_PROGRAM_BUILTINS, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { compileWasmContinuation, getDefaultJetRegistry, putPackageDag } from '@chronolog/peer-session/kernel'
import { MemoryBytesStore } from '@chronolog/records'
import { bindOsServices, bindOsVfs, claimOsAccount, createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { applyEnv, lockEnv } from '../packages/wasm-os/src/env.mjs'
import { bindProcTree, createProcTreeDriver, deliverToProc, readInteractiveAppProgram, signalProc, spawnProc, stepProc } from '../packages/wasm-os/src/proc-tree.mjs'
import { createHash } from 'node:crypto'
import { canvasFixtureProgram } from './canvas-fixture.mjs'
import { openGuestWrites, promptly, quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'

async function openSession(t, { topics = ['os/dev', 'vfs', 'db', 'source', 'procs'] } = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics }],
  })
  const store = new MemoryBytesStore()
  const app = await LogApplicationSession.open({
    genesis,
    host,
    identity: creator,
    store,
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  return { app, host, genesis, creator, store }
}

async function openPeer(t, /** @type {{ host?: any, genesis?: any }} */ { host, genesis }, identity = createLogIdentity(), /** @type {NonNullable<Parameters<typeof LogApplicationSession.open>[0]['derive']>} */ derive = { policy: { mode: 'execute' } }, store = new MemoryBytesStore()) {
  const app = await LogApplicationSession.open({ genesis, host, identity, store,
    syncIntervalMs: 0, prefetch: false, derive })
  t.after(() => app.close())
  await app.sync()
  return app
}

const update = (topic, command, args) => ({ topic, command, input: { command, arguments: args } })
async function submitUpdates(app, updates) {
  return (await app.submit({ updates })).materialized()
}
const writeFile = (path, text) => update('vfs', 'writeFile', { path, text })
const readFile = (app, path) => app.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })

/** WASI programs run, on the portable engine (an instance) or on a native jet (its own count). */
function countShellExecutions(t) {
  const Instance = WebAssembly.Instance
  // a jet may report `stats()`, which the jet type does not declare
  const jetRuns = () => (getDefaultJetRegistry()?.list() ?? []).map(jet => /** @type {any} */ (jet))
    .filter(jet => jet.profileId === 'wasi-proc-v3' && typeof jet.stats === 'function')
    .reduce((sum, jet) => sum + jet.stats().instances, 0)
  const jetBefore = jetRuns()
  let executions = 0
  WebAssembly.Instance = new Proxy(Instance, {
    construct(target, args) {
      if (WebAssembly.Module.imports(args[0]).some(i => i.module === 'wasi_snapshot_preview1' && i.name === 'args_get')) executions++
      return Reflect.construct(target, args)
    },
  })
  t.after(() => { WebAssembly.Instance = Instance })
  return () => executions + jetRuns() - jetBefore
}

async function commandClaims(app, operationId) {
  const operation = await app.operations.get(operationId)
  assert.equal((await operation.materialized()).outcome, 'accepted')
  const history = await app.exportHistory({ factIds: [operation.id] })
  assert.equal(history.facts.length, 1)
  return extractClaimAssertions(history.facts[0].fact)
}

test('runOnOs submits a mutating command at once, and a read-only one that wrote reuses its simulation: one Wasm execution each', async t => {
  const { app } = await openSession(t, { topics: ['os/dev', 'vfs'] })
  await createOs(app, { packages: {}, name: 'dev' })
  const executions = countShellExecutions(t)
  // A read-only command runs as a simulation first. An account's first command creates its account,
  // so this one wrote: it is submitted under the simulation's id and time and reuses its run. An
  // explicit author time is kept for the submit however long the simulation takes (see
  // submitAuthorTime for the default).
  const first = await runOnOs(app, { name: 'dev', operationId: 'auto-first', cmd: 'ls /mnt', attest: true,
    authorTimeMs: app.session.nextAuthorTime('os') })
  assert.equal(first.ephemeral, false)
  assert.equal(first.modified, true)
  assert.equal(executions(), 1, 'one shell execution for simulate plus submit')
  // Inline attestation: the claim rides in the command's own fact
  const result = await runOnOs(app, { name: 'dev', operationId: 'auto-write', cmd: 'echo once > /mnt/once', attest: true })
  assert.ok(result.result)
  assert.equal(result.modified, true)
  assert.equal(result.result.exitCode, 0, result.result.stderr)
  assert.equal(executions(), 2, 'a mutating command is submitted at once and runs once')
  const claims = await commandClaims(app, 'auto-write')
  assert.equal(claims.length, 1)
  assert.equal(claims[0].runtime, 'wasi-proc-v3')
  assert.equal((await readFile(app, '/once')).text, 'once\n')

  const preview = await runOnOs(app, { name: 'dev', operationId: 'preview-write', cmd: 'echo ignored > /mnt/preview', ephemeral: 'always' })
  assert.equal(preview.ephemeral, true)
  assert.equal(executions(), 3)
  assert.equal(await app.operations.get('preview-write'), null)
  assert.equal(await readFile(app, '/preview'), null)
})

test('runOnOs by default runs a mutating command once, and a claims-only replica runs it zero times', async t => {
  const fixture = await openSession(t, { topics: ['os/dev', 'vfs'] })
  const { app, creator, host } = fixture
  const created = await createOs(app, { packages: {}, name: 'dev' })
  await claimOsAccount(app, { name: 'dev', accountName: 'alice' })
  const executions = countShellExecutions(t)
  // The default path: a mutating command is a deferred intent queued at once (submit-first), and
  // this device's fold of it is its one run
  await app.sync()
  // Hold every claim-upload path (putContent and claim-bearing submitEntries), while letting the
  // deferred command intent itself sequence first.
  /** @type {PromiseWithResolvers<void>} */
  const release = Promise.withResolvers()
  const uploads = ['putContent', 'submitEntries'].map(method => [method, host[method]])
  for (const [method, upload] of uploads) {
    host[method] = async (...args) => {
      if (method === 'putContent' || args[1]?.content !== undefined ||
          args[1]?.items?.some(i => i.publicFact?.parts?.some(p => p.kind === 'assertion'))) {
        await release.promise
      }
      return upload.apply(host, args)
    }
  }
  const run = runOnOs(app, { name: 'dev', operationId: 'default-write', cmd: 'echo default > /mnt/default' })
  let result
  try {
    result = await promptly(run, 'the deferred command reports its result before uploading its execution claim', 15_000)
  } finally {
    release.resolve()
    for (const [method, upload] of uploads) host[method] = upload
  }
  assert.equal(result.modified, true)
  assert.equal(result.result?.exitCode, 0, result.result?.stderr ?? result.code)
  assert.equal(executions(), 1, 'the default path runs a mutating command once')
  await app.session.publishAttestations()
  await app.sync()
  assert.equal(executions(), 1, 'publishing the claim runs nothing')
  assert.equal((await commandClaims(app, 'default-write')).length, 0, 'the deferred claim is its own fact')

  const reader = await openPeer(t, fixture, createLogIdentity(),
    { policy: { mode: 'claims-only', trustedSigners: new Set([Buffer.from(creator.publicKey).toString('hex')]), threshold: 1 } })
  await reader.session.fetchContent([created.descriptor.slice('cas:sha256-'.length)], undefined, { links: false })
  await reader.caughtUp()
  assert.equal(reader.session.interruptedFolds.size, 0, JSON.stringify([...reader.session.interruptedFolds.values()].map(e => e.message)))
  assert.equal((await readFile(reader, '/default'))?.text, 'default\n')
  const query = { query: 'result', operationId: 'default-write' }
  assert.deepEqual((await reader.query('os/dev', query))?.result, result.result)
  assert.equal(executions(), 1, 'a claims-only replica runs nothing')

  const cold = await openPeer(t, fixture, creator)
  assert.deepEqual((await cold.query('os/dev', query))?.result, result.result)
  await app.close()
  const reopened = await openPeer(t, fixture, creator, undefined, fixture.store)
  const retry = await runOnOs(reopened, { name: 'dev', operationId: 'default-write', cmd: 'echo default > /mnt/default', ephemeral: 'never' })
  assert.deepEqual(retry, result)
  assert.equal((await readFile(reopened, '/default'))?.text, 'default\n')
})

test('selective user reads preserve an unchanged derivation and invalidate a lookup when that user joins', async t => {
  const fixture = await openSession(t, { topics: ['os/dev', 'vfs'] })
  const { app, creator, genesis } = fixture
  const { descriptor, topic } = await createOs(app, { packages: {}, name: 'dev', anonymousNames: 'allow' })
  await claimOsAccount(app, { name: 'dev', accountName: 'alice' })
  await openGuestWrites(app)
  await app.sync()
  const guest = await openPeer(t, fixture)
  const sandbox = new QuickJsSandbox()
  const binding = /** @type {any} */ (present(app.session.authority).latest().registers.bindings.get(topic)) // its config is a JSON value
  const cas = /** @type {any} */ (app.cas) // each vendored package declares its own copy of the store class
  const before = await app.query(topic, null)
  const driveBefore = await app.query('vfs', null)
  await claimOsAccount(guest, { name: 'dev', accountName: 'newcomer' })
  await app.sync()
  const after = await app.query(topic, null)
  const driveAfter = await app.query('vfs', null)
  assert.equal(Object.keys(after.accounts).length, Object.keys(before.accounts).length + 1)

  // Compare identical signed intent, time and input at the two cuts. The public derivation
  // key excludes context; the local execution memo also names the cut's context hash.
  const claims = new DerivationClaimIndex()
  const invoke = async (state, drive, cmd, /** @type {any} */ policy = { mode: 'execute' }) => {
    /** @type {any} */
    let answer
    const derive = new DerivationTable({ cas, sandbox, allowed: new Set([descriptor]),
      policy, onUse: a => { answer = a }, claims: key => claims.claims(key) })
    const result = await sandbox.invoke({ moduleSpecifier: binding.module, exportName: 'default',
      imports: binding.imports, config: binding.config, builtins: DEFAULT_PROGRAM_BUILTINS, derive, method: 'reduce', state, logId: genesis.logId,
      topics: { vfs: drive }, payload: { command: { cmd } }, tx: { intent: 'run',
        author: creator.publicKeyHex, operationId: 'account-lookup', opId: 'a'.repeat(64), authorTimestampMs: 42 },
      cas, casPartition: 'public', publicOnly: false, readOnly: false, executionState: null,
      maxMemoryBytes: 32 * 1024 * 1024, maxFuel: 5_000_000,
    })
    assert.equal(result.ok, true, result.ok === false ? result.detail ?? result.code : undefined)
    assert.ok(answer, 'shell derivation must be invoked')
    return answer
  }
  const cmd = 'whoami && id -u alice'
  const original = await invoke(before, driveBefore, cmd)
  const current = await invoke(after, driveAfter, cmd)
  assert.equal(original.output.stdout, 'alice\n1001\n', 'shell must resolve the account by both UID and name')
  assert.equal(current.keys.drvHash, original.keys.drvHash, 'unrelated account addition must preserve the derivation key')
  assert.equal(current.outputRoot, original.outputRoot)
  assert.equal(current.readsRoot, original.readsRoot, 'unchanged user lookups must preserve the claim read root')
  assert.deepEqual(Object.keys(original.reads.users).sort(), ['user:name:alice', 'user:uid:1001'])
  claims.ingest(signClaimFact({ target: { kind: 'log', logId: genesis.logId }, label: 'public',
    authorPublicKey: creator.publicKey, signingSeed: creator.signingSeed,
    claim: { kind: 'execution', derivationHash: original.keys.drvHash, outputRoot: original.outputRoot,
      runtime: original.profile, context: { reads: original.readsRoot } },
  }))
  const trusted = await invoke(after, driveAfter, cmd, { mode: 'claims-only', trustedSigners: '*', threshold: 1 })
  assert.equal(trusted.basis, 'claimed')
  assert.deepEqual(trusted.output, structuredClone(original.output))

  const missing = await invoke(before, driveBefore, 'id -u newcomer')
  const joined = await invoke(after, driveAfter, 'id -u newcomer')
  assert.equal(missing.output.exitCode, 1)
  assert.equal(joined.output.stdout, '1002\n')
  assert.notEqual(joined.readsRoot, missing.readsRoot, 'missing-name lookup must invalidate when user joins')
  const listing = await invoke(after, driveAfter, 'cat /etc/passwd')
  assert.match(listing.output.stdout, /newcomer:x:1002:/u)
  assert.deepEqual(Object.keys(listing.reads.users), ['user:*'], 'passwd depends on the full account list')
})

test('native OS VFS policy checks direct and staged home/system writes', async t => {
  const fixture = await openSession(t, { topics: ['os/dev', 'vfs'] })
  const { app } = fixture
  const os = await createOs(app, { packages: {}, name: 'dev', anonymousNames: 'allow', drivePolicy: { maxFileBytes: 16 } })
  const policy = /** @type {any} */ (present(app.session.authority).latest().registers.bindings.get('vfs')) // its config is a JSON value
  assert.equal(policy.builtins['chronolog:blob'], 'blob@2')
  await assert.rejects(bindOsVfs(app, { accountsTopic: os.topic }), /OS_VFS_ALREADY_BOUND/)
  for (const reserved of ['guest', 'mail', 'www-data']) {
    await assert.rejects(claimOsAccount(app, { name: 'dev', accountName: reserved }), /os:invalid_name/,
      'OS cannot claim a reserved system account')
  }
  await claimOsAccount(app, { name: 'dev', accountName: 'alice' })
  assert.equal((await submitUpdates(app, [writeFile('/system/settings', 'owner')])).outcome, 'accepted')
  await openGuestWrites(app)
  await app.sync()
  const guest = await openPeer(t, fixture)
  await claimOsAccount(guest, { name: 'dev', accountName: 'visitor' })
  assert.equal((await submitUpdates(guest, [writeFile('/home/visitor/own', 'signed')])).outcome, 'accepted')
  assert.equal((await submitUpdates(guest, [writeFile('/home/alice/foreign', 'x')])).rejectionCode, 'vfs:home_denied', 'native policy must prevent cross-home writes')
  assert.equal((await submitUpdates(guest, [writeFile('/home/visitor/large', 'x'.repeat(17))])).rejectionCode, 'vfs:file_too_large', 'native policy must enforce the configured file size limit')
  const bad = await runOnOs(guest, { name: 'dev', cmd: 'echo overwrite > /mnt/system/settings' })
  assert.equal(bad.code, 'vfs:admin_only: topic vfs', 'native policy must protect the system path from staged writes')
  assert.equal((await readFile(guest, '/system/settings')).text, 'owner')
  assert.equal(await readFile(guest, '/home/alice/foreign'), null)
  const good = await runOnOs(guest, { name: 'dev', cmd: 'echo guest > /mnt/home/visitor/shell' })
  assert.equal(good.result?.exitCode, 0, good.code ?? good.result?.stderr)
  assert.deepEqual({ ...policy.config.policy }, { accountsTopic: os.topic, homePrefix: '/home', adminPaths: ['/system'], maxFileBytes: 16 })
})

test('caller env cannot spoof USER, UID, HOME, policy.env or CHRONOLOG_PACKAGES', async t => {
  const { app } = await openSession(t, { topics: ['os/dev', 'vfs', 'db', 'source', 'mail', 'sudo'] })
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev', claimedAccounts: true })
  await bindOsServices(app)
  await claimOsAccount(app, { name: 'dev', accountName: 'alice' })

  // Even before any package is installed (hasDynamicPkgs === false), caller must not inject CHRONOLOG_PACKAGES
  const prePkg = await runOnOs(app, {
    name: 'dev',
    ephemeral: 'always',
    env: { CHRONOLOG_PACKAGES: '{"evil":"cas:sha256-' + '0'.repeat(64) + '"}' },
    cmd: 'echo "PKGS=$CHRONOLOG_PACKAGES"',
  })
  assert.ok(prePkg.result)
  assert.equal(prePkg.result.exitCode, 0, prePkg.result.stderr)
  assert.equal(prePkg.result.stdout.trim(), 'PKGS=', 'caller must not inject CHRONOLOG_PACKAGES')

  const lock = await lockEnv({
    format: 'chronolog-env/v1',
    runtime: 'wasm-os',
    topics: ['vfs', 'db', 'source'],
    packages: { jq: 'starter:jq' },
    policy: { maxFuel: 200_000_000, writes: ['db', 'source', 'procs', 'wm', 'mail', 'sudo'], env: { PROJECT: 'trusted-dev' } },
  }, { cas: app.cas })
  const applied = await applyEnv(app, { osName: 'dev', lock })
  assert.equal(applied.changed, true)
  // applyEnv automatically bound declared missing topics (`db`, `source`)!
  assert.ok(await app.query('db', null) !== null, 'declared db topic was bound by applyEnv')
  assert.ok(await app.query('source', null) !== null, 'declared source topic was bound by applyEnv')

  const res = await runOnOs(app, {
    name: 'dev',
    ephemeral: 'always',
    env: {
      USER: 'root',
      UID: '0',
      HOME: '/mnt/evil',
      PATH: '/mnt/evil',
      PROJECT: 'spoofed',
      CHRONOLOG_PACKAGES: '{"evil":"cas:sha256-' + '0'.repeat(64) + '"}',
      SAFE_CALLER_VAR: 'preserved',
    },
    cmd: 'printf "%s|%s|%s|%s|%s|%s\n" "$USER" "$UID" "$HOME" "$PATH" "$PROJECT" "$SAFE_CALLER_VAR"; echo "$CHRONOLOG_PACKAGES"',
  })
  assert.ok(res.result)
  assert.equal(res.result.exitCode, 0, res.result.stderr)
  const [line1, line2] = res.result.stdout.trim().split('\n')
  assert.equal(line1, 'alice|1001|/mnt/home/alice|/pkg|trusted-dev|preserved', 'reserved and policy env must not be spoofed')
  assert.ok(!line2.includes('"evil"'), 'caller must not inject CHRONOLOG_PACKAGES')
  assert.ok(line2.includes('"jq"'), 'installed jq package preserved')

  // Claimed account auto-created /mnt/home/alice, virtual /etc/passwd, /proc/users, mail, sudo, &>
  const multi = await runOnOs(app, {
    name: 'dev',
    ephemeral: 'never',
    writes: ['mail', 'sudo'],
    cmd: [
      'cd && pwd',
      'id -un',
      'which jq echo',
      'cat /etc/passwd | grep alice',
      'cat /proc/self/uid',
      'chronolog mail send alice "hello world"',
      'chronolog sudo "install rg" | grep "your own vote approves"',
      'f=$(mktemp); (echo o; echo e >&2) &> "$f"; cat "$f"',
    ].join(' && '),
  })
  assert.equal(multi.result?.exitCode, 0, multi.code ?? multi.result?.stderr)
  assert.ok(multi.result.stdout.includes('/mnt/home/alice'))
  assert.ok(multi.result.stdout.includes('/pkg/jq'))
  assert.ok(multi.result.stdout.includes('alice:x:1001:1000:alice:/mnt/home/alice:/bin/sh'))
  const mailbox = await runOnOs(app, { name: 'dev', cmd: 'chronolog mail read alice' })
  assert.ok(mailbox.result)
  assert.equal(JSON.parse(mailbox.result.stdout)[0].body, 'hello world')
  assert.ok(multi.result.stdout.includes('sudo: only you are present, so your own vote approves `install rg`'))
})

test('multi-program bindProcTree and reactive driver wake a sleeping daemon on a signed delivery', async t => {
  const { app } = await openSession(t, { topics: ['os/dev', 'vfs', 'procs'] })
  await createOs(app, { packages: {}, name: 'dev' })
  const programs = [
    { name: 'canvas', compiledProgram: await canvasFixtureProgram(), maxFuel: 2_000_000 },
    { name: 'pi', compiledProgram: readInteractiveAppProgram('pi'), maxFuel: 2_000_000 },
  ]
  const bound = await bindProcTree(app, { programs })
  assert.equal(bound.descriptors.length, 2)
  assert.ok(bound.programs.canvas.descriptorRef)
  assert.ok(bound.programs.pi.descriptorRef)
  await spawnProc(app, { pid: 'daemon-1', descriptorRef: bound.programs.canvas.descriptorRef,
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 2_000_000 } })
  const get = () => app.query('procs', { query: 'get', arguments: { pid: 'daemon-1' } })
  assert.equal((await get()).frame.step, 0)
  const driver = createProcTreeDriver(app, { attest: true })
  await driver.tick()
  const cmd = `chronolog proc send daemon-1 '{"type":"step"}'`
  const undeclared = await runOnOs(app, { name: 'dev', cmd, ephemeral: 'always' })
  assert.ok(undeclared.result)
  assert.equal(undeclared.result.exitCode, 1)
  assert.match(undeclared.result.stderr, /declare procs/)
  assert.deepEqual((await get()).inbox, [])
  const send = await runOnOs(app, { name: 'dev', cmd, writes: ['procs'] })
  assert.equal(send.result?.exitCode, 0, send.code ?? send.result?.stderr)
  assert.equal((await get()).inbox[0].kind, 'message')
  await driver.tick()
  assert.equal((await get()).frame.step, 1, 'signed message woke the sleeping daemon and advanced its step')
})

test('signed proc actions enforce writer and owner rules and ignore forged VFS bus entries', async t => {
  const fixture = await openSession(t, { topics: ['os/dev', 'vfs', 'procs'] })
  const { app, host, genesis, creator } = fixture
  await createOs(app, { packages: {}, name: 'dev' })
  const bound = await bindProcTree(app, { allowPublicWrite: true, programs: [
    { name: 'canvas', compiledProgram: await canvasFixtureProgram(), maxFuel: 2_000_000 },
  ] })
  for (const [pid, rule] of [['writer', 'writers'], ['private', 'owner'], ['open', 'anyone']]) {
    await spawnProc(app, { pid, descriptorRef: bound.programs.canvas.descriptorRef,
      permissions: { compute: 'writers', deliver: /** @type {import('../packages/wasm-os/src/shapes.mjs').PermissionRule} */ (rule), signal: /** @type {import('../packages/wasm-os/src/shapes.mjs').PermissionRule} */ (rule) },
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 2_000_000 } })
  }
  const get = pid => app.query('procs', { query: 'get', arguments: { pid } })
  const memberId = createLogIdentity()
  await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: memberId.publicKeyHex, role: 'writer' })
  await openGuestWrites(app)
  await app.sync()
  const guest = await openPeer(t, fixture)
  const member = await openPeer(t, fixture, memberId)

  // Even an open process has no unauthenticated file-based dispatch. Legacy paths remain ordinary bytes.
  const spoof = pid => JSON.stringify({ format: 'chronolog-bus/v1', topic: 'procs', op: 'signal', pid, payload: 'SIGKILL' }) + '\n'
  const forge = await submitUpdates(guest, [writeFile('/var/run/bus/open.ndjson', spoof('open'))])
  assert.equal(forge.outcome, 'accepted')
  assert.equal((await submitUpdates(guest, [writeFile('/var/run/bus/private.ndjson', spoof('private')), update('procs', 'applyFrom', { topic: 'vfs' })])).rejectionCode,
    'proc:nothing_to_apply', 'raw VFS can never produce staged proc commands')
  await app.sync()
  // Former opt-in options must not re-enable the old relay for an existing caller.
  await createProcTreeDriver(app, /** @type {any} removed options */ ({ attest: true, busDir: '/var/run/bus', allowBusSignals: true })).tick()
  assert.equal((await get('open')).lastSignal, null, 'raw VFS signal never reaches a process')

  await assert.rejects(signalProc(guest, { pid: 'private', signal: 'SIGKILL' }), /proc:signal_denied/)
  await assert.rejects(deliverToProc(guest, { pid: 'writer', kind: 'message', data: 'direct' }), /proc:deliver_denied/, 'direct guest delivery must not use a writer-only permission')
  const run = (peer, cmd) => runOnOs(peer, { name: 'dev', cmd, writes: ['procs'] })
  assert.equal((await run(guest, 'chronolog proc send writer guest')).code, 'proc:deliver_denied: topic procs', 'guest must not act as a process writer')
  assert.equal((await run(guest, 'chronolog proc signal writer SIGKILL')).code, 'proc:signal_denied: topic procs')
  assert.equal((await run(guest, 'chronolog proc send private guest')).code, 'proc:deliver_denied: topic procs')
  assert.equal((await run(guest, 'chronolog proc signal private SIGKILL')).code, 'proc:signal_denied: topic procs')
  assert.equal((await run(guest, 'chronolog proc signal open nonsense')).code, 'proc:invalid_staged_write: topic procs', 'invalid staged signals must not default to SIGTERM')
  assert.equal((await run(guest, 'chronolog proc send open guest')).result?.exitCode, 0)
  await assert.rejects(stepProc(guest, { pid: 'open' }), /proc:compute_denied/)
  assert.equal((await run(member, 'chronolog proc send writer member')).result?.exitCode, 0)
  await app.sync()
  assert.ok((await get('writer')).inbox[0].author === memberId.publicKeyHex, 'signed delivery must record the member’s key')
  assert.equal((await get('open')).inbox[0].data, 'guest')
  assert.deepEqual((await get('private')).inbox, [])
  assert.equal((await run(member, 'chronolog proc signal writer SIGKILL')).result?.exitCode, 0)
  await app.sync()
  assert.equal((await get('writer')).status, 'killed')
  assert.equal(present((await signalProc(app, { pid: 'private', signal: 'SIGKILL' }))).status, 'killed')
})

test('only an administrator boots a shared tpl-* template, from its own start, and only it carries the template mark', async t => {
  const fixture = await openSession(t, { topics: ['os/dev', 'vfs', 'procs'] })
  const { app, host, genesis, creator } = fixture
  await createOs(app, { packages: {}, name: 'dev' })
  const bound = await bindProcTree(app, { allowPublicWrite: true, programs: [
    { name: 'canvas', compiledProgram: await canvasFixtureProgram(), maxFuel: 2_000_000 },
  ] })
  const memberId = createLogIdentity()
  await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: memberId.publicKeyHex, role: 'writer' })
  await app.sync()
  const member = await openPeer(t, fixture, memberId)
  const halt = { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 2_000_000 }
  const spawn = (peer, pid, extra = {}) => submitUpdates(peer, [update('procs', 'spawn', {
    pid, descriptorRef: bound.programs.canvas.descriptorRef, halt, runFirstQuantum: false, ...extra })])
  const get = pid => app.query('procs', { query: 'get', arguments: { pid } })

  assert.equal((await spawn(member, 'tpl-python-repl-squat')).rejectionCode, 'proc:template_admin_required',
    'a writer must not occupy a shared template PID')
  assert.equal((await spawn(member, 'own-shell')).outcome, 'accepted', 'a writer still spawns ordinary processes')
  assert.equal((await spawn(app, 'tpl-seeded', { initialStdout: '>>> ' })).rejectionCode, 'proc:template_seeded',
    'a template must boot from its program, not from supplied output or state')
  assert.equal((await spawn(app, 'tpl-canvas')).outcome, 'accepted')
  await member.sync()
  await app.sync()
  assert.equal((await get('tpl-canvas')).sharedTemplate, true, 'an administrator\'s template spawn is marked')
  assert.equal((await get('own-shell')).sharedTemplate, undefined)
  const { forkProc } = await import('../packages/wasm-os/src/proc-tree.mjs')
  await forkProc(app, { pid: 'tpl-canvas', childPid: 'canvas-copy' })
  await app.sync()
  assert.equal((await get('canvas-copy')).sharedTemplate, undefined, 'a fork must not inherit the template mark')
})

test('a precompiled program binds with the memory it was compiled for, and a smaller descriptor cap is refused', async t => {
  const { app } = await openSession(t, { topics: ['procs', 'procs-explicit'] })
  const { default: binaryen } = await import('binaryen')
  const mod = binaryen.parseText('(module (memory (export "memory") 1) (func (export "_start")))')
  const MiB = 1024 * 1024
  let program
  try {
    program = await compileWasmContinuation(mod.emitBinary(), { maxMemoryBytes: 32 * MiB, allowWasi: true })
  } finally { mod.dispose() }
  assert.equal(program.maxMemoryBytes, 32 * MiB)
  const bound = await bindProcTree(app, { programs: [{ name: 'big', compiledProgram: program, maxFuel: 100_000 }] })
  const explicit = await bindProcTree(app, { topic: 'procs-explicit', programs: [{ name: 'big', compiledProgram: program, maxMemoryBytes: 32 * MiB, maxFuel: 100_000 }] })
  assert.equal(bound.programs.big.descriptorRef, explicit.programs.big.descriptorRef,
    'without an explicit cap the descriptor takes the program\'s maximum')
  await assert.rejects(bindProcTree(app, { programs: [{ name: 'small', compiledProgram: program, maxMemoryBytes: 16 * MiB, maxFuel: 100_000 }] }),
    /WASI_PROC_V3_PROGRAM_MEMORY_EXCEEDS_DESCRIPTOR/u, 'a cap below the program\'s compiled maximum is refused at binding')
})

test('applyFrom accepts live signed output but refuses a replay of an earlier staged proc command', async t => {
  const { app } = await openSession(t, { topics: ['source', 'procs'] })
  const { ref: module } = await putPackageDag(app.cas, {
    name: 'test/staged-source', version: '1.0.0', runtime: 'esm-quickjs', exports: { '.': 'index.mjs' },
    files: { 'index.mjs': `export default { reduce(state, tx) {
      if (tx.intent === 'hold') return { ok: true, state }
      return { ok: true, state: { staged: { opId: tx.opId, topics: { procs: [
        { command: 'deliver', arguments: { pid: 'receiver', data: 'once' } },
      ] } } } }
    } }` },
  }, 'public')
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'source', module })).ok, true)
  const bound = await bindProcTree(app, { compiledProgram: await canvasFixtureProgram(), maxFuel: 2_000_000 })
  await spawnProc(app, { pid: 'receiver', descriptorRef: bound.descriptorRef })
  const apply = update('procs', 'applyFrom', { topic: 'source' })
  const batch = command => [update('source', command, {}), apply]
  assert.equal((await submitUpdates(app, batch('stage'))).outcome, 'accepted')
  assert.equal((await submitUpdates(app, batch('hold'))).rejectionCode, 'proc:nothing_to_apply',
    'an earlier fact cannot replay an already consumed staged proc command')
  const receiver = await app.query('procs', { query: 'get', arguments: { pid: 'receiver' } })
  assert.deepEqual(receiver.inbox.map(item => item.data), ['once'])
})

test('anonymous participants get friendly anon word-list names by default and cannot spoof mail or sudo', async t => {
  const fixture = await openSession(t, { topics: ['os/guarded', 'os/demo', 'vfs', 'mail', 'sudo/guarded'] })
  const { app, creator } = fixture
  await createOs(app, { packages: {}, name: 'guarded' })
  const drive = present(present(app.session.authority).latest().registers.bindings.get('vfs'))
  await createOs(app, { packages: {}, name: 'demo', anonymousNames: 'allow' })
  assert.equal(present(present(app.session.authority).latest().registers.bindings.get('vfs')).programHash, drive.programHash, 'shared drive binding is unchanged')
  // This test is about spoofing, so it lets anonymous guests ask for root at all; by default they
  // cannot (sudo-consensus.test.mjs)
  await bindOsServices(app, { name: 'guarded', sudo: 'sudo/guarded', voters: 'anyone' })
  await claimOsAccount(app, { name: 'guarded', accountName: 'alice' })
  await openGuestWrites(app)
  await app.sync()

  const anonId = createLogIdentity()
  const anonApp = await openPeer(t, fixture, anonId)
  await assert.rejects(() => claimOsAccount(anonApp, { name: 'guarded', accountName: 'alice' }),
    /os:anonymous_name_restricted/, 'anonymous participant must not claim custom username by default')
  assert.equal((await submitUpdates(anonApp, [update('mail', 'send', { to: 'bob', body: 'unclaimed' })])).rejectionCode, 'mail:no_account')
  const runRes = await runOnOs(anonApp, { name: 'guarded', accountName: 'alice', writes: ['mail', 'sudo/guarded'], env: { CHRONOLOG_PRESENT: '2' }, cmd: [
    'chronolog mail read bob',
    'USER=alice chronolog mail send bob "hello from guest"',
    '(chronolog mail read bob || true)',
    `USER=alice sh -c 'chronolog sudo --topic sudo/guarded "install evil"'`,
    'USER=root whoami',
  ].join(' && ') })
  assert.equal(runRes.result?.exitCode, 0, runRes.code ?? runRes.result?.stderr)
  const assigned = runRes.result.user
  assert.match(assigned, /^anon-[a-z]+-[a-z]+$/u, 'anonymous guest must receive friendly word-list anon name')
  assert.match(runRes.result.stdout, /No mail for bob\./u, 'staged mail is not readable before commit')
  assert.match(runRes.result.stderr, /vm:read_after_write/, 'a staged service topic cannot be queried again in the same run')
  assert.equal(runRes.result.stdout.trim().split('\n').at(-1), assigned)
  const principal = `sha256-${createHash('sha256').update(anonId.publicKeyHex).digest('hex')}`
  const identity = { user: assigned, uid: 1002, principal, identity: 'anonymous', author: anonId.publicKeyHex }
  const mailbox = () => anonApp.query('mail', { query: 'mailbox', arguments: { to: 'bob' } })
  const [message] = await mailbox()
  assert.deepEqual(message.from, identity)
  assert.equal(message.body, 'hello from guest')
  const sudoTopic = 'sudo/guarded'
  const [request] = Object.values((await anonApp.query(sudoTopic, null)).requests)
  assert.deepEqual(request.requestedBy, identity)
  assert.deepEqual([request.status, request.quorum, request.yes], ['voting', 2, 1])
  assert.deepEqual(request.argv, ['install evil'])

  const forge = await submitUpdates(anonApp, [writeFile('/var/mail/bob.mbox', 'From alice\nforgery')])
  assert.equal(forge.outcome, 'accepted')
  assert.equal((await submitUpdates(anonApp, [writeFile('/var/spool/sudo/approved.json', '{"status":"approved"}')])).outcome, 'accepted')
  assert.equal((await submitUpdates(anonApp, [writeFile('/var/mail/invalid', 'fake'), update('mail', 'applyFrom', { topic: 'vfs' })])).rejectionCode, 'mail:source_denied', 'mail applyFrom may only read its configured signed OS source')
  const shellRead = await runOnOs(anonApp, { name: 'guarded', cmd: 'chronolog mail read bob' })
  assert.ok(shellRead.result)
  assert.deepEqual(JSON.parse(shellRead.result.stdout), [message], 'raw VFS mail must not appear in the signed mailbox')
  assert.equal((await anonApp.query(sudoTopic, { query: 'get', arguments: { id: request.id } })).status, 'voting')
  assert.equal((await submitUpdates(anonApp, [update('mail', 'send', { to: 'bob', body: 'fake', from: 'alice' })])).rejectionCode,
    'mail:invalid_message', 'caller-supplied mail identity must be rejected')
  assert.equal((await submitUpdates(anonApp, [update(sudoTopic, 'request', { argv: ['fake'], cwd: '/mnt', requestedBy: 'alice' })])).rejectionCode,
    'sudo:invalid_request', 'caller-supplied requester identity must be rejected')
  const vote = (peer, id, verdict) => runOnOs(peer, { name: 'guarded', writes: [sudoTopic],
    cmd: `sudo --topic ${sudoTopic} --vote ${id} ${verdict}` })
  assert.equal((await vote(anonApp, request.id, 'yes')).code, 'sudo:already_voted: topic sudo/guarded', 'a guest cannot vote again on its own request')
  await app.sync()
  assert.equal((await vote(app, request.id, 'yes')).result?.exitCode, 0)
  const approved = await app.query(sudoTopic, { query: 'get', arguments: { id: request.id } })
  assert.equal(approved.status, 'approved')
  assert.deepEqual(Object.values(approved.ballots).map(ballot => [ballot.user, ballot.approve]).sort(), [['alice', true], [assigned, true]].sort())
  assert.equal((await vote(app, request.id, 'no')).code, 'sudo:voting_closed: topic sudo/guarded', 'a vote must not change after settlement')
  assert.equal((await vote(app, 'unknown', 'no')).code, 'sudo:unknown_request: topic sudo/guarded')
  const cold = await openPeer(t, fixture, creator)
  assert.deepEqual(await cold.query(sudoTopic, null), await app.query(sudoTopic, null))
  assert.deepEqual(await cold.query('mail', null), await app.query('mail', null))

  const demo = await runOnOs(anonApp, { name: 'demo', accountName: 'friendly_visitor', ephemeral: 'never', cmd: 'whoami' })
  assert.equal(demo.result?.exitCode, 0, demo.code ?? demo.result?.stderr)
  assert.equal(demo.result.user, 'friendly_visitor')
  assert.equal(demo.result.stdout.trim(), 'friendly_visitor')
})

test('anonymous guests decide no derivations unless a grant gives them decide, the opt-in of public OS demos', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/demo', 'vfs'] }],
  })
  const app = await LogApplicationSession.open({
    genesis,
    host,
    identity: creator,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
  })
  t.after(() => app.close())
  await app.sync()

  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { allowPublicWrite: true } })).ok, true)
  await app.sync()
  const created = await createOs(app, { packages: {}, name: 'demo', anonymousNames: 'allow' })
  // Guests decide derivations only by a grant of a role with `decide` to @anyone or @signed-in
  assert.equal(app.grants().some(g => (g.subject === '@anyone' || g.subject === '@signed-in') && g.role === 'decider'), false)
  await openGuestWrites(app)
  await app.sync()

  const anonApp = await LogApplicationSession.open({
    genesis,
    host,
    identity: createLogIdentity(),
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
  })
  t.after(() => anonApp.close())
  await anonApp.caughtUp()

  // A guest that holds write but not decide runs a command,
  // but cannot decide its derivation for a claims-only trustedSigners:'*' reader.
  const first = await runOnOs(anonApp, {
    name: 'demo',
    accountName: 'visitor',
    ephemeral: 'never',
    cmd: 'echo first > /mnt/hello.txt',
  })
  assert.ok(first.result, `first anon run failed: ${first.code}`)
  assert.equal(first.result.exitCode, 0, first.result.stderr)

  const reader = await LogApplicationSession.open({
    genesis,
    host,
    identity: createLogIdentity(),
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    prefetch: false,
    derive: { policy: { mode: 'claims-only', trustedSigners: '*', threshold: 1 } },
  })
  t.after(() => reader.close())
  await reader.session.fetchContent([created.descriptor.slice('cas:sha256-'.length)], undefined, { links: false })
  await reader.caughtUp()
  assert.match(reader.session.interruptedFolds.get('os')?.message ?? '', /DERIVATION_AWAITING_ATTESTATION/)

  // Owner (role: owner >= writer) executes & publishes the attestation -> reader settles cleanly!
  await app.sync()
  await app.session.publishAttestations()
  await app.sync()
  await reader.sync()
  assert.equal(reader.session.interruptedFolds.size, 0)
  assert.equal((await reader.query('vfs', { query: 'readRange', arguments: { path: '/hello.txt', encoding: 'utf8' } }))?.text, 'first\n')

  // Opt in for a public free-for-all OS demo: anonymous guests may now decide derivations directly.
  await openGuestWrites(app, { decide: true })
  await app.sync()
  await anonApp.sync()
  const second = await runOnOs(anonApp, {
    name: 'demo',
    ephemeral: 'never',
    cmd: 'echo second > /mnt/hello.txt',
  })
  assert.ok(second.result, `second anon run failed: ${second.code}`)
  assert.equal(second.result.exitCode, 0, second.result.stderr)

  // Drain the author's execution claim, then converge without an owner attestation.
  await anonApp.sync()
  await reader.sync()
  assert.equal(reader.session.interruptedFolds.size, 0, reader.session.interruptedFolds.get('os')?.message)
  assert.equal((await reader.query('vfs', { query: 'readRange', arguments: { path: '/hello.txt', encoding: 'utf8' } }))?.text, 'second\n')
})

test('one process tree per topic isolates roots, forks and later readers', { timeout: 120_000 }, async t => {
  const fixture = await openSession(t, { topics: ['vfs'] })
  const { app } = fixture
  const { processTreeTopic } = await import('../packages/wasm-os/src/jobs.mjs')
  const program = await canvasFixtureProgram()
  const trees = []
  for (const rootPid of ['alpha', 'beta']) {
    const tree = await bindProcTree(app, { rootPid, compiledProgram: program, maxFuel: 2_000_000 })
    assert.equal(tree.topic, 'proc-tree/' + rootPid)
    assert.equal(tree.topic, processTreeTopic(rootPid))
    trees.push(tree)
  }
  assert.throws(() => processTreeTopic('alpha/beta'), /invalid_pid/)
  const [a, b] = trees
  const spawn = (tree, pid) => spawnProc(app, { topic: tree.topic, pid, descriptorRef: tree.descriptorRef,
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 2_000_000 } })
  await assert.rejects(spawn(a, 'beta'), /proc:wrong_tree/, 'a different root must not occupy this binding')
  await spawn(a, 'alpha')
  await spawn(b, 'beta')
  const { forkProc } = await import('../packages/wasm-os/src/proc-tree.mjs')
  await forkProc(app, { topic: a.topic, pid: 'alpha', childPid: 'child' })
  await assert.rejects(spawn(a, 'extra'), /proc:wrong_tree/)
  const get = (reader, tree, pid) => reader.query(tree.topic, { query: 'get', arguments: { pid } })
  await app.caughtUp()
  const peer = await openPeer(t, fixture, fixture.creator)
  await peer.caughtUp()
  for (const reader of [app, peer]) {
    assert.equal((await get(reader, a, 'child')).parentPid, 'alpha')
    assert.equal(await get(reader, b, 'child'), null)
    assert.equal(await get(reader, a, 'beta'), null)
    assert.equal((await get(reader, b, 'beta')).frame.step, 0)
  }
})
