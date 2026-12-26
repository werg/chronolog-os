// SPDX-License-Identifier: MIT
// Upgrading the image of a bound OS (`upgradeOs`): the topic is bound again with the new job builds
// and keeps its state and settings; a process started before keeps running on its own descriptor,
// a new spawn uses the new jobs; the same image twice submits nothing; a device without the log's
// bind right is refused; and a replica that folds the log again, executing or trusting, agrees.
import assert from 'node:assert/strict'
import test from 'node:test'
import binaryen from 'binaryen'
import { createLogIdentity, LogApplicationSession } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { execOnOs, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { bindJobTree, jobDescriptors, osImageDigest, upgradeOs } from '../packages/wasm-os/src/os.ts'
import { buildJobProgram } from '../scripts/build-job-programs.ts'
import type { Cas, OsConfig } from '../packages/wasm-os/src/shapes.ts'
import { openJobOs, plain } from './job-helpers.ts'
import { openGuestWrites, type DeriveOptions } from './helpers.ts'
import { present } from './present.ts'

// Echoes each line it reads, after a two-letter tag; exits at end of input.
const echo = (tag: string, prompt = false) => {
  const module = binaryen.parseText(`(module
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1)
    (data (i32.const 100) "${tag}")
    (data (i32.const 200) ">>> ")
    (func (export "_start")
      ${prompt ? `(i32.store (i32.const 0) (i32.const 200))
        (i32.store (i32.const 4) (i32.const 4))
        (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))` : ''}
      (loop $next
        (i32.store (i32.const 0) (i32.const 102)) (i32.store (i32.const 4) (i32.const 64))
        (drop (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 8)))
        (if (i32.eqz (i32.load (i32.const 8))) (then (call $exit (i32.const 0))))
        (i32.store (i32.const 16) (i32.const 100)) (i32.store (i32.const 20) (i32.add (i32.const 2) (i32.load (i32.const 8))))
        (drop (call $write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)))
        (br $next))))`)
  const bytes = module.emitBinary()
  module.dispose()
  return buildJobProgram(bytes)
}

test('an OS bound with an old image is upgraded in place: old processes keep running, new spawns get the new jobs', { timeout: 180_000 }, async t => {
  const [a1, a2, b] = await Promise.all([echo('a:'), echo('A:'), echo('b:')])
  const g = await openJobOs(t, async cas => ({ echo: await putJobProgram(cas, a1) }))
  const binding = (topic: string) => present(present(g.app.session.authority).latest().registers.bindings.get(topic))
  const cfg = (topic: string) => binding(topic).config as OsConfig
  const before = binding('os/dev')
  const beforeCfg = before.config as OsConfig
  assert.equal(await g.app.query('os/dev', { query: 'image' }), beforeCfg.image)
  assert.equal(beforeCfg.image, osImageDigest({ packages: {}, jobs: { ...beforeCfg.jobs } }), 'createOs records the image it binds')

  const old = present(await g.exec(['echo'], 'old'))
  assert.equal(old.status, 'waiting')
  assert.match(plain((await g.send('old', 'one\r')).stdout), /a:one/u)
  const runs = (await g.app.query<{ results: unknown[] }>('os/dev', null)).results.length

  // A device without the bind right (a guest the log lets write) cannot upgrade the OS.
  await openGuestWrites(g.app)
  await g.app.sync()
  const guest = await LogApplicationSession.open({ genesis: g.genesis, host: g.host, identity: createLogIdentity(),
    store: new MemoryBytesStore(), syncIntervalMs: 0, derive: { policy: { mode: 'execute' } } })
  t.after(() => guest.close())
  await guest.caughtUp()
  const shipped = async (cas: Cas) => ({ echo: await putJobProgram(cas, a2), echo2: await putJobProgram(cas, b) })
  await assert.rejects(upgradeOs(guest, { name: 'dev', packages: {}, jobs: await shipped(guest.cas) }), /OS_UPGRADE_REFUSED:os\/dev:/u)
  await g.app.sync()
  assert.equal(binding('os/dev').programHash, before.programHash, 'a refused upgrade changes nothing')

  const jobs = await shipped(g.app.cas)
  const done = await upgradeOs(g.app, { name: 'dev', packages: {}, jobs })
  assert.equal(done.upgraded, true)
  const after = binding('os/dev')
  const afterCfg = after.config as OsConfig
  assert.notEqual(after.programHash, before.programHash)
  assert.deepEqual({ ...afterCfg.jobs }, jobs)
  assert.equal(afterCfg.image, done.image)
  assert.equal(osImageDigest({ packages: {}, jobs }), done.image, 'a page can compute the image it ships')
  assert.equal(await g.app.query('os/dev', { query: 'image' }), done.image)
  assert.deepEqual([...present(cfg('procs').derive?.descriptors)].sort(),
    [...new Set([...jobDescriptors(beforeCfg), ...jobDescriptors(afterCfg)])].sort(), 'the process tree keeps the old job build')
  const state = await g.app.query<{ results: unknown[] }>('os/dev', null)
  assert.equal(state.results.length, runs, 'the OS keeps its state')

  // The same image again submits nothing.
  const bind = g.app.session.bindTopic.bind(g.app.session)
  let binds = 0
  g.app.session.bindTopic = params => { binds++; return bind(params) }
  const repeated = await upgradeOs(g.app, { name: 'dev', packages: {}, jobs })
  assert.equal(binds, 0, 'an OS already on the image is not bound again')
  assert.equal(repeated.upgraded, false)
  g.app.session.bindTopic = bind

  // The process started before the upgrade keeps its own build; new spawns use the new jobs.
  assert.match(plain((await g.send('old', 'two\r')).stdoutDelta), /a:two/u)
  await g.exec(['echo'], 'new')
  assert.match(plain((await g.send('new', 'three\r')).stdoutDelta), /A:three/u)
  await g.exec(['echo2'], 'second')
  assert.match(plain((await g.send('second', 'four\r')).stdoutDelta), /b:four/u)

  // A replica folding the log from the start, executing or trusting, reaches the same processes.
  const procs = async (session: LogApplicationSession) => Object.fromEntries(await Promise.all(['old', 'new', 'second'].map(async pid => {
    const p = await g.proc(pid, session)
    return [pid, { status: p?.status, stdout: p?.stdout, stateRoot: p?.stateRoot ?? null }]
  })))
  const expected = await procs(g.app)
  for (const derive of ([{ policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: new Set([g.identity.id]), threshold: 1 } }] as DeriveOptions[])) {
    const replica = await g.open(derive)
    assert.ok(replica.session.authority)
    t.after(() => replica.close())
    await replica.caughtUp()
    assert.deepEqual(await procs(replica), expected, JSON.stringify(derive))
    assert.equal(present(replica.session.authority.latest().registers.bindings.get('os/dev')).programHash, after.programHash)
  }
})

test('the image digest reads the indexes, not the image, so an owner device checks it on every open', t => {
  const started = performance.now()
  const image = osImageDigest()
  const elapsed = performance.now() - started
  t.diagnostic(`osImageDigest of the preinstalled image: ${elapsed.toFixed(1)} ms`)
  assert.match(image, /^[0-9a-f]{64}$/u)
  assert.equal(osImageDigest(), image, 'the same options give the same digest')
  assert.notEqual(osImageDigest({ maxFuel: 1 }), image, 'the limits are part of the image')
  assert.ok(elapsed < 1000, `the digest took ${elapsed} ms`)
})

test('template reuse requires the original protected boot and launch profile', { timeout: 120_000 }, async t => {
  // A tiny waiting WASI guest for mutation coverage. The complete CPython
  // equivalence test runs the committed interpreter in python-jobs.test.mjs.
  const guest = async (cas: Cas, tag: string) => ({ python: { descriptor: await putJobProgram(cas, await echo(tag, true)),
    argv: ['/pkg/python3/bin/python3.wasm'], env: { PYTHON_BASIC_REPL: '1', PYTHONUSERBASE: '/mnt/shared/.venv' } } })
  const g = await openJobOs(t, cas => guest(cas, 'a:'))
  const start = (pid: string, options: Record<string, unknown> = {}) => g.exec(['python'], pid, { useTemplate: true, ...options })
  const cold = present(await start('cold'))
  assert.ok(cold.children)
  assert.equal(cold.children.length, 1, JSON.stringify(cold).slice(0, 1000))
  const [pidRaw] = cold.children
  const pid = present(pidRaw)
  assert.equal(present((await start('warm'))).parentPid, pid)
  assert.equal(present((await start('cwd', { cwd: '/mnt/other' }))).parentPid, null, 'changed cwd must cold boot')
  await g.send(pid, 'changed\r')
  assert.equal(present((await start('dirty'))).parentPid, null, 'dirty template must cold boot')
  await g.writeFile('/changed.txt', 'new')
  assert.equal(present((await start('changed'))).parentPid, null, 'changed drive must cold boot')
  await upgradeOs(g.app, { name: 'dev', packages: {}, jobs: await guest(g.app.cas, 'b:') })
  assert.equal(present((await start('new-image'))).parentPid, null, 'replacement job must cold boot')
  assert.match(String((await g.send('new-image', 'line\r')).stdout), /b:line/u)
  for (const derive of ([{ policy: { mode: 'execute' } },
    { policy: { mode: 'trust', trustedSigners: new Set([g.identity.id]), threshold: 1 } }] as import('./helpers.ts').DeriveOptions[])) {
    const replica = await g.open(derive)
    try {
      await replica.caughtUp()
      for (const id of ['warm', pid, 'dirty', 'changed', 'new-image']) {
        assert.deepEqual(await g.proc(id, replica), await g.proc(id), id)
      }
    } finally { await replica.close() }
  }
  await openGuestWrites(g.app)
  await g.app.sync()
  const other = await LogApplicationSession.open({ genesis: g.genesis, host: g.host, identity: createLogIdentity(),
    store: new MemoryBytesStore(), syncIntervalMs: 0, derive: { policy: { mode: 'execute' } } })
  t.after(() => other.close())
  await other.caughtUp()
  const launch = (pid: string) => execOnOs(other, { name: 'dev', argv: ['python'], pid, useTemplate: true, cwd: '/mnt',
    tty: { cols: 80, rows: 24 }, permissions: { compute: 'anyone', deliver: 'anyone', fork: 'anyone', signal: 'owner' } })
  const guestCold = present(await launch('guest-cold'))
  assert.ok(guestCold.children)
  assert.equal(guestCold.parentPid, null)
  const guestWarm = present(await launch('guest-warm'))
  assert.ok(guestWarm.permissions)
  assert.equal(guestWarm.parentPid, present(guestCold.children[0]))
  assert.equal(guestWarm.permissions.deliver, 'anyone')
  const refused = await (await other.submit({ updates: [{ topic: 'procs', command: 'deliver',
    input: { command: 'deliver', arguments: { pid: guestWarm.parentPid, kind: 'stdin', data: 'n=1\r', step: true } } }] })).materialized()
  assert.equal(refused.rejectionCode, 'proc:deliver_denied', 'guest must not be able to type into its template')
  await g.app.sync()
  const made = await (await g.app.submit({ updates: ['/shared', '/shared/.venv'].map(path => ({
    topic:'vfs', command:'mkdir', input:{command:'mkdir', arguments:{path}},
  }))})).materialized()
  assert.equal(made.outcome, 'accepted', made.rejectionCode ?? undefined)
  assert.deepEqual(present((await start('user-site'))).children, [], 'custom user sites must never seed a template')
})

test('foreground exec routes to the root binding and rejects a different signed destination', { timeout: 120_000 }, async t => {
  const { deliverToProc } = await import('../packages/wasm-os/src/proc-tree.ts')
  const { processTreeTopic, PROCESS_TREE_PREFIX } = await import('../packages/wasm-os/src/jobs.ts')
  const g = await openJobOs(t, async cas => ({ echo: await putJobProgram(cas, await echo('a:')) }),
    { os: { packages: {}, procs: PROCESS_TREE_PREFIX } })
  for (const rootPid of ['one', 'two']) await bindJobTree(g.app, { name: 'dev', rootPid })
  await assert.rejects(bindJobTree(g.app, { name: 'dev', rootPid: 'one' }), /OS_TREE_ALREADY_BOUND/)
  const launch = (pid: string, procs = PROCESS_TREE_PREFIX) => g.exec(['echo'], pid, { procs })
  await assert.rejects(launch('one', processTreeTopic('two')), /os:exec_unstarted/, 'exec must not redirect a spawn')
  await launch('one')
  const other = await launch('two')
  await deliverToProc(g.app, { topic: processTreeTopic('one'), pid: 'one', kind: 'stdin', data: 'hi\n', step: true })
  const get = (pid: string) => g.app.query<{ stdout: string }>(processTreeTopic(pid), { query: 'get', arguments: { pid } })
  assert.match((await get('one')).stdout, /a:hi/)
  assert.deepEqual(await get('two'), other)
  const jobs = { echo: await putJobProgram(g.app.cas, await echo('b:')) }
  const bindings = () => present(g.app.session.authority).latest().registers.bindings
  const before = present(bindings().get(processTreeTopic('one'))).programHash
  await upgradeOs(g.app, { name: 'dev', packages: {}, jobs })
  assert.equal(present(bindings().get(processTreeTopic('one'))).programHash, before)
  await bindJobTree(g.app, { name: 'dev', rootPid: 'three' })
  await launch('three')
  await deliverToProc(g.app, { topic: processTreeTopic('three'), pid: 'three', kind: 'stdin', data: 'hi\n', step: true })
  assert.match((await get('three')).stdout, /b:hi/)
})

test('a tree keeps seeding warm templates: an ended one leaves the list and the least recently used is forgotten', { timeout: 180_000 }, async t => {
  const guest = async (cas: Cas) => ({ python: { descriptor: await putJobProgram(cas, await echo('a:', true)),
    argv: ['/pkg/python3/bin/python3.wasm'], env: { PYTHON_BASIC_REPL: '1' } } })
  const g = await openJobOs(t, guest)
  const start = (pid: string) => g.exec(['python'], pid, { useTemplate: true })
  // Each drive state is its own launch profile, so each seeds its own template: more than the 8 kept.
  const templates: string[] = []
  for (let i = 0; i < 10; i++) {
    await g.writeFile('/profile.txt', String(i))
    const cold = present(await start(`cold-${i}`))
    assert.ok(cold.children)
    assert.equal(cold.parentPid, null, `drive ${i} cold boots`)
    assert.equal(cold.children.length, 1, `drive ${i} still seeds a template`)
    templates.push(present(cold.children[0]))
  }
  assert.equal(present((await start('warm-9'))).parentPid, templates[9], 'the newest template is kept and used')
  // Nearest refused case: an ended template is never forked; its profile boots cold and seeds anew.
  const killed = await (await g.app.submit({ attest: true, updates: [{ topic: 'procs', command: 'signal',
    input: { command: 'signal', arguments: { pid: present(templates[9]), signal: 'SIGKILL' } } }] })).materialized()
  assert.equal(killed.outcome, 'accepted', killed.rejectionCode ?? undefined)
  const again = present(await start('again-9'))
  assert.ok(again.children)
  assert.equal(again.parentPid, null, 'an ended template must cold boot')
  assert.equal(again.children.length, 1, 'an ended template frees its place')
})

test('upgradeOs grants new job descriptors on prefix-bound proc-tree family bindings', { timeout: 120_000 }, async t => {
  const { putProcTreeProgram, deliverToProc } = await import('../packages/wasm-os/src/proc-tree.ts')
  const { COMMAND_SENDERS, processTreeTopic, PROCESS_TREE_PREFIX } = await import('../packages/wasm-os/src/jobs.ts')
  const g = await openJobOs(t, async cas => ({ echo: await putJobProgram(cas, await echo('a:')) }),
    { os: { packages: {}, procs: PROCESS_TREE_PREFIX } })
  const bindings = () => present(g.app.session.authority).latest().registers.bindings
  const oldDesc = String((present(bindings().get('os/dev')).config as OsConfig).jobs?.echo)
  const { seedStandardModules } = await import('@chronolog/peer-session/kernel')
  const module = await putProcTreeProgram(g.app.cas)
  const std = await seedStandardModules(g.app.cas)
  const bound = await g.app.session.bindTopic({
    domain: 'os',
    topic: 'proc-tree/*',
    module,
    imports: std,
    config: { instanceCommands: ['spawn', 'applyFrom'], takesFrom: COMMAND_SENDERS, derive: { descriptors: [oldDesc] } },
  })
  assert.equal(bound.ok, true, bound.ok === false ? bound.code : undefined)
  await g.exec(['echo'], 'before-up', { procs: PROCESS_TREE_PREFIX })
  await deliverToProc(g.app, { topic: processTreeTopic('before-up'), pid: 'before-up', kind: 'stdin', data: 'hi\n', step: true })
  assert.match((await g.app.query<{ stdout: string }>(processTreeTopic('before-up'), { query: 'get', arguments: { pid: 'before-up' } })).stdout, /a:hi/)

  const newDesc = await putJobProgram(g.app.cas, await echo('b:'))
  const up = await upgradeOs(g.app, { name: 'dev', packages: {}, jobs: { echo: newDesc } })
  assert.equal(up.upgraded, true)
  const descs = (bindings().get('proc-tree/*')?.config as OsConfig | undefined)?.derive?.descriptors ?? []
  assert.ok(descs.includes(oldDesc), 'proc-tree keeps old descriptor for existing jobs')
  assert.ok(descs.includes(newDesc), 'proc-tree gains new descriptor after upgradeOs')

  await g.exec(['echo'], 'after-up', { procs: PROCESS_TREE_PREFIX })
  await deliverToProc(g.app, { topic: processTreeTopic('after-up'), pid: 'after-up', kind: 'stdin', data: 'hi\n', step: true })
  assert.match((await g.app.query<{ stdout: string }>(processTreeTopic('after-up'), { query: 'get', arguments: { pid: 'after-up' } })).stdout, /b:hi/)

  // A tree instantiated before the template was rebound keeps running on its own (old) build.
  await deliverToProc(g.app, { topic: processTreeTopic('before-up'), pid: 'before-up', kind: 'stdin', data: 'again\n', step: true })
  assert.match((await g.app.query<{ stdout: string }>(processTreeTopic('before-up'), { query: 'get', arguments: { pid: 'before-up' } })).stdout, /a:again/)
})

test('upgradeOs grants job builds only to the process-tree reducer bound at the tree address', { timeout: 120_000 }, async t => {
  const { putPackageDag } = await import('@chronolog/peer-session/kernel')
  const { PROCESS_TREE_PREFIX } = await import('../packages/wasm-os/src/jobs.ts')
  const g = await openJobOs(t, async cas => ({ echo: await putJobProgram(cas, await echo('a:')) }),
    { os: { packages: {}, procs: PROCESS_TREE_PREFIX } })
  const bindings = () => present(g.app.session.authority).latest().registers.bindings
  const oldDesc = String((present(bindings().get('os/dev')).config as OsConfig).jobs?.echo)
  // Some other program the owner bound at the template address: never granted the OS's job builds.
  const module = (await putPackageDag(g.app.cas, {
    name: 'unrelated/keeper', version: '1.0.0', runtime: 'esm-quickjs',
    files: { 'index.mjs': 'export default { reduce(state) { return { ok: true, state } }, query(state) { return state } }\n' },
    exports: { '.': 'index.mjs' }, builtins: [],
  }, 'public')).ref
  const bound = await g.app.session.bindTopic({ domain: 'os', topic: 'proc-tree/*', module, imports: {},
    config: { derive: { descriptors: [oldDesc] } } })
  assert.equal(bound.ok, true, bound.ok === false ? bound.code : undefined)

  const newDesc = await putJobProgram(g.app.cas, await echo('b:'))
  const up = await upgradeOs(g.app, { name: 'dev', packages: {}, jobs: { echo: newDesc } })
  assert.equal(up.upgraded, true, 'the OS itself is still upgraded')
  assert.equal((present(bindings().get('os/dev')).config as OsConfig).jobs?.echo, newDesc)
  assert.equal(present(bindings().get('proc-tree/*')).module, module)
  assert.deepEqual([...present((present(bindings().get('proc-tree/*')).config as OsConfig).derive).descriptors], [oldDesc], 'an unrelated program gains no job build')
})
