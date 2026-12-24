// SPDX-License-Identifier: MIT
// End-to-end Git reducer integration: clone, commit, and push inside a shared Linux machine
// derivation over `/mnt/chronolog/source/*` and `git-remote-chronolog`, applied atomically to
// `chronolog/source` in the same fact via `applyFrom`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  LogApplicationSession, LogService, admitPrincipal, createLog, createLogIdentity,
} from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { createMachine, linuxBootBundle, runOnMachine } from '../packages/vm/src/machines.mjs'
import { REACTOR_WASM_PATH } from '../packages/riscv-core/ts/reactor.mjs'
import { quickSettlement } from './helpers.mjs'
import { present } from './present.mjs'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.mjs'

let hasArtifacts = existsSync(REACTOR_WASM_PATH)
if (hasArtifacts) {
  try { linuxBootBundle() } catch { hasArtifacts = false }
}

test('vm/<name> + chronolog/source: git commit, push, and clone run inside a derivation and apply atomically', {
  skip: !hasArtifacts && 'build Linux artifacts and reactor first',
  timeout: 180_000,
}, async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const bob = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'source', 'vm/dev'] }],
  })
  await admitPrincipal(host, genesis.logId, { admitter: alice, principalHex: bob.publicKeyHex, role: 'writer', accountId: 'bob' })

  const open = async (identity, policy, attest = false) => {
    const app = await LogApplicationSession.open({
      genesis,
      identity,
      host,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
      derive: { policy, attest },
    })
    await app.sync()
    return app
  }

  const submitter = await open(alice, { mode: 'execute' }, true)
  const truster = await open(bob, { mode: 'trust', trustedSigners: new Set([alice.id]), threshold: 1 }, false)
  try {
    const std = await seedStandardModules(/** @type {any} */ (submitter.cas)) // each vendored package declares its own copy of the class
    assert.equal((await submitter.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
    assert.equal((await submitter.session.bindTopic({ domain: 'os', topic: 'source', module: std['chronolog/source'], exportName: 'sourceRepo', imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
    await submitter.sync()

    await createMachine(submitter, { name: 'dev' })

    // 1. Initialize a repo inside Linux, commit a file, and push to `chronolog::source` in ONE fact!
    const t0 = Date.now()
    const pushed = await runOnMachine(submitter, {
      name: 'dev',
      writes: ['source'],
      accountName: 'alice',
      cmd: [
        'set -e',
        'mkdir -p /tmp/repo && cd /tmp/repo',
        'git init -b main >/dev/null',
        'git config user.name Alice',
        'git config user.email alice@example.test',
        'mkdir -p src',
        'printf "hello from reducer git\\n" > README.md',
        'printf "export const x = 42;\\n" > src/app.js',
        'git add README.md src/app.js',
        'GIT_AUTHOR_DATE="1700000000 +0000" GIT_COMMITTER_DATE="1700000000 +0000" git commit -m "initial" >/dev/null',
        'git remote add origin chronolog::source',
        'git push origin main 2>&1',
        'git rev-parse HEAD',
      ].join(' && '),
    })
    console.log(`# git commit + push in derivation: ${Date.now() - t0} ms`)
    assert.ok(pushed.result, `push refused: ${pushed.code}`)
    assert.equal(pushed.result.exitCode, 0, pushed.result.stderr + '\n' + pushed.result.stdout)
    const pushedSha = present(pushed.result.stdout.trim().split('\n').at(-1))
    assert.match(pushedSha, /^[0-9a-f]{40}$/u)

    // The `source` topic's main ref moved atomically in the exact same fact!
    const resolved = await submitter.query('source', { kind: 'resolve', ref: 'main' })
    assert.equal(resolved.sha, pushedSha)

    // A trusting replica catches up with ZERO local execution and agrees on `source`!
    await truster.caughtUp()
    assert.deepEqual(await truster.query('source', { kind: 'resolve', ref: 'main' }), { sha: pushedSha })

    // 2. Pushing without declaring `writes: ['source']` is refused cleanly inside the guest
    const undeclared = await runOnMachine(submitter, {
      name: 'dev',
      accountName: 'alice',
      cmd: [
        'mkdir -p /tmp/r2 && cd /tmp/r2',
        'git init -b feat >/dev/null',
        'git config user.name Alice && git config user.email alice@example.test',
        'echo nope > x.txt && git add x.txt',
        'GIT_AUTHOR_DATE="1700000010 +0000" GIT_COMMITTER_DATE="1700000010 +0000" git commit -m "nope" >/dev/null',
        'git push chronolog::source feat 2>&1; echo rc=$?',
      ].join(' && '),
    })
    assert.ok(undeclared.result)
    assert.match(undeclared.result.stdout, /vm:undeclared_write/u)
    assert.equal((await submitter.query('source', { kind: 'resolve', ref: 'feat' })).sha, null)

    // 3. Clone `chronolog::source` in a fresh run (reads commits, trees, and blobs from CAS!),
    //    verify exact file contents, commit a second change, and push back!
    const cloned = await runOnMachine(submitter, {
      name: 'dev',
      writes: ['source'],
      accountName: 'alice',
      cmd: [
        'set -e',
        'git clone chronolog::source /tmp/clone 2>&1',
        'cd /tmp/clone',
        'cat README.md',
        'cat src/app.js',
        'git config user.name Alice && git config user.email alice@example.test',
        'printf "second line\\n" >> README.md',
        'git add README.md',
        'GIT_AUTHOR_DATE="1700000020 +0000" GIT_COMMITTER_DATE="1700000020 +0000" git commit -m "second" >/dev/null',
        'git push origin main 2>&1',
        'git rev-parse HEAD',
      ].join(' && '),
    })
    assert.ok(cloned.result, `clone+push refused: ${cloned.code}`)
    assert.equal(cloned.result.exitCode, 0, cloned.result.stderr + '\n' + cloned.result.stdout)
    assert.match(cloned.result.stdout, /hello from reducer git/u)
    assert.match(cloned.result.stdout, /export const x = 42;/u)
    const secondSha = present(cloned.result.stdout.trim().split('\n').at(-1))
    assert.match(secondSha, /^[0-9a-f]{40}$/u)
    assert.notEqual(secondSha, pushedSha)
    assert.equal((await submitter.query('source', { kind: 'resolve', ref: 'main' })).sha, secondSha)

    await truster.sync()
    assert.equal((await truster.query('source', { kind: 'resolve', ref: 'main' })).sha, secondSha)
  } finally {
    await submitter.close()
    await truster.close()
  }
})
