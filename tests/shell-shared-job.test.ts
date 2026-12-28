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
import { deviceAccount } from '../packages/wasm-os/src/principal.ts'
import { createProcessCoprocessor, processLiveStatus } from '../packages/wasm-os/src/proc-coprocessor.ts'
import { explainFailure } from '../packages/wasm-os/src/friendly-errors.ts'
import { kernelLiveStatus, kernelPending } from '../packages/wasm-os/src/notebook-kernel.ts'
import { bindProcTree, createProcTreeDriver, deliverToProc, stepProc } from '../packages/wasm-os/src/proc-tree.ts'
import { osBuiltins } from '../packages/wasm-os/src/sql.ts'
import { continuationProgram, osDevConfig, plain, TTY } from './job-helpers.ts'
import { quickSettlement } from './helpers.ts'
import { present } from './present.ts'
import type { ProcRecord } from '../packages/wasm-os/src/shapes.ts'

type App = LogApplicationSession
type DerivePolicy = import('./helpers.ts').DeriveOptions['policy']

/** Ada's shell `sh-1`, which all members may type into and step, with Ada's and Bob's devices. */
async function sharedShell(t: test.TestContext) {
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
  await createOs(admin, { name: 'dev', packages: {}, jobs: { sh: await putJobProgram(admin.cas, continuationProgram(join(PREINSTALLED_DIR, 'jobs/sh.continuation'))) } })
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
