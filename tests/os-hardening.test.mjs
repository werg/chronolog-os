// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { seedStandardModules } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { claimOsAccount, createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { applyEnv, lockEnv } from '../packages/wasm-os/src/env.mjs'
import { bindProcTree, canRelayBusAction, createProcTreeDriver, signalProc, spawnProc } from '../packages/wasm-os/src/proc-tree.mjs'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

async function openSession(t, { topics = ['os/dev', 'vfs', 'db', 'source', 'procs'] } = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, {
    creator,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics, order: 'arrival' }],
  })
  const app = await LogApplicationSession.open({
    genesis,
    host,
    identity: creator,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  return { app, host, genesis, creator }
}

test('caller env cannot spoof USER, UID, HOME, policy.env or CHRONOLOG_PACKAGES', async t => {
  const { app } = await openSession(t, { topics: ['os/dev', 'vfs', 'db', 'source'] })
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev', claimedAccounts: true })
  await claimOsAccount(app, { name: 'dev', accountName: 'alice' })

  // Even before any package is installed (hasDynamicPkgs === false), caller must not inject CHRONOLOG_PACKAGES
  const prePkg = await runOnOs(app, {
    name: 'dev',
    ephemeral: 'always',
    env: { CHRONOLOG_PACKAGES: '{"evil":"cas:sha256-' + '0'.repeat(64) + '"}' },
    cmd: 'echo "PKGS=$CHRONOLOG_PACKAGES"',
  })
  assert.equal(prePkg.result.exitCode, 0, prePkg.result.stderr)
  assert.equal(prePkg.result.stdout.trim(), 'PKGS=', 'caller must not inject CHRONOLOG_PACKAGES')

  const lock = await lockEnv({
    format: 'chronolog-env/v1',
    runtime: 'wasm-os',
    topics: ['vfs', 'db', 'source'],
    packages: { jq: 'starter:jq' },
    policy: { maxFuel: 200_000_000, writes: ['db', 'source', 'procs', 'wm'], env: { PROJECT: 'trusted-dev' } },
  }, { cas: app.cas })
  const applied = await applyEnv(app, { name: 'dev', lock })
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
  assert.equal(res.result.exitCode, 0, res.result.stderr)
  const [line1, line2] = res.result.stdout.trim().split('\n')
  assert.equal(line1, 'alice|1001|/mnt/home/alice|/pkg|trusted-dev|preserved', 'reserved and policy env must not be spoofed')
  assert.ok(!line2.includes('"evil"'), 'caller must not inject CHRONOLOG_PACKAGES')
  assert.ok(line2.includes('"jq"'), 'installed jq package preserved')

  // Claimed account auto-created /mnt/home/alice, virtual /etc/passwd, /proc/users, mail, sudo, &>
  const multi = await runOnOs(app, {
    name: 'dev',
    ephemeral: 'never',
    cmd: [
      'cd && pwd',
      'id -un',
      'which jq echo',
      'cat /etc/passwd | grep alice',
      'cat /proc/self/uid',
      'chronolog mail send alice "hello world"',
      'chronolog mail read alice | grep "hello world"',
      'chronolog sudo "install rg" | grep "sudo approval requested"',
      'f=$(mktemp); (echo o; echo e >&2) &> "$f"; cat "$f"',
    ].join(' && '),
  })
  assert.equal(multi.result.exitCode, 0, multi.result.stderr)
  assert.ok(multi.result.stdout.includes('/mnt/home/alice'))
  assert.ok(multi.result.stdout.includes('/pkg/jq'))
  assert.ok(multi.result.stdout.includes('alice:x:1001:1000:alice:/mnt/home/alice:/bin/sh'))
  assert.ok(multi.result.stdout.includes('hello world'))
  assert.ok(multi.result.stdout.includes('sudo approval requested'))
})

test('multi-program bindProcTree and reactive bus/watch driver wake sleeping daemons', async t => {
  const { app } = await openSession(t, { topics: ['os/dev', 'vfs', 'procs'] })
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })

  const artifactsDir = resolve(import.meta.dirname, '../packages/wasm-os/artifacts')
  const loadCont = name => ({
    ...JSON.parse(readFileSync(resolve(artifactsDir, `${name}.continuation.json`), 'utf8')),
    bytes: new Uint8Array(readFileSync(resolve(artifactsDir, `${name}.continuation.wasm`))),
  })
  const bound = await bindProcTree(app, {
    topic: 'procs',
    domain: 'os',
    programs: [
      { name: 'life-sim', compiledProgram: loadCont('life-sim'), maxFuel: 2_000_000 },
      { name: 'canvas-paint', compiledProgram: loadCont('canvas-paint'), maxFuel: 2_000_000 },
    ],
  })
  assert.equal(bound.descriptors.length, 2)
  assert.ok(bound.programs['life-sim'].descriptorRef)
  assert.ok(bound.programs['canvas-paint'].descriptorRef)

  await spawnProc(app, {
    topic: 'procs',
    domain: 'os',
    pid: 'life-1',
    descriptorRef: bound.programs['life-sim'].descriptorRef,
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 2_000_000 },
  })
  const before = await app.query('procs', { query: 'get', arguments: { pid: 'life-1' } })
  assert.equal(before.frame.step, 0)

  const driver = createProcTreeDriver(app, {
    topic: 'procs',
    domain: 'os',
    busDir: '/var/run/bus',
    attest: true,
  })
  await driver.tick()

  // Guest command talks to sleeping daemon via `/mnt/var/run/bus/life-1.ndjson` (`chronolog proc send`)
  const sendRes = await runOnOs(app, {
    name: 'dev',
    ephemeral: 'never',
    cmd: `chronolog proc send life-1 '{"type":"step"}'`,
  })
  assert.equal(sendRes.result.exitCode, 0, sendRes.result.stderr)

  await driver.tick()
  const after = await app.query('procs', { query: 'get', arguments: { pid: 'life-1' } })
  assert.equal(after.frame.step, 1, 'bus message woke sleeping life-sim daemon and advanced generation')
})

test('guests cannot signal or kill another user process via bus or direct signalProc', async t => {
  const { app, host, genesis } = await openSession(t, { topics: ['os/dev', 'vfs', 'procs'] })
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { allowPublicWrite: true } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })

  const artifactsDir = resolve(import.meta.dirname, '../packages/wasm-os/artifacts')
  const lifeProgram = {
    ...JSON.parse(readFileSync(resolve(artifactsDir, 'life-sim.continuation.json'), 'utf8')),
    bytes: new Uint8Array(readFileSync(resolve(artifactsDir, 'life-sim.continuation.wasm'))),
  }
  const bound = await bindProcTree(app, {
    topic: 'procs',
    domain: 'os',
    allowPublicWrite: true,
    programs: [{ name: 'life-sim', compiledProgram: lifeProgram, maxFuel: 2_000_000 }],
  })

  // Owner spawns two processes: default signal:'owner'/deliver:'writers' and fully private owner-only.
  await spawnProc(app, {
    topic: 'procs',
    domain: 'os',
    pid: 'victim',
    descriptorRef: bound.programs['life-sim'].descriptorRef,
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 2_000_000 },
  })
  await spawnProc(app, {
    topic: 'procs',
    domain: 'os',
    pid: 'private-daemon',
    descriptorRef: bound.programs['life-sim'].descriptorRef,
    permissions: { compute: 'writers', deliver: 'owner', signal: 'owner', fork: 'owner' },
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 2_000_000, quantumFuel: 2_000_000 },
  })

  // Open guest writes on the log so an anonymous guest can run OS commands and write VFS.
  await app.setGuestWrites({ who: 'anyone', topics: null })
  await app.sync()

  const guestApp = await LogApplicationSession.open({
    genesis,
    host,
    identity: createLogIdentity(),
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  })
  t.after(() => guestApp.close())
  await guestApp.sync()

  // 1. Direct signalProc from guest MUST be refused by chronolog/proc-tree.
  await assert.rejects(
    () => signalProc(guestApp, { topic: 'procs', domain: 'os', pid: 'victim', signal: 'SIGKILL' }),
    /proc:signal_denied/,
    'guest direct signalProc must be denied',
  )

  // 2. Guest attempts confused-deputy escalation through `/mnt/var/run/bus/*.ndjson`:
  //    - `chronolog proc signal victim SIGKILL`
  //    - raw cross-file spoofed PID in another bus file
  //    - `chronolog proc send` against both `victim` (deliver:'writers' on guest-writable bus) and `private-daemon` (deliver:'owner')
  const driver = createProcTreeDriver(app, {
    topic: 'procs',
    domain: 'os',
    busDir: '/var/run/bus',
    attest: true,
  })
  await driver.tick()

  const attack = await runOnOs(guestApp, {
    name: 'dev',
    ephemeral: 'never',
    cmd: [
      'chronolog proc signal victim SIGKILL',
      'chronolog proc send victim \'{"type":"step"}\'',
      'chronolog proc send private-daemon \'{"type":"step"}\'',
      'echo \'{"format":"chronolog-bus/v1","topic":"procs","op":"signal","pid":"victim","payload":"SIGKILL"}\' >> /mnt/var/run/bus/other.ndjson',
    ].join(' && '),
  })
  assert.ok(attack.result, `guest bus attack command failed: ${attack.code}`)
  assert.equal(attack.result.exitCode, 0, attack.result.stderr)

  await app.sync()
  await driver.tick()
  await app.sync()

  const victimAfter = await app.query('procs', { query: 'get', arguments: { pid: 'victim' } })
  assert.notEqual(victimAfter.status, 'killed', 'guest bus signal must not kill another user process')
  assert.equal(victimAfter.lastSignal, null, 'guest bus signal must not signal another user process')
  assert.equal(victimAfter.frame.step, 0, 'guest bus send must not bypass writers deliver permission')

  const privateAfter = await app.query('procs', { query: 'get', arguments: { pid: 'private-daemon' } })
  assert.notEqual(privateAfter.status, 'killed', 'guest bus must not kill private process')
  assert.equal(privateAfter.frame.step, 0, 'guest bus send must not bypass owner deliver permission')

  // Unit assertions on canRelayBusAction policy matrix
  assert.equal(canRelayBusAction({ status: 'waiting', permissions: { signal: 'owner', deliver: 'writers' } }, 'signal', { allowBusSignals: true }), false)
  assert.equal(canRelayBusAction({ status: 'waiting', permissions: { signal: 'anyone', deliver: 'writers' } }, 'signal', { allowBusSignals: false }), false)
  assert.equal(canRelayBusAction({ status: 'waiting', permissions: { signal: 'anyone', deliver: 'writers' } }, 'signal', { allowBusSignals: true }), true)
  assert.equal(canRelayBusAction({ status: 'waiting', permissions: { signal: 'owner', deliver: 'writers' } }, 'send', { busAllowsGuests: true }), false)
  assert.equal(canRelayBusAction({ status: 'waiting', permissions: { signal: 'owner', deliver: 'anyone' } }, 'send', { busAllowsGuests: true }), true)

  // 3. Owner directly calling signalProc still succeeds cleanly.
  const killed = await signalProc(app, { topic: 'procs', domain: 'os', pid: 'victim', signal: 'SIGKILL' })
  assert.equal(killed.status, 'killed')
})

test('anonymous participants get friendly anon word-list names by default and cannot spoof mail or sudo', async t => {
  const { app, host, genesis } = await openSession(t, { topics: ['os/guarded', 'os/demo', 'vfs'] })
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { allowPublicWrite: true } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'guarded' })
  await createOs(app, { name: 'demo', anonymousNames: 'allow' })
  await app.setGuestWrites({ who: 'anyone', topics: null })
  await app.sync()

  const anonId = createLogIdentity()
  const anonApp = await LogApplicationSession.open({
    genesis,
    host,
    identity: anonId,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  })
  t.after(() => anonApp.close())
  await anonApp.sync()

  // 1. Default OS refuses custom account claim by anonymous participant.
  await assert.rejects(
    () => claimOsAccount(anonApp, { name: 'guarded', accountName: 'alice' }),
    /os:anonymous_name_restricted/,
    'anonymous participant must not claim custom username by default',
  )

  // 2. Default OS ignores command accountName and assigns a deterministic friendly anon-<adj>-<noun>,
  //    and shell USER=alice overrides cannot spoof chronolog mail, chronolog sudo, or whoami.
  const runRes = await runOnOs(anonApp, {
    name: 'guarded',
    accountName: 'alice',
    ephemeral: 'never',
    cmd: [
      'USER=alice chronolog mail send bob "hello from guest"',
      'USER=alice sh -c \'chronolog sudo "install evil"\'',
      'USER=root whoami',
      'cat /mnt/var/mail/bob.mbox',
      'cat /mnt/var/spool/sudo/sudo-*.json',
    ].join(' && '),
  })
  assert.ok(runRes.result, `anonymous guest run failed: ${runRes.code}`)
  assert.equal(runRes.result.exitCode, 0, runRes.result.stderr)
  const assigned = runRes.result.user
  assert.match(assigned, /^anon-[a-z]+-[a-z]+$/u, 'anonymous guest must receive friendly word-list anon name')
  assert.notEqual(assigned, 'alice', 'anonymous guest must not adopt requested name')
  assert.ok(runRes.result.stdout.includes(`From ${assigned} `), 'mail From header must use immutable OS user')
  assert.ok(!runRes.result.stdout.includes('From alice '), 'mail From header must not be spoofed via USER=')
  const expectedPrincipal = `sha256-${createHash('sha256').update(anonId.publicKeyHex).digest('hex')}`
  assert.ok(runRes.result.stdout.includes(`X-Chronolog-Principal: ${expectedPrincipal}`), 'mail must record principal')
  assert.ok(runRes.result.stdout.includes('X-Chronolog-Identity: anonymous'), 'mail must record anonymous identity kind')
  assert.ok(runRes.result.stdout.includes(`"requestedBy": "${assigned}"`), 'sudo requestedBy must use immutable OS user')
  assert.ok(!runRes.result.stdout.includes('"requestedBy": "alice"'), 'sudo requestedBy must not be spoofed via USER=')
  assert.ok(runRes.result.stdout.includes(`"requestedByPrincipal": "${expectedPrincipal}"`), 'sudo must record principal')
  assert.ok(runRes.result.stdout.includes('"requestedByIdentity": "anonymous"'), 'sudo must record anonymous identity kind')

  // 3. Public OS demo (anonymousNames: 'allow') lets anonymous participants pick friendly names.
  const demoRes = await runOnOs(anonApp, {
    name: 'demo',
    accountName: 'friendly_visitor',
    ephemeral: 'never',
    cmd: 'whoami',
  })
  assert.equal(demoRes.result.exitCode, 0, demoRes.result.stderr)
  assert.equal(demoRes.result.user, 'friendly_visitor')
  assert.equal(demoRes.result.stdout.trim(), 'friendly_visitor')
})

test('per-log derivation_deciders excludes anonymous guests by default and allows opt-in for public OS demos', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, {
    creator,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['os/demo', 'vfs'], order: 'arrival' }],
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
  const created = await createOs(app, { name: 'demo', anonymousNames: 'allow' })
  assert.deepEqual(app.derivationDeciders(), { roles: ['writer'], guests: 'none' })
  await app.setGuestWrites({ who: 'anyone', topics: null })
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
  await anonApp.sync()

  // Under default derivation_deciders (writer+ only), anonymous guest runs a command,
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
  await reader.sync()
  assert.match(reader.session.interruptedFolds.get('os')?.message ?? '', /DERIVATION_AWAITING_ATTESTATION/)

  // Owner (role: owner >= writer) executes & publishes the attestation -> reader settles cleanly!
  await app.sync()
  await app.session.publishAttestations()
  await app.sync()
  await reader.sync()
  assert.equal(reader.session.interruptedFolds.size, 0)
  assert.equal((await reader.query('vfs', { query: 'readRange', arguments: { path: '/hello.txt', encoding: 'utf8' } }))?.text, 'first\n')

  // Opt in for a public free-for-all OS demo: anonymous guests may now decide derivations directly.
  await app.setDerivationDeciders({ roles: ['writer'], guests: 'anyone' })
  await app.sync()
  await anonApp.sync()
  const second = await runOnOs(anonApp, {
    name: 'demo',
    ephemeral: 'never',
    cmd: 'echo second > /mnt/hello.txt',
  })
  assert.ok(second.result, `second anon run failed: ${second.code}`)
  assert.equal(second.result.exitCode, 0, second.result.stderr)

  // Reader converges purely from the anonymous guest's claim without owner attestation!
  await reader.sync()
  assert.equal(reader.session.interruptedFolds.size, 0)
  assert.equal((await reader.query('vfs', { query: 'readRange', arguments: { path: '/hello.txt', encoding: 'utf8' } }))?.text, 'second\n')
})
