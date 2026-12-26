// SPDX-License-Identifier: MIT
// The agent sandbox SDK (@chronolog/wasm-os/sandbox).
import assert from 'node:assert/strict'
import test from 'node:test'
import binaryen from 'binaryen'
import { ENV_PRESETS } from '../packages/wasm-os/src/env.ts'
import { createOs, createSandbox } from '../packages/wasm-os/src/os.ts'
import { installStarterPackages } from '../packages/wasm-os/src/packages.ts'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.ts'
import { normalizeDrivePath, openSandbox } from '../packages/wasm-os/src/sandbox.ts'
import type { OsApp } from '../packages/wasm-os/src/shapes.ts'
import { createOsTestSession } from './helpers.ts'
import { present } from './present.ts'

test('openSandbox provides zero-turn inspect, safe fs read/write/edit/search, and nearest rejections', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  await installStarterPackages(app, { name: 'dev', packages: ['js', 'jq'] })

  const sb = await openSandbox(app, { name: 'dev' })
  const info = await sb.inspect()
  assert.equal(info.topics.db, true, 'bound db topic reported accurately')
  assert.equal(info.topics.source, false, 'unbound source topic reported accurately')
  assert.ok(info.packages.some(p => p.name === 'js'))

  assert.throws(() => normalizeDrivePath('/mnt/work/../secret'), { code: 'SANDBOX_INVALID_PATH' }, 'path traversal rejected')

  // Direct VFS write/read/stat/list/tree/find without shell escaping
  const written = await sb.fs.write('/mnt/proj/app.js', 'const value = 41\nconsole.log(value + 1)\n')
  assert.equal(written.path, '/proj/app.js')
  assert.equal(await sb.fs.exists('/proj/app.js'), true)
  assert.equal(await sb.fs.read('/mnt/proj/app.js'), 'const value = 41\nconsole.log(value + 1)\n')
  const listed = await sb.fs.list('/proj')
  assert.deepEqual(listed.map(e => e.name), ['app.js'])
  const found = await sb.fs.find({ path: '/proj', ext: 'js' })
  assert.deepEqual(found.map(e => e.path), ['/proj/app.js'])

  // Exact search-and-replace edit + nearest rejections
  await assert.rejects(() => sb.fs.edit('/proj/missing.js', { oldText: 'a', newText: 'b' }), { code: 'SANDBOX_FILE_NOT_FOUND' })
  await assert.rejects(() => sb.fs.edit('/proj/app.js', { oldText: 'not present', newText: 'x' }), { code: 'SANDBOX_EDIT_NOT_FOUND' })
  await sb.fs.write('/proj/dup.txt', 'foo\nfoo\n')
  await assert.rejects(() => sb.fs.edit('/proj/dup.txt', { oldText: 'foo', newText: 'bar' }), { code: 'SANDBOX_EDIT_AMBIGUOUS' }, 'duplicate match rejected with SANDBOX_EDIT_AMBIGUOUS')
  const replacedAll = await sb.fs.edit('/proj/dup.txt', { oldText: 'foo', newText: 'bar', replaceAll: true })
  assert.equal(replacedAll.replacements, 2)
  assert.equal(await sb.fs.read('/proj/dup.txt'), 'bar\nbar\n')

  // Optimistic version check rejects concurrent modification during edit
  const stBefore = present(await sb.fs.stat('/proj/app.js'))
  await sb.fs.write('/proj/app.js', 'const value = 100\nconsole.log(value)\n')
  await assert.rejects(
    () => sb.fs.write('/proj/app.js', 'stale', { expectedVersion: stBefore.version }),
    (err: Error & { code?: string }) => String(err.code).startsWith('SANDBOX_WRITE_REFUSED:'),
    'stale expectedVersion must be refused',
  )

  // Exec: first command provisions account; subsequent read-only commands stay ephemeral
  const runJs = await sb.exec('js /mnt/proj/app.js')
  assert.equal(runJs.ok, true)
  assert.equal(runJs.stdout.trim(), '100')
  const runRo = await sb.exec('cat /mnt/proj/app.js')
  assert.equal(runRo.ok, true)
  assert.equal(runRo.ephemeral, true)
  assert.equal(runRo.modified, false)
  const runJs2 = await sb.exec('js /mnt/proj/app.js', { ephemeral: 'always' })
  assert.equal(runJs2.ok, true)
  assert.equal(runJs2.stdout.trim(), '100')
  assert.equal(runJs2.ephemeral, true)
  assert.equal(runJs2.modified, false)

  const typo = await sb.exec('ech hello')
  assert.equal(typo.ok, false)
  assert.equal(typo.missingCommand?.command, 'ech')
  assert.ok(typo.missingCommand.suggestions.some(s => s.run === 'echo'))

  // Ephemeral ripgrep search
  const search = await sb.fs.search('const value', { path: '/mnt/proj' })
  assert.equal(search.ok, true)
  assert.equal(search.matches.length, 1)
  assert.equal(present(search.matches[0]).line, 1)
  // A search of one file still says which, and a pattern may start with a dash
  const one = await sb.fs.search('const value', { path: present(search.matches[0]).path ?? '' })
  assert.deepEqual(one.matches, search.matches)
  assert.equal((await sb.fs.search('-no-such-flag', { path: '/mnt/proj' })).exitCode, 1)

  // SQL works on bound db topic and rejects cleanly on an unbound db topic
  const unboundSb = await openSandbox(app, { name: 'dev', dbTopic: 'db/unbound' })
  await assert.rejects(() => unboundSb.sql('SELECT 1'), { code: 'SANDBOX_SQL_UNBOUND' })
  await sb.sql('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)', [], { write: true })
  await sb.sql('INSERT INTO items (id, name) VALUES (1, ?)', ['chronolog'], { write: true })
  const rows = await sb.sql('SELECT name FROM items WHERE id = 1')
  assert.deepEqual((rows as { rows: unknown[][] }).rows, [['chronolog']])
})

test('sandbox.try runs speculative O(1) forks with exact diff, auto-discard on error, and atomic publish', async () => {
  const { app, host, genesis, identity } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  await installStarterPackages(app, { name: 'dev', packages: ['js'] })

  const sb = await openSandbox(app, { name: 'dev' })
  await sb.fs.write('/work/calc.js', 'console.log(2 + 2)\n')

  // Speculative experiment that is discarded leaves parent completely unchanged
  const discarded = await sb.try(async fork => {
    await fork.fs.edit('/work/calc.js', { oldText: '2 + 2', newText: '999' })
    return fork.exec('js /mnt/work/calc.js')
  })
  assert.equal(discarded.result.stdout.trim(), '999')
  assert.deepEqual(discarded.diff.vfs.modified, ['/work/calc.js'])
  await discarded.discard()
  assert.equal(await sb.fs.read('/work/calc.js'), 'console.log(2 + 2)\n', 'discarded fork must not mutate parent')

  // Throwing inside try auto-discards cleanly
  let threw = false
  try {
    await sb.try(async fork => {
      await fork.fs.write('/work/never.txt', 'should vanish')
      throw new Error('BOOM')
    })
  } catch (err) {
    threw = (err as Error).message === 'BOOM'
  }
  assert.equal(threw, true)
  assert.equal(await sb.fs.exists('/work/never.txt'), false)

  // Speculative experiment that passes and publishes atomically replicates to a peer
  const published = await sb.try(async fork => {
    await fork.fs.edit('/work/calc.js', { oldText: '2 + 2', newText: '6 * 7' })
    return fork.exec('js /mnt/work/calc.js')
  })
  assert.equal(published.result.stdout.trim(), '42')
  await published.publish()
  assert.equal(await sb.fs.read('/work/calc.js'), 'console.log(6 * 7)\n')

  const { app: peer } = await createOsTestSession({ host, genesis, identity })
  const peerSb = await openSandbox(peer, { name: 'dev' })
  assert.equal(await peerSb.fs.read('/work/calc.js'), 'console.log(6 * 7)\n', 'published fork replicates to peers')
  await peer.close()
})

test('sandbox.agentTools exposes ready-to-use coding agent tools including fork-and-test', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const sb = await openSandbox(app, { name: 'dev' })
  const tools = new Map(sb.agentTools().map(t => [t.name, t]))

  await present(tools.get('sandbox_write_file')).execute({ path: '/mnt/hello.txt', content: 'hello world\n' })
  await present(tools.get('sandbox_edit_file')).execute({ path: '/mnt/hello.txt', oldText: 'world', newText: 'chronolog' })
  const read = (await present(tools.get('sandbox_read_file')).execute({ path: '/mnt/hello.txt' }) as { content: string })
  assert.equal(read.content, 'hello chronolog\n')

  const dry = (await present(tools.get('sandbox_fork_and_test')).execute({ cmd: 'echo spec > /mnt/hello.txt', publishOnPass: false }) as { published: boolean })
  assert.equal(dry.published, false)
  assert.equal(await sb.fs.read('/hello.txt'), 'hello chronolog\n')

  const live = (await present(tools.get('sandbox_fork_and_test')).execute({ cmd: 'echo live > /mnt/hello.txt', publishOnPass: true }) as { published: boolean })
  assert.equal(live.published, true)
  assert.equal(await sb.fs.read('/hello.txt'), 'live\n')
})

test('createSandbox converges its preset: the locked seeds are on the drive', async () => {
  const { app } = await createOsTestSession()
  const preset = { ...ENV_PRESETS.minimal, packages: {}, seeds: { '/mnt/work/first': 'from the preset\n' } }
  const sb = await createSandbox(app, { name: 'dev', packages: {}, preset })
  assert.equal(await sb.fs.read('/work/first'), 'from the preset\n')
  // The same preset again changes nothing and still opens
  assert.equal(await (await createSandbox(app, { name: 'dev', packages: {}, preset })).fs.read('/work/first'), 'from the preset\n')
})

test('sandbox.fs.applyPatch, sandbox.fs.symbols, and sandbox.propose support atomic patching and reviewable proposals', async () => {
  const { app } = await createOsTestSession()
  const sb = await createSandbox(app, { name: 'dev', packages: {} })
  await sb.fs.write('/mnt/src/math.js', 'export function add(a, b) {\n  return a + b\n}\nexport class Calc {}\n')
  await sb.fs.write('/mnt/src/helper.py', 'class Model:\n    def score(self, x):\n        return x\n\ndef train(data):\n    return data\n')

  // Zero-commit symbol extraction for JS and Python
  const jsSyms = await sb.fs.symbols('/src/math.js')
  assert.deepEqual(jsSyms.symbols.map(s => [s.kind, s.name, s.line]), [['function', 'add', 1], ['class', 'Calc', 4]])
  const pySyms = await sb.fs.symbols('/mnt/src/helper.py')
  assert.deepEqual(pySyms.symbols.map(s => [s.kind, s.name, s.line]), [['class', 'Model', 1], ['method', 'score', 2], ['function', 'train', 5]])

  // Atomic unified patch succeeds and updates the drive
  const patch = [
    '--- a/src/math.js',
    '+++ b/src/math.js',
    '@@ -1,3 +1,3 @@',
    ' export function add(a, b) {',
    '-  return a + b',
    '+  return a + b + 1',
    ' }',
    '',
  ].join('\n')
  const applied = await sb.fs.applyPatch(patch)
  assert.equal(applied.files.length, 1)
  assert.match(present(await sb.fs.read('/src/math.js')), /return a \+ b \+ 1/)

  // Nearest rejection: stale/mismatched context refuses cleanly with SANDBOX_PATCH_FAILED
  await assert.rejects(
    sb.fs.applyPatch(patch),
    (error: Error & { code?: string }) => error.code === 'SANDBOX_PATCH_FAILED',
    'SANDBOX_PATCH_FAILED',
  )

  // Reviewable proposal runs in an O(1) fork, saves under /shared/proposals/, and leaves live files untouched
  const prop = await sb.propose(async f => {
    await f.fs.edit('/src/math.js', { oldText: 'return a + b + 1', newText: 'return a * b' })
    return { checked: true }
  }, { title: 'Switch add to multiply', author: 'agent' })
  const saved = await prop.saveProposal()
  await prop.discard()
  assert.ok(saved.path.startsWith('/shared/proposals/proposal-'))
  const record = JSON.parse(present(await sb.fs.read(saved.path)))
  assert.equal(record.format, 'chronolog-proposal/v1')
  assert.equal(record.title, 'Switch add to multiply')
  assert.match(record.patch, /\+  return a \* b/)
  assert.match(present(await sb.fs.read('/src/math.js')), /return a \+ b \+ 1/, 'proposal leaves live file untouched')
})

test('headless agents can distinguish failed reads from absence and inspect background errors', async () => {
  const failure = Object.assign(new Error('drive offline'), { code: 'OFFLINE' })
  const app: { status: Record<string, string>, query: (...args: unknown[]) => Promise<unknown> } = { // a stand-in app: only what the sandbox reads
    status: { syncError: 'link lost', lastPrefetchError: 'bad block', contentPublishError: 'upload refused' },
    async query() { throw failure },
  }
  const sb = await openSandbox(app as unknown as OsApp)
  const tools = new Map(sb.agentTools().map(t => [t.name, t]))
  for (const read of ([() => sb.fs.exists('/a'), () => sb.fs.list(), () => sb.leases.list(),
    () => present(tools.get('sandbox_inspect')).execute(), () => sb.templates().warmDefaults()] as (() => Promise<unknown>)[])) {
    await assert.rejects(read, error => error === failure)
  }
  let resolve: (value: unknown) => void = () => {}
  const reported = new Promise(done => { resolve = done })
  const runner = await sb.kernel({ pid: 'kernel-a', transport: { async get() { throw failure }, async apply() { return {} } } })
    .coprocess({ onError: resolve })
  runner.start()
  assert.equal(await reported, failure)
  runner.stop()
  const diagnostics = (await present(tools.get('sandbox_diagnostics')).execute() as ReturnType<typeof sb.diagnostics>)
  assert.equal(diagnostics.syncError, 'link lost')
  assert.equal(diagnostics.contentPublishError, 'upload refused')
  assert.equal(diagnostics.lastPrefetchError, 'bad block')
  assert.equal(present(diagnostics.recentErrors.at(-1)).code, 'OFFLINE')
  assert.equal(present(diagnostics.recentErrors.at(-1)).pid, 'kernel-a')
  app.status = {}
  app.query = async () => null
  assert.equal(sb.diagnostics().syncError, null)
  assert.equal(await sb.fs.exists('/a'), false)
})

test('agent writes expose the actual atomic refusal and retain their retry id', async () => {
  const sb = await openSandbox({
    async submit() {
      return { accepted: false, outcomes: [
        { outcome: 'rejected', reason: 'ATOMIC_FACT_ROLLED_BACK' },
        { outcome: 'rejected', reason: 'vfs:path_locked' },
      ] }
    },
    async query() { return null },
  } as unknown as OsApp)
  await assert.rejects(sb.fs.write('/work/a', 'a', { mkdirp: true, operationId: 'retry-1' }),
    (error: Error & { reason?: string, operationId?: string }) => error.reason === 'vfs:path_locked' && error.operationId === 'retry-1')
})

test('uncertain sandbox writes expose the same retry id at every stage', async () => {
  for (const phase of ['submit', 'materialized', 'caughtUp']) {
    const ids: (string | undefined)[] = []
    let fail = true
    const fault = (at: string) => { if (fail && at === phase) throw Error('lost response') }
    const sb = await openSandbox({
      sync() {},
      async submit({ operationId }: { operationId?: string }) {
        ids.push(operationId)
        fault('submit')
        return { async materialized() { fault('materialized'); return { outcome: 'accepted' } } }
      },
      async caughtUp() { fault('caughtUp') },
    } as unknown as OsApp, { caughtUp: false })
    const error = await sb.fs.write('/file', 'body').catch(e => e)
    assert.equal(error.operationId, ids[0], 'a lost response retains the submitted operation id')
    assert.equal(error.phase, phase)
    assert.equal(error.message, 'lost response')
    fail = false
    const retried = await sb.fs.write('/file', 'body', { operationId: error.operationId })
    assert.deepEqual(ids, [retried.operationId, retried.operationId])
  }
})

test('exec reports the paths a run wrote and the fuel it used; a simulated or refused run wrote nothing', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const sb = await openSandbox(app, { name: 'dev' })

  const written = await sb.exec('echo hi > /mnt/a.txt')
  assert.deepEqual(written.wrote, ['/a.txt'])
  const inFork = await (await sb.fork()).exec('echo hi > /mnt/b.txt')
  assert.deepEqual(inFork.wrote, ['/b.txt'], 'a fork reports its writes too')
  const simulated = await sb.exec('echo z > /mnt/z.txt', { ephemeral: 'always' })
  assert.deepEqual(simulated.wrote, [], 'nothing was stored')
  assert.equal(await sb.fs.exists('/z.txt'), false)

  const spent = await sb.exec('seq 1 3000 | wc -l')
  assert.ok(spent.usage)
  assert.ok(spent.telemetry.fuelUsed)
  assert.ok(spent.telemetry.fuelUsed > 0)
  assert.equal(spent.telemetry.fuelUsed, spent.usage.wasmOps)
  // maxFuel bounds the same count: a run given less than it used is refused
  const maxFuel = Math.floor(spent.telemetry.fuelUsed / 2)
  const refused = await sb.exec('seq 1 3000 | wc -l', { maxFuel })
  assert.equal(refused.code, 'os:wasi:fuel_exhausted')
  assert.equal(refused.telemetry.fuelLimit, maxFuel)
  assert.equal(refused.wrote, null)
})

test('kernel state says when another owner\'s device must release the HTTP request a cell waits for', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const sb = await openSandbox(app, { name: 'dev' })
  const waiting = (ownerKey: string) => sb.kernel({ pid: 'kernel-a', transport: {
    async get() { return { pid: 'kernel-a', status: 'waiting', waitReason: 'http:1', ownerKey, step: 1 } },
    async apply() { return {} },
  } })
  assert.equal(present((await waiting('f'.repeat(64)).state())).waitingForOtherOwner, true)
  assert.equal(present((await waiting(app.id).state())).waitingForOtherOwner, false, 'this device releases its own')
})

// Reads its standard input until it ends.
function stdinGuest() {
  const module = binaryen.parseText(`(module
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (func (export "_start")
      (loop $next
        (i32.store (i32.const 16) (i32.const 64))
        (i32.store (i32.const 20) (i32.const 64))
        (drop (call $read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 24)))
        (br_if $next (i32.load (i32.const 24))))))`)
  const bytes = module.emitBinary()
  module.dispose()
  return bytes
}

test('a forked sandbox warms a process template and forks from it, and the parent has neither', async () => {
  const { app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const { programs } = await bindProcTree(app, { programs: [{ name: 'repl', wasmBytes: stdinGuest(), maxMemoryBytes: 65536 }], maxMemoryBytes: 65536 })
  const fork = await (await openSandbox(app, { name: 'dev' })).fork()
  const templates = fork.templates()
  const overrides = { descriptorRef: present(programs.repl).descriptorRef }
  const warm = await templates.warm('repl', overrides)
  assert.equal(warm.reused, false)
  const child = await templates.forkOrSpawn('repl', { ...overrides, childPid: 'repl-1', policy: 'always' })
  assert.ok(child.proc)
  assert.equal(child.forkedFromTemplate, true)
  assert.equal(child.proc.status, 'waiting')
  for (const pid of [warm.pid, 'repl-1']) assert.equal(await app.query('procs', { query: 'get', arguments: { pid } }), null)
  // A refused write on a fork says why, as on a session.
  await assert.rejects(templates.forkOrSpawn('repl', { ...overrides, childPid: 'repl-1', policy: 'always' }), { code: 'template:refused' })
  await fork.discard()
})

test('a file of megabytes is written in one call, and another device and the commands read it', async () => {
  const { host, identity, genesis, app } = await createOsTestSession()
  await createOs(app, { name: 'dev', packages: {} })
  const sb = await openSandbox(app, { name: 'dev' })
  const bytes = Uint8Array.from({ length: 5 << 20 }, (_, i) => (i * 7 + (i >> 12)) & 0xff)
  const written = await sb.fs.write('/mnt/in/big.bin', bytes)
  assert.equal(written.bytes, bytes.length)
  assert.deepEqual(await sb.fs.readBytes('/in/big.bin'), bytes)
  assert.equal((await sb.exec('wc -c < /mnt/in/big.bin')).stdout.trim(), String(bytes.length))

  const other = await createOsTestSession({ host, identity, genesis })
  assert.deepEqual(await (await openSandbox(other.app, { name: 'dev' })).fs.readBytes('/in/big.bin'), bytes)

  // A write over a version that is gone is refused at this size too, and changes nothing
  const before = await sb.fs.stat('/in/big.bin')
  await sb.fs.write('/in/big.bin', 'small')
  await assert.rejects(sb.fs.write('/in/big.bin', bytes, { expectedVersion: present(before).version }), /SANDBOX_WRITE_REFUSED|refused/u)
  assert.equal(await sb.fs.read('/in/big.bin'), 'small')
})
