// SPDX-License-Identifier: MIT
// End-to-End Verification for Chronolog-Native Unlocks 1, 2, 4 + Structured cwd:
//   - Structured `cwd` emitted directly from chronolog-shell.wasm (zero WRAP hack!)
//   - Unlock 1: Fork the Entire Computer (`forkComputer`) across VFS + SQL + Git + suspended proc-tree
//   - Unlock 2: Sleep-at-Zero-Cost Resident Daemons & Reactive Agent Loops (`createProcTreeDriver`)
//   - Unlock 4: 1-Fact CAS Package Registry Logs + Cross-Log Pure Build Cache (`registry.ts`)

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import binaryen from 'binaryen'
import {
  LogApplicationSession,
  LogService,
  createLog,
  createLogIdentity,
} from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import {
  clearPureWasiProcV3Memo,
  seedStandardModules,
} from '@chronolog/materializer'
import {
  SHELL_WASM_PATH,
  createOs,
  runOnOs,
} from '../packages/wasm-os/src/os.ts'
import { forkComputer } from '../packages/wasm-os/src/fork.ts'
import {
  bindProcTree,
  createProcTreeDriver,
  deliverToProc,
  forkProc,
  signalProc,
  spawnProc,
} from '../packages/wasm-os/src/proc-tree.ts'
import {
  createPackageRegistry,
  installFromRegistry,
  publishRegistryPackage,
} from '../packages/wasm-os/src/registry.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

function wasmFromWat(wat: string) {
  const m = binaryen.parseText(wat)
  try {
    m.setFeatures(binaryen.Features.All)
    return m.emitBinary()
  } finally {
    m.dispose()
  }
}

/** Tiny WASI preview1 filter tool: reads stdin, uppercases ASCII letters, writes to stdout. */
function buildShoutWasm() {
  const m = new binaryen.Module()
  m.setMemory(1, 4, 'memory')
  m.addFunctionImport('fd_read', 'wasi_snapshot_preview1', 'fd_read', binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32)
  m.addFunctionImport('fd_write', 'wasi_snapshot_preview1', 'fd_write', binaryen.createType([binaryen.i32, binaryen.i32, binaryen.i32, binaryen.i32]), binaryen.i32)
  const i = m.local.get(0, binaryen.i32)
  const n = m.local.get(1, binaryen.i32)
  const ch = m.local.get(2, binaryen.i32)
  const body = m.block(null, [
    m.i32.store(0, 4, m.i32.const(0), m.i32.const(256)),
    m.i32.store(0, 4, m.i32.const(4), m.i32.const(1024)),
    m.drop(m.call('fd_read', [m.i32.const(0), m.i32.const(0), m.i32.const(1), m.i32.const(16)], binaryen.i32)),
    m.local.set(1, m.i32.load(0, 4, m.i32.const(16))),
    m.local.set(0, m.i32.const(0)),
    m.loop('up', m.if(m.i32.lt_u(i, n), m.block(null, [
      m.local.set(2, m.i32.load8_u(0, 1, m.i32.add(m.i32.const(256), i))),
      m.if(
        m.i32.and(m.i32.ge_u(ch, m.i32.const(97)), m.i32.le_u(ch, m.i32.const(122))),
        m.i32.store8(0, 1, m.i32.add(m.i32.const(256), i), m.i32.sub(ch, m.i32.const(32))),
      ),
      m.local.set(0, m.i32.add(i, m.i32.const(1))),
      m.br('up'),
    ]))),
    m.i32.store(0, 4, m.i32.const(24), m.i32.const(256)),
    m.i32.store(0, 4, m.i32.const(28), n),
    m.drop(m.call('fd_write', [m.i32.const(1), m.i32.const(24), m.i32.const(1), m.i32.const(40)], binaryen.i32)),
  ])
  m.addFunction('_start', binaryen.none, binaryen.none, [binaryen.i32, binaryen.i32, binaryen.i32], body)
  m.addFunctionExport('_start', '_start')
  const bytes = m.emitBinary()
  m.dispose()
  return bytes
}

/**
 * Resident WASI daemon:
 * 1. Prints "boot\n" and suspends waiting for stdin (`await_input(60000)`).
 * 2. When woken by stdin delivery, echoes stdin to stdout and suspends waiting for an interrupt/signal (`await_input(0)`).
 * 3. When woken by catchable signal (e.g. SIGUSR1), reads event via `poll_event`, prints it, and exits 0.
 */
const RESIDENT_DAEMON_WAT = `(module
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
  (import "chronolog_proc" "await_input" (func $await_input (param i32) (result i32)))
  (import "chronolog_proc" "poll_event" (func $poll_event (param i32 i32) (result i32)))
  (memory (export "memory") 1 4)
  (data (i32.const 64) "boot\\n")
  (func (export "_start")
    (local $n i32)
    ;; 1. write "boot\\n"
    (i32.store (i32.const 0) (i32.const 64))
    (i32.store (i32.const 4) (i32.const 5))
    (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 16)))
    ;; 2. sleep waiting for stdin delivery
    (loop $wait_in
      (br_if $wait_in (i32.eqz (call $await_input (i32.const 60000)))))
    ;; 3. echo stdin
    (i32.store (i32.const 0) (i32.const 256))
    (i32.store (i32.const 4) (i32.const 256))
    (drop (call $fd_read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 16)))
    (local.set $n (i32.load (i32.const 16)))
    (i32.store (i32.const 0) (i32.const 256))
    (i32.store (i32.const 4) (local.get $n))
    (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 16)))
    ;; 4. sleep waiting for signal/event
    (loop $wait_sig
      (br_if $wait_sig (i32.eqz (call $await_input (i32.const 0)))))
    ;; 5. poll event JSON and write to stdout
    (local.set $n (call $poll_event (i32.const 512) (i32.const 512)))
    (i32.store (i32.const 0) (i32.const 512))
    (i32.store (i32.const 4) (local.get $n))
    (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 16)))
    (call $proc_exit (i32.const 0))))`

test('Unlock 1 & structured cwd: forkComputer forks VFS, SQL, Git source, and live suspended proc-tree atomically', {
  skip: !existsSync(SHELL_WASM_PATH) && 'run npm run build:wasm-os first',
  timeout: 60_000,
}, async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: alice, creatorAccountId: 'alice',
    domains: [{
      domain: 'os',
      isDefaultDomain: true,
      topics: ['vfs', 'db', 'source', 'os/dev', 'procs'],
    }],
  })
  const app = await LogApplicationSession.open({
    genesis,
    identity: alice,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
  })
  try {
    await app.sync()
    const std = await seedStandardModules(app.cas as unknown as Parameters<typeof seedStandardModules>[0]) // each vendored package declares its own copy of the class
    assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
    assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'db', module: present(std['chronolog/sql']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
    assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'source', module: present(std['chronolog/source']), exportName: 'sourceRepo', imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
    await app.sync()

    await createOs(app, { name: 'dev', domain: 'os', drive: 'vfs', packages: {} })
    const daemonWasm = wasmFromWat(RESIDENT_DAEMON_WAT)
    await bindProcTree(app, { topic: 'procs', domain: 'os', wasmBytes: daemonWasm, maxMemoryBytes: 256 * 1024, maxFuel: 100_000 })

    // Verify structured cwd emitted directly by chronolog-shell.wasm (NO WRAP hack!)
    const mk = await runOnOs(app, { name: 'dev', cmd: 'mkdir -p /mnt/work && cd /mnt/work && echo base > /mnt/work/file.txt' })
    assert.equal(mk.result?.exitCode, 0)
    assert.equal(mk.result?.cwd, '/mnt/work')
    // Read-only cd is auto-ephemeral AND still reports structured cwd!
    const ro = await runOnOs(app, { name: 'dev', cmd: 'cd /mnt/work && cat file.txt' })
    assert.equal(ro.ephemeral, true)
    assert.equal(ro.modified, false)
    assert.equal(ro.result?.stdout, 'base\n')
    assert.equal(ro.result?.cwd, '/mnt/work')

    // Seed base SQL table and spawn live suspended daemon in proc-tree
    const sqlInit = await runOnOs(app, {
      name: 'dev',
      cmd: `chronolog sql "CREATE TABLE items(k TEXT PRIMARY KEY, v TEXT)" && chronolog sql "INSERT INTO items VALUES ('a','1')"`,
      writes: ['db'],
    })
    assert.equal(sqlInit.result?.exitCode, 0, sqlInit.result?.stderr)

    const booted = present(await spawnProc(app, {
      topic: 'procs',
      domain: 'os',
      pid: 'daemon',
      lifecycle: 'resident',
      halt: { mode: 'quantum', fuelPolicy: 'lifetime', maxFuel: 100_000, quantumFuel: 10_000 },
    }))
    assert.equal(booted.status, 'waiting')
    assert.equal(booted.stdout, 'boot\n')

    // 1. Fork the ENTIRE computer onto a speculative branch and DISCARD it
    const doomed = await forkComputer(app, { domain: 'os', osName: 'dev', drive: 'vfs', procTopic: 'procs' })
    await doomed.run({ cmd: 'echo throwaway > /mnt/work/discarded.txt' })
    const doomedDiff = await doomed.diff()
    assert.deepEqual(doomedDiff.vfs.added, ['/work/discarded.txt'])
    await doomed.discard()
    // Parent untouched
    const checkAfterDiscard = await runOnOs(app, { name: 'dev', cmd: 'test -f /mnt/work/discarded.txt && echo yes || echo no' })
    assert.equal(checkAfterDiscard.result?.stdout.trim(), 'no')

    // 2. Fork the ENTIRE computer again, mutate VFS + SQL + Git source + advance live proc-tree, diff, then PUBLISH atomically!
    const fork = await forkComputer(app, { domain: 'os', osName: 'dev', drive: 'vfs', procTopic: 'procs' })
    const rVfs = await fork.run({ cmd: 'echo forked-v2 > /mnt/work/speculative.txt' })
    assert.equal(rVfs.result?.exitCode, 0)
    const rSql = await fork.run({
      cmd: `chronolog sql "INSERT INTO items VALUES ('b','2')"`,
      writes: ['db'],
    })
    assert.equal(rSql.result?.exitCode, 0, rSql.result?.stderr)
    const rGit = await fork.run({
      cmd: 'mkdir -p /mnt/repo && cd /mnt/repo && git init -b feature && git config user.name Alice && git config user.email alice@example.test && echo "hi" > README.md && git add README.md && git commit -m "from-fork" && git remote add origin chronolog::source && git push origin feature',
      writes: ['source'],
    })
    assert.equal(rGit.result?.exitCode, 0, rGit.result?.stderr)
    // Advance suspended daemon on the fork!
    await deliverToProc(fork, { topic: 'procs', domain: 'os', pid: 'daemon', kind: 'stdin', data: 'fork-msg\n', step: true })

    const diff = await fork.diff()
    assert.ok(diff.vfs.added.includes('/work/speculative.txt'))
    assert.equal(diff.procs.length, 1)
    assert.equal(present(diff.procs[0]).pid, 'daemon')
    assert.equal(present(diff.procs[0]).step, 2)

    // Parent is STILL completely untouched before publish
    const parentDaemonBefore = await app.query('procs', { query: 'get', arguments: { pid: 'daemon' } })
    assert.equal(parentDaemonBefore.step, 1)
    assert.equal(parentDaemonBefore.stdout, 'boot\n')
    const parentSqlBefore = await runOnOs(app, { name: 'dev', cmd: `chronolog sql "SELECT COUNT(*) AS n FROM items"` })
    assert.ok(parentSqlBefore.result?.stdout.includes('1'))

    // Publish atomically back to parent computer!
    await fork.publish()
    const parentFile = await runOnOs(app, { name: 'dev', cmd: 'cat /mnt/work/speculative.txt' })
    assert.equal(parentFile.result?.stdout, 'forked-v2\n')
    const parentSqlAfter = await runOnOs(app, { name: 'dev', cmd: `chronolog sql "SELECT COUNT(*) AS n FROM items"` })
    assert.ok(parentSqlAfter.result?.stdout.includes('2'))
    const parentBranch = await app.query<{ sha?: string }>('source', { kind: 'resolve', ref: 'feature' })
    assert.match(parentBranch?.sha ?? '', /^[0-9a-f]{40}$/u)
    const parentDaemonAfter = await app.query('procs', { query: 'get', arguments: { pid: 'daemon' } })
    assert.equal(parentDaemonAfter.step, 2)
    assert.equal(parentDaemonAfter.stdout, 'boot\nfork-msg\n')
  } finally {
    await app.close()
  }
})

test('Unlock 2: sleep-at-zero-cost resident WASI daemon driven by createProcTreeDriver', {
  timeout: 60_000,
}, async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: alice, creatorAccountId: 'alice',
    domains: [{
      domain: 'os',
      isDefaultDomain: true,
      topics: ['procs'],
    }],
  })
  const app = await LogApplicationSession.open({
    genesis,
    identity: alice,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: 'deferred' },
  })
  try {
    await app.sync()
    const daemonWasm = wasmFromWat(RESIDENT_DAEMON_WAT)
    await bindProcTree(app, { topic: 'procs', domain: 'os', wasmBytes: daemonWasm, maxMemoryBytes: 256 * 1024, maxFuel: 100_000 })

    const d1 = present(await spawnProc(app, {
      topic: 'procs',
      domain: 'os',
      pid: 'agent-1',
      lifecycle: 'resident',
      halt: { mode: 'quantum', fuelPolicy: 'lifetime', maxFuel: 100_000, quantumFuel: 10_000 },
      attest: true,
    }))
    assert.equal(d1.status, 'waiting')
    assert.equal(d1.stdout, 'boot\n')

    // O(1) CoW fork a second sleeping daemon
    const d2 = present(await forkProc(app, { topic: 'procs', domain: 'os', pid: 'agent-1', childPid: 'agent-2' }))
    assert.equal(d2.checkpointRoot, d1.checkpointRoot)
    assert.equal(d2.ramRoot, d1.ramRoot)

    // Driver at rest: ZERO CPU when inboxes are empty and deadline not reached
    let nowMs = 1_000
    const driver = createProcTreeDriver(app, { topic: 'procs', domain: 'os', attest: 'deferred', now: () => nowMs })
    const idle1 = await driver.tick()
    assert.equal(idle1.idle, true)
    assert.equal(idle1.stepped.length, 0)

    // Deliver job to agent-1 WITHOUT stepping inline -> driver wakes ONLY agent-1!
    await deliverToProc(app, { topic: 'procs', domain: 'os', pid: 'agent-1', kind: 'stdin', data: 'task-42\n', step: false })
    const wake1 = await driver.tick()
    assert.equal(wake1.idle, false)
    assert.equal(wake1.stepped.length, 1)
    assert.equal(present(wake1.stepped[0]).pid, 'agent-1')
    assert.equal(present(wake1.stepped[0]).reason, 'inbox')

    const afterWake1 = await app.query('procs', { query: 'get', arguments: { pid: 'agent-1' } })
    assert.equal(afterWake1.status, 'waiting')
    assert.equal(afterWake1.stdout, 'boot\ntask-42\n')

    // Back to 0 CPU immediately!
    assert.equal((await driver.tick()).idle, true)

    // Send catchable SIGUSR1 to agent-1 -> driver wakes it, daemon reads signal event & exits 0!
    await signalProc(app, { topic: 'procs', domain: 'os', pid: 'agent-1', signal: 'SIGUSR1', step: false })
    const wakeSig = await driver.tick()
    assert.equal(wakeSig.stepped.length, 1)
    assert.equal(present(wakeSig.stepped[0]).status, 'exited')
    const exited = await app.query<{ exitCode: number | null, stdout: string }>('procs', { query: 'get', arguments: { pid: 'agent-1' } })
    assert.equal(exited.exitCode, 0)
    assert.ok(exited.stdout.includes('SIGUSR1'))

    // Hard-kill sleeping fork agent-2 via SIGKILL without running any Wasm!
    const killed = present(await signalProc(app, { topic: 'procs', domain: 'os', pid: 'agent-2', signal: 'SIGKILL' }))
    assert.equal(killed.status, 'killed')
    assert.equal(driver.stats().totalSteps, 2)
  } finally {
    await app.close()
  }
})

test('Unlock 4: 1-fact CAS package registry log installs signed /pkg tool across 2 independent logs with cross-log pure build cache hit', {
  skip: !existsSync(SHELL_WASM_PATH) && 'run npm run build:wasm-os first',
  timeout: 60_000,
}, async () => {
  clearPureWasiProcV3Memo()
  const shoutWasm = buildShoutWasm()

  // 1. Standalone Package Registry Log published by Alice
  const regHost = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const regGenesis = await createLog(regHost, { finality: quickSettlement(regHost),
    creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'registry', isDefaultDomain: true, topics: ['packages'] }],
  })
  const regApp = await LogApplicationSession.open({
    genesis: regGenesis,
    identity: alice,
    host: regHost,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
  })

  // Helper: spin up a completely independent user workspace log (separate host, identity, CAS, logId)
  const openWorkspace = async (accountId: string) => {
    const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
    const id = createLogIdentity()
    const genesis = await createLog(host, { finality: quickSettlement(host),
      creator: id, creatorAccountId: accountId,
      domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
    })
    const app = await LogApplicationSession.open({
      genesis,
      identity: id,
      host,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
      derive: { policy: { mode: 'execute' }, attest: false },
    })
    await app.sync()
    const std = await seedStandardModules(app.cas as unknown as Parameters<typeof seedStandardModules>[0]) // each vendored package declares its own copy of the class
    assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
    await app.sync()
    await createOs(app, { name: 'dev', domain: 'os', drive: 'vfs', packages: {} })
    return app
  }

  const logA = await openWorkspace('bob')
  const logB = await openWorkspace('carol')
  try {
    await regApp.sync()
    await createPackageRegistry(regApp, { topic: 'packages', domain: 'registry' })
    const pub = await publishRegistryPackage(regApp, {
      topic: 'packages',
      domain: 'registry',
      name: 'shout',
      version: '1.0.0',
      wasmBytes: shoutWasm,
      description: 'Uppercase stdin filter',
    })
    assert.equal(pub.name, 'shout')
    assert.equal(pub.version, '1.0.0')
    assert.equal(pub.publisherKey, alice.id)

    // Reject untrusted publisher
    await assert.rejects(
      () => installFromRegistry(logA, {
        registryApp: regApp,
        osName: 'dev',
        pkgName: 'shout',
        verifyPublisher: 'deadbeef'.repeat(8),
      }),
      /REGISTRY_PUBLISHER_UNTRUSTED/,
    )

    // Install signed `shout@1.0.0` from Registry Log into TWO independent user logs in 1 fact each!
    const instA = await installFromRegistry(logA, {
      registryApp: regApp,
      osName: 'dev',
      pkgName: 'shout',
      verifyPublisher: alice.publicKeyHex,
    })
    const instB = await installFromRegistry(logB, {
      registryApp: regApp,
      osName: 'dev',
      pkgName: 'shout',
      verifyPublisher: alice.publicKeyHex,
    })
    assert.equal(instA.ref, instB.ref)

    // Run pure derivation on Log A -> populates global cross-log pure memo cache!
    const resA = await runOnOs(logA, {
      name: 'dev',
      cmd: 'echo "hello cross-log cache" | shout',
      pure: true,
      ephemeral: 'never',
      attest: false,
    })
    assert.equal(resA.result?.exitCode, 0)
    assert.equal(resA.result?.stdout, 'HELLO CROSS-LOG CACHE\n')

    // Run identical pure derivation on completely independent Log B -> CROSS-LOG CACHE HIT!
    // Spy on WebAssembly.Instance to prove ZERO Wasm execution occurs on Log B!
    const OrigInstance = WebAssembly.Instance
    let wasmInstancesOnLogB = 0
    WebAssembly.Instance = new Proxy(OrigInstance, {
      construct(target, args, newTarget) {
        wasmInstancesOnLogB++
        return Reflect.construct(target, args, newTarget)
      },
    })
    try {
      const resB = await runOnOs(logB, {
        name: 'dev',
        cmd: 'echo "hello cross-log cache" | shout',
        pure: true,
        ephemeral: 'never',
        attest: false,
      })
      assert.equal(resB.result?.exitCode, 0)
      assert.equal(resB.result?.stdout, 'HELLO CROSS-LOG CACHE\n')
      assert.equal(wasmInstancesOnLogB, 0, 'Log B must hit cross-log pure memo cache with ZERO Wasm instantiations!')
    } finally {
      WebAssembly.Instance = OrigInstance
    }
  } finally {
    await Promise.all([regApp.close(), logA.close(), logB.close()])
  }
})
