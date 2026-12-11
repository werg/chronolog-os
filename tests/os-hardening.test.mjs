// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import test from 'node:test'
import { seedStandardModules } from '@chronolog/materializer'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { claimOsAccount, createOs, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { applyEnv, lockEnv } from '../packages/wasm-os/src/env.mjs'
import { bindProcTree, createProcTreeDriver, spawnProc } from '../packages/wasm-os/src/proc-tree.mjs'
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
