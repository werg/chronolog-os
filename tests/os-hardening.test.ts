// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { claimNote, claimsIn } from '@chronolog/derivations'
import { decodeAnyEntry, decodeEntry, draftParts, readEntry } from '@chronolog/kernel'
import { DerivationClaimIndex, DerivationTable, QuickJsSandbox, seedStandardModules } from '@chronolog/materializer'
import { admitPrincipal, createLog, DEFAULT_PROGRAM_BUILTINS, createLogIdentity, LogApplicationSession, LogService, type LogSubmission } from '@chronolog/peer-session'
type LogSubmissionUpdate = LogSubmission['updates'][number]
import { compileWasmContinuation, getDefaultJetRegistry, putPackageDag } from '@chronolog/peer-session/kernel'
import { MemoryBytesStore } from '@chronolog/records'
import { bindOsServices, bindOsVfs, claimOsAccount, createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { applyEnv, lockEnv } from '../packages/wasm-os/src/env.ts'
import { bindProcTree, deliverToProc, signalProc, spawnProc, stepProc } from '../packages/wasm-os/src/proc-tree.ts'
import type { OsApp, PermissionRule, ProcInboxItem } from '../packages/wasm-os/src/shapes.ts'
import { canvasFixtureProgram } from './canvas-fixture.ts'
import { openGuestWrites, promptly, quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS, processTreeTopic } from '../packages/wasm-os/src/jobs.ts'

async function openSession(t: test.TestContext, { topics = ['os/dev', 'vfs', 'db', 'source', 'procs'] } = {}) {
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

type LogGenesis = Parameters<typeof LogApplicationSession.open>[0]['genesis']
async function openPeer(t: test.TestContext, { host, genesis }: { host: LogService, genesis: LogGenesis }, identity = createLogIdentity(), derive: NonNullable<Parameters<typeof LogApplicationSession.open>[0]['derive']> = { policy: { mode: 'execute' } }, store = new MemoryBytesStore()) {
  const app = await LogApplicationSession.open({ genesis, host, identity, store,
    syncIntervalMs: 0, prefetch: false, derive })
  t.after(() => app.close())
  await app.sync()
  return app
}

const update = (topic: string, command: string, args: Record<string, unknown>) => ({ topic, command, input: { command, arguments: args } })
async function submitUpdates(app: LogApplicationSession, updates: LogSubmissionUpdate[]) {
  return (await app.submit({ updates })).materialized()
}
const writeFile = (path: string, text: string) => update('vfs', 'writeFile', { path, text })
const readFile = (app: OsApp, path: string) => app.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }) as Promise<{ text?: string } | null>

/** WASI programs run, on the portable engine (an instance) or on a native jet (its own count). */
function countShellExecutions(t: test.TestContext) {
  const Instance = WebAssembly.Instance
  // a jet may report `stats()`, which the jet type does not declare
  const jetRuns = () => (getDefaultJetRegistry()?.list() ?? []).map(jet => jet as { profileId?: string, stats?: () => { instances: number } })
    .filter(jet => jet.profileId === 'wasi-proc-v3' && typeof jet.stats === 'function')
    .reduce((sum, jet) => sum + jet.stats!().instances, 0)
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

// Each vendored package declares its own copy of the entry types
const claimsOf = (entries: readonly Uint8Array[]) => entries.flatMap(entry => claimsIn(readEntry(decodeEntry(entry)) as unknown as Parameters<typeof claimsIn>[0]))

/** The claims in a command's own entry. */
async function commandClaims(app: LogApplicationSession, operationId: string) {
  const operation = present(await app.operations.get(operationId))
  assert.equal((await operation.materialized()).outcome, 'accepted')
  const history = await app.exportHistory({ factIds: [operation.id] })
  assert.equal(history.facts.length, 1)
  return claimsOf(history.facts.map(fact => fact.entry))
}

test('runOnOs submits a mutating command at once, and a read-only one that wrote reuses its simulation: one Wasm execution each', async t => {
  const { app } = await openSession(t, { topics: ['os/dev', 'vfs'] })
  await createOs(app, { packages: {}, name: 'dev' })
  const executions = countShellExecutions(t)
  // A read-only command runs as a simulation first. An account's first command creates its account,
  // so this one wrote: it is submitted as the simulated request and reuses its run.
  const first = await runOnOs(app, { name: 'dev', operationId: 'auto-first', cmd: 'ls /mnt', attest: true })
  assert.equal(first.ephemeral, false)
  assert.equal(first.modified, true)
  assert.equal(executions(), 1, 'one shell execution for simulate plus submit')
  const result = await runOnOs(app, { name: 'dev', operationId: 'auto-write', cmd: 'echo once > /mnt/once', attest: true })
  assert.ok(result.result)
  assert.equal(result.modified, true)
  assert.equal(result.result.exitCode, 0, result.result.stderr)
  assert.equal(executions(), 2, 'a mutating command is submitted at once and runs once')
  assert.equal((await commandClaims(app, 'auto-write')).length, 0, 'the command went out before it ran')
  await app.sync()
  const claims = claimsOf((await app.exportHistory({ domain: 'os' })).runs.flatMap(run => run.entries.map(e => present(e.entry))))
  assert.equal(claims.filter(claim => claim.runtime === 'wasi-proc-v3').length, 2, 'what both came to is claimed afterwards')
  assert.equal(executions(), 2, 'claiming runs nothing')
  assert.equal(present(await readFile(app, '/once')).text, 'once\n')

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
  // A mutating command goes out at once, and this device's fold of it is its one run
  await app.sync()
  // Hold every claim-upload path (putContent and claim-bearing submitEntries), while letting the
  // command itself sequence first.
  const release: PromiseWithResolvers<void> = Promise.withResolvers()
  const hostRecord = host as unknown as Record<string, (...args: unknown[]) => unknown>
  const uploads: [string, (...args: unknown[]) => unknown][] = ['putContent', 'submitEntries'].map(method => [method, present(hostRecord[method])])
  for (const [method, upload] of uploads) {
    hostRecord[method] = async (...args: unknown[]) => {
      const arg1 = args[1] as { content?: unknown, items?: { entry: Uint8Array }[] } | undefined
      if (method === 'putContent' || arg1?.content !== undefined ||
          arg1?.items?.some(i => readEntry(decodeAnyEntry(i.entry) as unknown as Parameters<typeof readEntry>[0]).notes.some(note => note.relation === 'claim'))) {
        await release.promise
      }
      return upload.apply(host, args)
    }
  }
  const run = runOnOs(app, { name: 'dev', operationId: 'default-write', cmd: 'echo default > /mnt/default' })
  let result
  try {
    result = await promptly(run, 'a command reports its result before its claim is sent', 15_000)
  } finally {
    release.resolve()
    for (const [method, upload] of uploads) hostRecord[method] = upload
  }
  assert.equal(result.modified, true)
  assert.equal(result.result?.exitCode, 0, result.result?.stderr ?? result.code)
  assert.equal(executions(), 1, 'the default path runs a mutating command once')
  await app.session.publishAttestations()
  await app.sync()
  assert.equal(executions(), 1, 'publishing the claim runs nothing')
  assert.equal((await commandClaims(app, 'default-write')).length, 0, 'the claim is its own fact')

  const reader = await openPeer(t, fixture, createLogIdentity(),
    { policy: { mode: 'claims-only', trustedSigners: new Set([creator.id]), threshold: 1 } })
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
  const binding = present(present(app.session.authority).latest().registers.bindings.get(topic))
  const cas = app.cas as unknown as ConstructorParameters<typeof DerivationTable>[0]['cas']
  const before = await app.query(topic, null)
  const driveBefore = await app.query('vfs', null)
  await claimOsAccount(guest, { name: 'dev', accountName: 'newcomer' })
  await app.sync()
  const after = await app.query(topic, null)
  const driveAfter = await app.query('vfs', null)
  assert.equal(Object.keys((after as { accounts: Record<string, unknown> }).accounts).length, Object.keys((before as { accounts: Record<string, unknown> }).accounts).length + 1)

  // Compare identical signed intent, time and input at the two cuts. The public derivation
  // key excludes context; the local execution memo also names the cut's context hash.
  const claims = new DerivationClaimIndex()
  type DerivationAnswer = {
    basis?: string
    output: { exitCode: number, stdout: string }
    keys: { drvHash: string }
    outputRoot: string
    readsRoot: string
    profile: string
    reads: { users: Record<string, unknown> }
  }
  const invoke = async (state: unknown, drive: unknown, cmd: string, policy: ConstructorParameters<typeof DerivationTable>[0]['policy'] = { mode: 'execute' }): Promise<DerivationAnswer> => {
    let answer: DerivationAnswer | undefined
    const derive = new DerivationTable({ cas, sandbox, allowed: new Set([descriptor]),
      policy, onUse: a => { answer = a as unknown as DerivationAnswer }, claims: key => claims.claims(key) })
    const result = await sandbox.invoke({ moduleSpecifier: binding.module, exportName: 'default',
      imports: binding.imports, config: binding.config as import('@chronolog/peer-session/kernel').JsonValue, builtins: DEFAULT_PROGRAM_BUILTINS, derive, method: 'reduce', state: state as import('@chronolog/peer-session/kernel').JsonValue, logId: genesis.logId,
      topics: { vfs: drive as import('@chronolog/peer-session/kernel').JsonValue }, payload: { command: { cmd } }, tx: { intent: 'run',
        author: creator.id, operationId: 'account-lookup', opId: 'a'.repeat(64), authorTimestampMs: 42, clockMs: 42 },
      cas, casPartition: 'public', readOnly: false, 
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
  // The index reads an entry that a log has already checked
  const seed = new Uint8Array(32)
  claims.ingest(readEntry({ head: { log: Buffer.from(genesis.logId, 'hex'), domain: 'os', by: Buffer.from(creator.id, 'hex'), at: 1 }, seed,
    parts: draftParts({ notes: [claimNote({ kind: 'execution', derivationHash: original.keys.drvHash, outputRoot: original.outputRoot,
      runtime: original.profile, context: { reads: original.readsRoot } })] }, seed) }) as unknown as Parameters<DerivationClaimIndex['ingest']>[0], 'public')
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
  const policy = present(present(app.session.authority).latest().registers.bindings.get('vfs'))
  assert.equal((policy.builtins as Record<string, string>)?.['chronolog:blob'], 'blob@2')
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
  assert.equal(present(await readFile(guest, '/system/settings')).text, 'owner')
  assert.equal(await readFile(guest, '/home/alice/foreign'), null)
  const good = await runOnOs(guest, { name: 'dev', cmd: 'echo guest > /mnt/home/visitor/shell' })
  assert.equal(good.result?.exitCode, 0, good.code ?? good.result?.stderr)
})

test('caller env cannot spoof USER, UID, HOME, policy.env, CHRONOLOG_PACKAGES or what the OS says of itself', async t => {
  const { app } = await openSession(t, { topics: ['os/dev', 'vfs', 'db', 'source', 'mail', 'sudo'] })
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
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
      CHRONOLOG_OS_TOPIC: 'os/evil',
      CHRONOLOG_NEEDS_VOTE: '["evil"]',
      SAFE_CALLER_VAR: 'preserved',
    },
    cmd: 'printf "%s|%s|%s|%s|%s|%s|%s\n" "$USER" "$UID" "$HOME" "$PATH" "$PROJECT" "$SAFE_CALLER_VAR" "$LANG"; echo "$CHRONOLOG_PACKAGES"; echo "$CHRONOLOG_OS_TOPIC $CHRONOLOG_NEEDS_VOTE"',
  })
  assert.ok(res.result)
  assert.equal(res.result.exitCode, 0, res.result.stderr)
  const [line1, line2, line3] = res.result.stdout.trim().split('\n')
  assert.equal(line3, 'os/dev []', 'an administrator needs no vote, whatever the caller says')
  assert.equal(line1, 'alice|1001|/mnt/home/alice|/pkg:/bin:/mnt/home/alice/.local/bin|trusted-dev|preserved|C.UTF-8', 'reserved and policy env must not be spoofed')
  assert.ok(!present(line2).includes('"evil"'), 'caller must not inject CHRONOLOG_PACKAGES')
  assert.ok(present(line2).includes('"jq"'), 'installed jq package preserved')
})

test('signed proc actions enforce writer and owner rules and ignore forged VFS bus entries', async t => {
  const fixture = await openSession(t, { topics: ['os/dev', 'vfs', 'procs'] })
  const { app, host, genesis, creator } = fixture
  await createOs(app, { packages: {}, name: 'dev' })
  const bound = await bindProcTree(app, { allowPublicWrite: true, programs: [
    { name: 'canvas', compiledProgram: await canvasFixtureProgram(), maxFuel: 2_000_000 },
  ] })
  for (const [pid, rule] of [['writer', 'writers'], ['private', 'owner'], ['open', 'anyone']] as [string, PermissionRule][]) {
    await spawnProc(app, { pid, descriptorRef: present(bound.programs.canvas).descriptorRef,
      permissions: { compute: 'writers', deliver: rule, signal: rule },
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 2_000_000 } })
  }
  const get = (pid: string) => app.query<import('../packages/wasm-os/src/shapes.ts').ProcRecord>('procs', { query: 'get', arguments: { pid } })
  const memberId = createLogIdentity()
  await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: memberId.publicKeyHex, role: 'writer' })
  await openGuestWrites(app)
  await app.sync()
  const guest = await openPeer(t, fixture)
  const member = await openPeer(t, fixture, memberId)

  await assert.rejects(signalProc(guest, { pid: 'private', signal: 'SIGKILL' }), /proc:signal_denied/)
  await assert.rejects(deliverToProc(guest, { pid: 'writer', kind: 'message', data: 'direct' }), /proc:deliver_denied/, 'direct guest delivery must not use a writer-only permission')
  const run = (peer: OsApp, cmd: string) => runOnOs(peer, { name: 'dev', cmd, writes: ['procs'] })
  // A run that declares no `procs` write cannot send
  const undeclared = await runOnOs(app, { name: 'dev', cmd: `chronolog proc send open '{}'`, ephemeral: 'always' })
  assert.equal(undeclared.result?.exitCode, 1)
  assert.match(undeclared.result.stderr, /declare procs/)
  assert.equal((await run(guest, 'chronolog proc send writer guest')).code, 'proc:deliver_denied: topic procs', 'guest must not act as a process writer')
  assert.equal((await run(guest, 'chronolog proc signal writer SIGKILL')).code, 'proc:signal_denied: topic procs')
  assert.equal((await run(guest, 'chronolog proc send private guest')).code, 'proc:deliver_denied: topic procs')
  assert.equal((await run(guest, 'chronolog proc signal private SIGKILL')).code, 'proc:signal_denied: topic procs')
  assert.equal((await run(guest, 'chronolog proc signal open nonsense')).code, 'proc:invalid_staged_write: topic procs', 'invalid staged signals must not default to SIGTERM')
  assert.equal((await run(guest, 'chronolog proc send open guest')).result?.exitCode, 0)
  await assert.rejects(stepProc(guest, { pid: 'open' }), /proc:compute_denied/)
  assert.equal((await run(member, 'chronolog proc send writer member')).result?.exitCode, 0)
  await app.sync()
  assert.ok(present((await get('writer')).inbox[0]).author === memberId.id, 'signed delivery must record the member’s key')
  assert.equal(present((await get('open')).inbox[0]).data, 'guest')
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
  const spawn = (peer: LogApplicationSession, pid: string, extra: Record<string, unknown> = {}) => submitUpdates(peer, [update('procs', 'spawn', {
    pid, descriptorRef: present(bound.programs.canvas).descriptorRef, halt, runFirstQuantum: false, ...extra })])
  const get = (pid: string) => app.query<import('../packages/wasm-os/src/shapes.ts').ProcRecord>('procs', { query: 'get', arguments: { pid } })

  assert.equal((await spawn(member, 'tpl-python-repl-squat')).rejectionCode, 'proc:template_admin_required',
    'a writer must not occupy a shared template PID')
  assert.equal((await spawn(member, 'own-shell')).outcome, 'accepted', 'a writer still spawns ordinary processes')
  // Whoever started a process has it watch something; anybody else needs to be an administrator
  const watch = async (peer: LogApplicationSession, pid: string) => submitUpdates(peer, [update('procs', 'watch', { pid, incarnation: present(await peer.query<{ incarnation: number } | null>('procs', { query: 'get', arguments: { pid } })).incarnation, subject: 'vfs', prefix: '/shared',
    digest: 'a'.repeat(64), sequence: -1 })])
  await app.sync()
  assert.equal((await spawn(app, 'ann-shell')).outcome, 'accepted')
  await app.sync()
  await member.sync()
  const watched = await watch(member, 'own-shell')
  assert.equal(watched.outcome, 'accepted', watched.rejectionCode ?? undefined)
  assert.equal((await watch(member, 'ann-shell')).rejectionCode, 'proc:watch_denied')
  assert.equal((await spawn(app, 'tpl-seeded', { initialStdout: '>>> ' })).rejectionCode, 'proc:template_seeded',
    'a template must boot from its program, not from supplied output or state')
  assert.equal((await spawn(app, 'tpl-canvas')).outcome, 'accepted')
  await member.sync()
  await app.sync()
  assert.equal((await get('tpl-canvas')).sharedTemplate, true, 'an administrator\'s template spawn is marked')
  assert.equal((await get('own-shell')).sharedTemplate, undefined)
  const { forkProc } = await import('../packages/wasm-os/src/proc-tree.ts')
  await forkProc(app, { pid: 'tpl-canvas', childPid: 'canvas-copy' })
  await app.sync()
  assert.equal((await get('canvas-copy')).sharedTemplate, undefined, 'a fork must not inherit the template mark')
})

test('a precompiled program binds with the memory it was compiled for', async t => {
  const { app } = await openSession(t, { topics: ['procs'] })
  const { default: binaryen } = await import('binaryen')
  const mod = binaryen.parseText('(module (memory (export "memory") 1) (func (export "_start")))')
  // More than the 16 MiB a source program is compiled for: a descriptor below it is refused
  const program = await compileWasmContinuation(mod.emitBinary(), { maxMemoryBytes: 32 * 1024 * 1024, allowWasi: true })
  mod.dispose()
  await bindProcTree(app, { programs: [{ name: 'big', compiledProgram: program, maxFuel: 100_000 }] })
})

test('a process tree takes a message once, with the write that sent it, and only from the topics its binding names', async t => {
  const { app } = await openSession(t, { topics: ['os/sender', 'other', 'procs'] })
  const { ref: module } = await putPackageDag(app.cas, {
    name: 'test/sender', version: '1.0.0', runtime: 'esm-quickjs', exports: { '.': 'index.mjs' },
    files: { 'index.mjs': `export default { reduce(state, tx) {
      if (tx.intent === 'hold') return { ok: true, state }
      return { ok: true, state: {}, applies: [{ topic: 'procs', commands: [
        { command: 'deliver', arguments: { pid: 'receiver', data: 'once' } },
      ] }] }
    } }` },
  }, 'public')
  for (const topic of ['os/sender', 'other']) assert.equal((await app.session.bindTopic({ domain: 'os', topic, module })).ok, true)
  const bound = await bindProcTree(app, { compiledProgram: await canvasFixtureProgram(), maxFuel: 2_000_000 })
  await spawnProc(app, { pid: 'receiver', descriptorRef: bound.descriptorRef })
  assert.equal((await submitUpdates(app, [update('os/sender', 'send', {})])).outcome, 'accepted')
  assert.equal((await submitUpdates(app, [update('os/sender', 'hold', {})])).outcome, 'accepted')
  const commands = [{ command: 'deliver', arguments: { pid: 'receiver', data: 'again' } }]
  assert.equal((await submitUpdates(app, [update('os/sender', 'hold', {}), update('procs', 'applyFrom', { commands })])).rejectionCode, 'APPLY_ONLY_BY_FOLD:procs')
  assert.match((await submitUpdates(app, [update('other', 'send', {})])).rejectionCode ?? '', /^APPLY_NOT_TAKEN:procs/u)
  const receiver = await app.query<import('../packages/wasm-os/src/shapes.ts').ProcRecord>('procs', { query: 'get', arguments: { pid: 'receiver' } })
  assert.deepEqual(receiver.inbox.map((item: ProcInboxItem) => item.data), ['once'])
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
  const principal = anonId.id // a signer without an account is named by its own id
  const identity = { user: assigned, uid: 1002, principal, identity: 'anonymous', author: anonId.id }
  const mailbox = () => anonApp.query<{ from: unknown, body: string }[]>('mail', { query: 'mailbox', arguments: { to: 'bob' } })
  const [messageRaw] = await mailbox()
  const message = present(messageRaw)
  assert.deepEqual(message.from, identity)
  assert.equal(message.body, 'hello from guest')
  const sudoTopic = 'sudo/guarded'
  const [requestRaw] = Object.values((await anonApp.query<{ requests: Record<string, { id: string, requestedBy: unknown, status: string, quorum: number, yes: number, argv: string[] }> }>(sudoTopic, null)).requests)
  const request = present(requestRaw)
  assert.deepEqual(request.requestedBy, identity)
  assert.deepEqual([request.status, request.quorum, request.yes], ['voting', 2, 1])
  assert.deepEqual(request.argv, ['install evil'])

  const forge = await submitUpdates(anonApp, [writeFile('/var/mail/bob.mbox', 'From alice\nforgery')])
  assert.equal(forge.outcome, 'accepted')
  assert.equal((await submitUpdates(anonApp, [writeFile('/var/spool/sudo/approved.json', '{"status":"approved"}')])).outcome, 'accepted')
  assert.equal((await submitUpdates(anonApp, [writeFile('/var/mail/invalid', 'fake'), update('mail', 'applyFrom', { commands: [{ command: 'send', arguments: { to: 'bob', body: 'fake' } }] })])).rejectionCode, 'APPLY_ONLY_BY_FOLD:mail', 'mail takes messages only from what a run of its OS sent')
  const shellRead = await runOnOs(anonApp, { name: 'guarded', cmd: 'chronolog mail read bob' })
  assert.ok(shellRead.result)
  assert.deepEqual(JSON.parse(shellRead.result.stdout), [message], 'raw VFS mail must not appear in the signed mailbox')
  assert.equal((await anonApp.query(sudoTopic, { query: 'get', arguments: { id: request.id } })).status, 'voting')
  assert.equal((await submitUpdates(anonApp, [update('mail', 'send', { to: 'bob', body: 'fake', from: 'alice' })])).rejectionCode,
    'mail:invalid_message', 'caller-supplied mail identity must be rejected')
  assert.equal((await submitUpdates(anonApp, [update(sudoTopic, 'request', { argv: ['fake'], cwd: '/mnt', requestedBy: 'alice' })])).rejectionCode,
    'sudo:invalid_request', 'caller-supplied requester identity must be rejected')
  await app.sync()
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
    derive: { policy: { mode: 'execute' }, attest: 'all' },
  })
  t.after(() => app.close())
  await app.sync()

  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS, allowPublicWrite: true } })).ok, true)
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
    derive: { policy: { mode: 'execute' }, attest: 'all' },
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
  const { processTreeTopic } = await import('../packages/wasm-os/src/jobs.ts')
  const program = await canvasFixtureProgram()
  const trees: Awaited<ReturnType<typeof bindProcTree>>[] = []
  for (const rootPid of ['alpha', 'beta']) {
    const tree = await bindProcTree(app, { rootPid, compiledProgram: program, maxFuel: 2_000_000 })
    assert.equal(tree.topic, 'proc-tree/' + rootPid)
    assert.equal(tree.topic, processTreeTopic(rootPid))
    trees.push(tree)
  }
  assert.throws(() => processTreeTopic('alpha/beta'), /invalid_pid/)
  const [aRaw, bRaw] = trees
  const a = present(aRaw), b = present(bRaw)
  type BoundTree = (typeof trees)[number]
  const spawn = (tree: BoundTree, pid: string) => spawnProc(app, { topic: tree.topic, pid, descriptorRef: tree.descriptorRef,
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 2_000_000 } })
  await assert.rejects(spawn(a, 'beta'), /proc:wrong_tree/, 'a different root must not occupy this binding')
  await spawn(a, 'alpha')
  await spawn(b, 'beta')
  const { forkProc } = await import('../packages/wasm-os/src/proc-tree.ts')
  await forkProc(app, { topic: a.topic, pid: 'alpha', childPid: 'child' })
  await assert.rejects(spawn(a, 'extra'), /proc:wrong_tree/)
  const get = (reader: OsApp, tree: BoundTree, pid: string) => reader.query(tree.topic, { query: 'get', arguments: { pid } }) as Promise<import('../packages/wasm-os/src/shapes.ts').ProcRecord | null>
  await app.caughtUp()
  const peer = await openPeer(t, fixture, fixture.creator)
  await peer.caughtUp()
  for (const reader of [app, peer]) {
    assert.equal(present(await get(reader, a, 'child')).parentPid, 'alpha')
    assert.equal(await get(reader, b, 'child'), null)
    assert.equal(await get(reader, a, 'beta'), null)
    assert.equal(present(present(await get(reader, b, 'beta')).frame).step, 0)
  }
})

test('a member starts a process in a tree of its own, with a program nobody else allowed, and nobody takes that tree over', { timeout: 120_000 }, async t => {
  const fixture = await openSession(t, { topics: ['os/dev', 'vfs'] }), { app, host, genesis, creator } = fixture
  await createOs(app, { packages: {}, name: 'dev' })
  const join = async (role: 'writer' | 'reader') => {
    const identity = createLogIdentity()
    await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: identity.publicKeyHex, role })
    return openPeer(t, fixture, identity)
  }
  const [member, other, reader] = [await join('writer'), await join('writer'), await join('reader')]
  const programs = [{ name: 'canvas', compiledProgram: await canvasFixtureProgram(), maxFuel: 2_000_000 }], topic = processTreeTopic('mine')
  await assert.rejects(bindProcTree(reader, { rootPid: 'mine', programs }), /REFUSED|UNAUTHORIZED/u, 'who may not write starts nothing')
  const { descriptorRef } = present((await bindProcTree(member, { rootPid: 'mine', programs })).programs.canvas)
  const halt = { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 2_000_000 } as const
  const spawned = await submitUpdates(member, [update(topic, 'spawn', { pid: 'mine', descriptorRef, halt, runFirstQuantum: true })])
  assert.equal(spawned.outcome, 'accepted', spawned.rejectionCode ?? undefined)
  assert.equal(present(app.session.authority).latest().registers.bindings.has(topic), false, "it is not in the log's authority")

  await member.sync()
  for (const peer of [app, other]) {
    await peer.sync()
    const view = present(await peer.query<import('../packages/wasm-os/src/shapes.ts').ProcRecord | null>(topic, { query: 'get', arguments: { pid: 'mine' } }))
    assert.deepEqual([view.owner, view.descriptorRef], [member.id, descriptorRef])
    assert.deepEqual(view, await member.query(topic, { query: 'get', arguments: { pid: 'mine' } }))
  }
  await assert.rejects(bindProcTree(other, { rootPid: 'mine', programs }), /TOPIC_EXISTS|REDUCER_/u)
  // The program is this tree's alone
  const elsewhere = processTreeTopic('theirs')
  await bindProcTree(other, { rootPid: 'theirs', programs: [{ name: 'canvas', compiledProgram: await canvasFixtureProgram(), maxFuel: 1_000_000 }] })
  assert.equal((await submitUpdates(other, [update(elsewhere, 'spawn', { pid: 'theirs', descriptorRef, halt, runFirstQuantum: false })])).outcome, 'rejected')
})
