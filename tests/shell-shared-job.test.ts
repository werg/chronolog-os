// SPDX-License-Identifier: MIT
// One shell that two people type into: what it writes for somebody waits until a device of theirs signs a step, which
// that device sends by itself (chronolog docs/WASI_PROCESSES.md, "Whose writes a step sends").
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { execOnOs, putJobProgram } from '../packages/wasm-os/src/jobs.ts'
import { createOs, jobDescriptors, PREINSTALLED_DIR } from '../packages/wasm-os/src/os.ts'
import { bindOsVfs } from '../packages/wasm-os/src/os-browser.ts'
import { createOutside } from '../packages/wasm-os/src/outside.ts'
import type { Exchange } from '../packages/wasm-os/src/outside.ts'
import { deviceAccount } from '../packages/wasm-os/src/principal.ts'
import { keepSecret, memoryVault } from '../packages/wasm-os/src/vault.ts'
import { createProcessCoprocessor, processLiveStatus } from '../packages/wasm-os/src/proc-coprocessor.ts'
import { explainFailure } from '../packages/wasm-os/src/friendly-errors.ts'
import { kernelLiveStatus, kernelPending } from '../packages/wasm-os/src/notebook-kernel.ts'
import { bindProcTree, createProcTreeDriver, deliverToProc, stepProc } from '../packages/wasm-os/src/proc-tree.ts'
import { osBuiltins } from '../packages/wasm-os/src/sql.ts'
import { jobProgram } from '../packages/image/program.ts'
import { continuationProgram, osDevConfig, plain, TTY } from './job-helpers.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import type { ProcRecord } from '../packages/wasm-os/src/shapes.ts'

type App = LogApplicationSession
type DerivePolicy = import('./helpers.ts').DeriveOptions['policy']

/** Tiny interactive WASI job: each line read from stdin is sent to /dev/http and the response copied to stdout. */
async function httpAskProgram() {
  const { default: binaryen } = await import('binaryen')
  const module = binaryen.parseText(`(module
    (import "wasi_snapshot_preview1" "path_open" (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
    (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (memory (export "memory") 1)
    (data (i32.const 1024) "/dev/http")
    (func (export "_start") (local $http i32) (local $n i32) (local $r i32)
      (loop $each
        ;; Read one line from stdin (canonical tty returns a line at a time)
        (loop $in
          (i32.store (i32.const 32) (i32.const 2048))
          (i32.store (i32.const 36) (i32.const 4096))
          (local.set $r (call $read (i32.const 0) (i32.const 32) (i32.const 1) (i32.const 40)))
          (br_if $in (i32.eq (local.get $r) (i32.const 6)))
          (if (local.get $r) (then (return)))
          (local.set $n (i32.load (i32.const 40)))
          (if (i32.eqz (local.get $n)) (then (return))))
        ;; Open /dev/http and write the request line
        (if (call $open (i32.const 3) (i32.const 0) (i32.const 1024) (i32.const 9) (i32.const 0) (i64.const -1) (i64.const 0) (i32.const 0) (i32.const 16))
          (then (call $exit (i32.const 2))))
        (local.set $http (i32.load (i32.const 16)))
        (i32.store (i32.const 32) (i32.const 2048))
        (i32.store (i32.const 36) (local.get $n))
        (if (call $write (local.get $http) (i32.const 32) (i32.const 1) (i32.const 40)) (then (call $exit (i32.const 3))))
        ;; Copy response until EOF
        (loop $out
          (i32.store (i32.const 32) (i32.const 2048))
          (i32.store (i32.const 36) (i32.const 4096))
          (local.set $r (call $read (local.get $http) (i32.const 32) (i32.const 1) (i32.const 40)))
          (br_if $out (i32.eq (local.get $r) (i32.const 6)))
          (if (i32.eqz (local.get $r)) (then
            (local.set $n (i32.load (i32.const 40)))
            (if (local.get $n) (then
              (i32.store (i32.const 32) (i32.const 2048))
              (i32.store (i32.const 36) (local.get $n))
              (drop (call $write (i32.const 1) (i32.const 32) (i32.const 1) (i32.const 40)))
              (br $out))))))
        (drop (call $close (local.get $http)))
        (br $each))))`)
  try {
    module.setFeatures(binaryen.Features.All)
    return await jobProgram(module.emitBinary())
  } finally {
    module.dispose()
  }
}

/** Ada's shell `sh-1`, which all members may type into and step, with Ada's and Bob's devices. */
async function sharedShell(t: test.TestContext, extraJobs: Record<string, ReturnType<typeof continuationProgram>> = {}) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() }), owner = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: owner })
  const apps: App[] = []
  const open = async (identity = createLogIdentity(), policy: DerivePolicy = { mode: 'execute' }) => {
    if (identity !== owner) await admitPrincipal(host, genesis.logId, { admitter: owner, principalHex: identity.publicKeyHex, role: 'writer' })
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, builtins: osBuiltins(), derive: { policy } })
    t.after(() => app.close())
    await app.sync()
    await app.caughtUp()
    apps.push(app)
    return app
  }
  const sync = async () => { for (const app of [...apps, ...apps]) await app.sync() }
  const admin = await open(owner)
  await bindOsVfs(admin, { accountsTopic: 'os/dev' })
  const jobs: Record<string, Awaited<ReturnType<typeof putJobProgram>>> = { sh: await putJobProgram(admin.cas, continuationProgram(join(PREINSTALLED_DIR, 'jobs/sh.continuation'))) }
  for (const [name, prog] of Object.entries(extraJobs)) jobs[name] = await putJobProgram(admin.cas, prog)
  await createOs(admin, { name: 'dev', packages: {}, jobs })
  await bindProcTree(admin, { descriptors: jobDescriptors(osDevConfig(admin)) })
  await sync()
  const ada = await open(), bob = await open()
  await execOnOs(ada, { name: 'dev', argv: ['sh'], pid: 'sh-1', tty: TTY, permissions: { compute: 'writers', deliver: 'writers', signal: 'writers' } })
  const proc = async (app: App) => present(await app.query<ProcRecord>('procs', { query: 'get', arguments: { pid: 'sh-1' } }))
  const type = async (app: App, data: string) => {
    await sync()
    await deliverToProc(app, { pid: 'sh-1', kind: 'stdin', data, step: true })
    await sync()
    return await proc(app)
  }
  /** The file's text and who wrote it, or null. */
  const file = async (app: App, path: string) => {
    const entry = await app.query<{ updatedBy: string } | null>('vfs', { query: 'stat', arguments: { path } })
    if (entry === null) return null
    const { text } = await app.query<{ text: string }>('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })
    return [text, entry.updatedBy === ada.id ? 'ada' : entry.updatedBy === bob.id ? 'bob' : entry.updatedBy]
  }
  /** Ada's `sleep` ends in a step that Bob signs, so the shell cannot write what comes after it. */
  const leftToAda = async () => {
    await type(ada, 'sleep 1; echo mine > /mnt/mine\r')
    const asleep = await proc(bob)
    const due = present(asleep.nextDeadlineMs ?? null)
    while (Date.now() < due) await new Promise(resolve => setTimeout(resolve, due - Date.now()))
    await stepProc(bob, { pid: 'sh-1', deadlineMs: due })
    await sync()
    return await proc(bob)
  }
  return { open, owner, sync, ada, bob, proc, type, file, leftToAda }
}

test('a shell that waits for Ada\'s device is stepped by it, and by nobody else\'s', { timeout: 240_000 }, async t => {
  const g = await sharedShell(t), { ada, bob } = g
  assert.equal(deviceAccount(ada), ada.id)
  const waiting = await g.leftToAda()
  assert.deepEqual([waiting.status, waiting.waitReason, waiting.waitsFor], ['waiting', 'writer', [ada.id]])
  assert.equal(await g.file(bob, '/mine'), null)

  // Bob's device has nothing to do, and a step of theirs is refused
  const bobs = createProcTreeDriver(bob)
  assert.deepEqual((await bobs.tick()).stepped, [])
  await assert.rejects(stepProc(bob, { pid: 'sh-1' }), /proc:input_pending/u)
  assert.deepEqual([processLiveStatus(waiting, { account: bob.id }).cooperative, processLiveStatus(waiting, { account: ada.id }).cooperative, processLiveStatus(waiting).state], [false, true, 'waiting-writer'])
  let asked = 0
  const other = createProcessCoprocessor({ pid: 'sh-1', account: bob.id, getProc: async () => await g.proc(bob), stepProc: async () => { asked++; return { stepped: false } } })
  assert.equal((await other.tick()).action, 'settled')
  other.stop()
  assert.equal(asked, 0)
  assert.equal(await g.file(ada, '/mine'), null)

  // Ada's device sends the step with nothing typed
  const adas = createProcTreeDriver(ada)
  assert.deepEqual((await adas.tick()).stepped.map(item => [item.pid, item.reason]), [['sh-1', 'writer']])
  await g.sync()
  const after = await g.proc(ada)
  assert.deepEqual([after.status, after.waitReason, after.waitsFor], ['waiting', 'stdin', undefined])
  assert.deepEqual(await g.file(ada, '/mine'), ['mine\n', 'ada'])
  assert.match(plain(after.stdoutDelta), /\$ $/u)

  // Then Bob types, and it is Bob's shell until somebody else does
  await g.type(bob, 'echo yours > /mnt/yours\r')
  assert.deepEqual(await g.file(ada, '/yours'), ['yours\n', 'bob'])

  for (const policy of [{ mode: 'execute' }, { mode: 'trust', trustedSigners: '*', threshold: 1 }] as DerivePolicy[]) {
    const replica = await g.open(g.owner, policy)
    assert.deepEqual([(await g.proc(replica)).stateRoot, await g.file(replica, '/mine'), await g.file(replica, '/yours')],
      [(await g.proc(ada)).stateRoot, ['mine\n', 'ada'], ['yours\n', 'bob']])
  }
})

test('a process window of Ada\'s device steps the shell that waits for it', { timeout: 240_000 }, async t => {
  const g = await sharedShell(t), { ada } = g
  await g.leftToAda()
  const window = createProcessCoprocessor({ pid: 'sh-1', account: deviceAccount(ada)!, getProc: async () => await g.proc(ada),
    stepProc: async pid => ({ stepped: true, proc: await stepProc(ada, { pid }) }) })
  t.after(window.stop)
  // Another device said that it is at this step: it can't move what waits for Ada, so Ada's goes at once
  const { step, incarnation, checkpointRoot } = await g.proc(ada)
  window.notifyRemote({ format: 'chronolog-proc-activity/v1', pid: 'sh-1', peerId: 'bob-tab', status: 'stepping', step, incarnation, checkpointRoot })
  assert.equal((await window.tick()).action, 'stepped')
  await g.sync()
  assert.deepEqual(await g.file(ada, '/mine'), ['mine\n', 'ada'])
})

test('the awaited step has no fence, so one that another device took first does not refuse it', async t => {
  // A background job of Ada's waits, while the prompt of the shell is Bob's and takes its input
  const procs: Record<string, object> = { sh: { pid: 'sh', status: 'waiting', waitReason: 'stdin', waitsFor: ['ada'], inbox: [], incarnation: 1,
    pendingContinuation: { stepId: 'op', incarnation: 1, checkpointRoot: 'cas:sha256-' + 'a'.repeat(64), reason: 'stdin', wakeAtMs: null } } }
  const sent: unknown[] = []
  const app = {
    publicKeyHex: 'unused', async caughtUp() {}, onChange() { return () => {} },
    async query(_topic: string, { query }: { query: string }) { return query === 'list' ? { procs } : procs.sh },
    async submit({ updates }: { updates: { input: { arguments: unknown } }[] }) {
      sent.push(present(updates[0]).input.arguments)
      procs.sh = { ...procs.sh, waitsFor: undefined }
      return { stored: true, outcomes: [{ outcome: 'accepted' }] }
    },
  } as unknown as Parameters<typeof createProcTreeDriver>[0]
  for (const account of ['bob', 'ada', 'ada']) {
    const driver = createProcTreeDriver(app, { account })
    t.after(driver.stop)
    await driver.tick()
  }
  assert.deepEqual(sent, [{ pid: 'sh' }], 'Ada steps once, with no fence; Bob never does')
})

test('a notebook cell that waits for another account\'s device is still on its way', () => {
  const proc = { pid: 'k', status: 'waiting', waitReason: 'writer', waitsFor: ['ada'], step: 3 } as const
  assert.equal(kernelPending(proc), true)
  assert.deepEqual([kernelLiveStatus(proc, { account: 'bob' }).state, kernelLiveStatus(proc, { account: 'ada' }).state], ['waiting_writer', 'yielded'])
  assert.equal(kernelPending({ pid: 'k', status: 'waiting', waitReason: 'stdin', step: 3 }), false, 'a prompt is the end of a cell')
  assert.match(explainFailure('PROC_TREE_REFUSED:proc:wasi:another_writer')!.title, /only their device/u)
})

test('in a shared terminal on the log, the starter device sends nothing for a guest request and still sends its own', { timeout: 240_000 }, async t => {
  const g = await sharedShell(t, { ask: await httpAskProgram() }), { ada, bob } = g
  await execOnOs(ada, { name: 'dev', argv: ['ask'], pid: 'ask-1', tty: TTY, permissions: { compute: 'writers', deliver: 'writers', signal: 'writers' } })
  const askProc = async (app: App) => present(await app.query<ProcRecord>('procs', { query: 'get', arguments: { pid: 'ask-1' } }))
  const sendLine = async (app: App, line: string) => {
    await g.sync()
    await deliverToProc(app, { pid: 'ask-1', kind: 'stdin', data: line + '\r', step: true })
    await g.sync()
    return await askProc(app)
  }

  const ADA_SECRET = 'sk-ant-api03-AdaVaultSecretValue123456'
  const adaVault = memoryVault(), { placeholder } = await keepSecret(adaVault, ADA_SECRET, ['https://api.example'], 'ada-key')
  const adaFetched: [string, string | null][] = [], bobFetched: [string, string | null][] = []
  const adaAsked: string[] = [], bobAsked: string[] = []
  const adaErrors: unknown[] = [], bobErrors: unknown[] = []
  const makeFetch = (log: [string, string | null][], body: string): typeof fetch => async (input, init) => {
    const headers = new Headers(init?.headers)
    log.push([String(input), headers.get('x-api-key')])
    return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } })
  }
  const adaOutside = createOutside(ada, {
    owner: deviceAccount(ada)!, vault: adaVault, adopts: () => true,
    approve: q => { adaAsked.push(q.url); return 'once' },
    fetchFn: makeFetch(adaFetched, 'from-ada'),
    onError: error => adaErrors.push(error),
  })
  const bobOutside = createOutside(bob, {
    owner: deviceAccount(bob)!,
    approve: q => { bobAsked.push(q.url); return 'once' },
    fetchFn: makeFetch(bobFetched, 'from-bob'),
    onError: error => bobErrors.push(error),
  })
  t.after(() => { adaOutside.stop(); bobOutside.stop() })

  // Bob types a request in Ada's shared terminal referencing Ada's vault placeholder
  const bobWaiting = await sendLine(bob, JSON.stringify({ method: 'GET', url: 'https://api.example/bob', headers: [['x-api-key', placeholder]] }))
  const bobExchanges = (bobWaiting as ProcRecord & { exchanges?: readonly Exchange[] }).exchanges ?? []
  assert.equal(bobExchanges.length, 1)
  assert.equal(bobExchanges[0]!.account, bob.id)
  assert.equal(bobExchanges[0]!.device, bob.id)

  // Ada's starter device sees Bob's exchange and does nothing: no prompt, no fetch, no secret revealed
  await g.sync()
  adaOutside.start()
  await adaOutside.tick()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual([adaAsked, adaFetched, adaErrors], [[], [], []])

  // Bob's device answers Bob's request (without Ada's secret)
  bobOutside.start()
  await bobOutside.tick()
  await bobOutside.idle()
  await g.sync()
  const afterBob = await askProc(ada)
  assert.equal((afterBob as ProcRecord & { exchanges?: readonly Exchange[] }).exchanges, undefined)
  assert.match(plain(afterBob.stdout), /from-bob/u)
  assert.deepEqual(bobFetched, [['https://api.example/bob', placeholder]])
  assert.deepEqual([adaAsked, adaFetched, adaErrors, bobErrors], [[], [], [], []])

  // Ada's own request in the same terminal is answered by Ada's device with her vault secret, not by Bob's
  const adaWaiting = await sendLine(ada, JSON.stringify({ method: 'GET', url: 'https://api.example/ada', headers: [['x-api-key', placeholder]] }))
  const adaExchanges = (adaWaiting as ProcRecord & { exchanges?: readonly Exchange[] }).exchanges ?? []
  assert.equal(adaExchanges.length, 1)
  assert.equal(adaExchanges[0]!.account, undefined)

  await g.sync()
  await bobOutside.tick()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(bobFetched.length, 1)

  await adaOutside.tick()
  await adaOutside.idle()
  await g.sync()
  const afterAda = await askProc(bob)
  assert.equal((afterAda as ProcRecord & { exchanges?: readonly Exchange[] }).exchanges, undefined)
  assert.match(plain(afterAda.stdout), /from-ada/u)
  assert.deepEqual(adaFetched, [['https://api.example/ada', ADA_SECRET]])
  assert.equal(bobFetched.length, 1)
  assert.deepEqual([adaErrors, bobErrors], [[], []])
})
