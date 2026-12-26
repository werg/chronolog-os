// SPDX-License-Identifier: MIT
import test from 'node:test'
import assert from 'node:assert/strict'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { seedStandardModules } from '@chronolog/materializer'
import { createOs, runOnOs } from '../packages/wasm-os/src/os.ts'
import { bindProcTree, listDueProcs, stepProc } from '../packages/wasm-os/src/proc-tree.ts'
import { applyEnv, diffEnv, ENV_PRESETS, lockEnv } from '../packages/wasm-os/src/env.ts'
import { importLibraryTreeToCas } from '../packages/wasm-os/src/env.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'

test('one signed environment fact, stale diffs, idempotence and multi-topic rollback', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const identity = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host),
    creator: identity, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs', 'db', 'procs'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  for (const [topic, module] of [['vfs', 'chronolog/vfs'], ['db', 'chronolog/sql']] as const) {
    assert.equal((await app.session.bindTopic({ domain: 'os', topic, module: present(imports[module]), imports, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  }
  await app.sync()
  await createOs(app, { name: 'dev' })
  const { default: binaryen } = await import('binaryen')
  const mod = binaryen.parseText('(module (memory (export "memory") 1 4) (func (export "_start") (nop)))')
  const { descriptorRef } = await bindProcTree(app, { wasmBytes: mod.emitBinary(), maxMemoryBytes: 262144 })
  mod.dispose()
  const sourceCas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const lock = await lockEnv({
    ...ENV_PRESETS.minimal, packages: { jq: 'starter:jq', json: 'starter:jq' },
    seeds: { '/mnt/work/first': 'hello', '/mnt/work/second': 'world' },
    sql: ['CREATE TABLE setup(v TEXT)', "INSERT INTO setup VALUES ('boot')"],
    policy: { maxFuel: 200000000, writes: [], env: { PROJECT: 'dev' } },
    daemons: { watcher: { descriptorRef: present(descriptorRef), permissions: { deliver: 'writers' },
      capabilities: { vfsAllow: ['/mnt/work/'], topicWrites: [], fuelBudget: 50000 } } },
  }, { cas: sourceCas })
  let submits = 0
  const counted = { cas: app.cas, query: app.query.bind(app), sync: app.sync.bind(app),
    submit: (request: Parameters<typeof app.submit>[0]) => { ++submits; return app.submit(request) } }
  const before = await diffEnv(app, { lock })
  assert.deepEqual(before.updates.map(u => u.topic), ['os/dev', 'db', 'procs'])
  assert.ok(present(before.task).writes.includes('vfs'), 'the drive takes the seeds in the same write')
  const invalid = { ...lock, sql: ['CREATE TABLE broken('] }
  await assert.rejects(applyEnv(counted, { lock: invalid, sourceCas }), /ENV_APPLY_REFUSED/)
  assert.deepEqual((await app.query('os/dev', null)).packages, {})
  assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/work/first' } }), null)
  assert.equal(await app.query('procs', { query: 'get', arguments: { pid: 'watcher' } }), null)
  submits = 0
  const result = await applyEnv(counted, { lock, sourceCas })
  assert.equal(result.installed.length, 2)
  assert.equal(submits, 1)
  const run = (cmd: string) => runOnOs(app, { name: 'dev', cmd })
  assert.equal((await run('echo "$PROJECT"; cat work/first work/second')).result?.stdout, 'dev\nhelloworld')
  assert.equal((await run('chronolog sql "SELECT v FROM setup"')).result?.stdout.trim(), 'v\nboot')
  assert.equal((await app.query<import('../packages/wasm-os/src/shapes.ts').ProcRecord>('procs', { query: 'get', arguments: { pid: 'watcher' } })).permissions.deliver, 'writers')
  const watcher = await app.query<import('../packages/wasm-os/src/shapes.ts').ProcRecord>('procs', { query: 'get', arguments: { pid: 'watcher' } })
  assert.deepEqual(watcher.capabilities, { vfsAllow: ['/mnt/work'], topicWrites: [], fuelBudget: 50000 })
  const changed = structuredClone(lock)
  assert.ok(changed.daemons)
  const watcherDaemon = present(changed.daemons.watcher)
  assert.ok(watcherDaemon.capabilities)
  watcherDaemon.capabilities.vfsAllow = ['/mnt']
  await assert.rejects(diffEnv(app, { lock: changed }), /ENV_DAEMON_CONFLICT/)
  assert.equal((await runOnOs(app, { name: 'dev', cmd: 'echo 1', writes: ['db'] })).code, 'os:write_denied')
  assert.equal(present((await run('echo edited > work/first')).result).exitCode, 0)
  assert.equal((await applyEnv(counted, { lock, sourceCas })).changed, false)
  assert.equal(submits, 1)
  assert.equal(present((await run('cat work/first')).result).stdout, 'edited\n')
  const stale = await app.submit({ updates: before.updates.slice(0, 1) })
  assert.notEqual((await stale.materialized()).outcome, 'accepted')
  const smaller = { ...lock, packages: { jq: present(lock.packages.jq) } }
  assert.equal((await diffEnv(app, { lock: smaller })).changed, false)
  assert.deepEqual((await applyEnv(app, { lock: smaller, prune: true })).removed, ['json'])
  assert.deepEqual(Object.keys((await app.query('os/dev', null)).packages as Record<string, unknown>), ['jq'])
  assert.equal(present((await listDueProcs(app))[0]).pid, 'watcher')
  assert.equal(present((await stepProc(app, { pid: 'watcher', attest: true } as Parameters<typeof stepProc>[1]))).status, 'exited')
})

test('verified transfer walks past the single collectSubgraph page and deduplicates aliases', async () => {
  const source = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const target = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const files = Object.fromEntries(Array.from({ length: 300 }, (_, i) => ['file' + i, 'contents' + i]))
  const { ref } = await importLibraryTreeToCas(source, { name: 'assets', files })
  const { ensurePackages } = await import('../packages/wasm-os/src/converge.ts')
  await assert.rejects(ensurePackages(target, [ref]), /ENV_CAS_MISSING/)
  await ensurePackages(target, [ref, ref], source)
  const roots = [ref.slice(11)]
  assert.deepEqual(await target.reachable(roots), await source.reachable(roots))
  await ensurePackages(target, [ref], { getRaw: () => assert.fail('unnecessary transfer') })
})

test('environment operations preserve complete mount records and require a signed write', async () => {
  const { mergeLocks } = await import('../packages/wasm-os/src/converge.ts')
  const pkg = (n: string) => ({ ref: 'cas:sha256-' + n.repeat(64) })
  const base = { format: 'chronolog-env-lock/v1', packages: { core: pkg('a') } }
  const mine = { ...base, packages: { core: pkg('b'), mine: pkg('d') } }
  const theirs = { ...base, packages: { core: { ...pkg('a'), description: 'original' }, theirs: pkg('e') } }
  const merged = mergeLocks(base, mine, theirs)
  assert.deepEqual(merged.conflicts, ['/packages/core'], 'mount metadata must stay bound to its content')
  assert.deepEqual(merged.value.packages, { ...theirs.packages, mine: pkg('d') })
  assert.deepEqual(mergeLocks(base, mine, base), { value: mine, conflicts: [] })
   // a stub session: `submit` answers a preview first, then a recorded conflict
  const app: { query: () => Promise<unknown>, submit: (sub: { operationId?: string }) => Promise<unknown> } = {
    query: async () => ({ envRevision: 7, packages: base.packages }),
    submit: async ({ operationId }: { operationId?: string }) => {
      assert.equal(operationId, 'edit-policy')
      // A preview: accepted, but nothing was written
      return { accepted: true, outcomes: [{ outcome: 'accepted' }] }
    },
  }
  const options = { lock: { ...base, policy: { maxFuel: 42 } }, operationId: 'edit-policy' }
  await assert.rejects(applyEnv(app as unknown as Parameters<typeof applyEnv>[0], options), /ENV_WRITE_REQUIRED/, 'a preview must never acknowledge installation')
  app.submit = async () => ({ materialized: async () => ({ outcome:'accepted', conflictRecorded:true }) })
  await assert.rejects(applyEnv(app as unknown as Parameters<typeof applyEnv>[0], options), /ENV_APPLY_CONFLICT/, 'a conflict fact must never acknowledge installation')
})
