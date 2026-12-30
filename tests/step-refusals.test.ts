// SPDX-License-Identifier: MIT
// A refused step leaves the process as it was, and its refusal is itself a write that updates the
// page. Whoever steps processes on each update must not submit the same step for ever.
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import binaryen from 'binaryen'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { MemoryBytesStore } from '@chronolog/records'
import { seedStandardModules } from '@chronolog/materializer'
import { bindProcTree, createProcTreeDriver, deliverToProc, spawnProc } from '../packages/wasm-os/src/proc-tree.ts'
import type { CoprocessorEvent } from '../packages/wasm-os/src/proc-coprocessor.ts'
import { createProcessCoprocessor } from '../packages/wasm-os/src/proc-coprocessor.ts'
import { explainFailure } from '../packages/wasm-os/src/friendly-errors.ts'
import type { CodedError } from '../packages/wasm-os/src/proc-coprocessor.ts'
import type { OsApp, ProcRecord } from '../packages/wasm-os/src/shapes.ts'
import { stepFence, stepRefusals } from '../packages/wasm-os/src/step-refusals.ts'
import { quickSettlement } from './helpers.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'
import { present } from './present.ts'

const TRAPS_ON_INPUT = `(module (import "chronolog_proc" "await_input" (func $input (param i32) (result i32))) (memory (export "memory") 1 4)
  (func (export "_start") (loop $w (br_if $w (i32.eqz (call $input (i32.const 0))))) (unreachable)))`
const ENDS_ON_INPUT = TRAPS_ON_INPUT.replace('(unreachable)', '')

function wasm(text: string) {
  const module = binaryen.parseText(text)
  module.setFeatures(binaryen.Features.All)
  const bytes = module.emitBinary()
  module.dispose()
  return bytes
}

async function page(t: test.TestContext, programs: Record<string, string>) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice' })
  const app = await LogApplicationSession.open({ genesis, identity: alice, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } } })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ topic: 'vfs', module: present(std['chronolog/vfs']), imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  const bound = await bindProcTree(app, { maxMemoryBytes: 262144,
    programs: Object.entries(programs).map(([name, text]) => ({ name, wasmBytes: wasm(text), maxMemoryBytes: 262144 })) })
  const spawn = (name: string) => spawnProc(app, { pid: name, descriptorRef: present(bound.programs[name]).descriptorRef })
  const get = (pid: string) => app.query('procs', { query: 'get', arguments: { pid } }) as Promise<ProcRecord>
  let writes = 0
  return { app, spawn, get, /** Another write of the page. */ update: () => app.write('vfs', 'writeFile', { command: 'writeFile', arguments: { path: '/note', text: String(writes++) } }) }
}

/** The processes stepped by a fact the log holds, refused facts among them. */
const stepFacts = (app: LogApplicationSession) => (present(app.session).heldEntries('/') ?? []).flatMap(held => held.said.commands).map(command => command.input as { command?: string, arguments?: { step?: boolean, pid?: string } } | undefined)
  .filter((input: { command?: string, arguments?: { step?: boolean, pid?: string } } | undefined): input is { command?: string, arguments: { step?: boolean, pid: string } } => input?.command === 'step' || input?.arguments?.step === true)
  .map((input: { command?: string, arguments: { step?: boolean, pid: string } }) => input.arguments.pid).sort()

test('a driver submits a step its program makes fail once, however often the page updates, and steps the others', { timeout: 120_000 }, async t => {
  const { app, spawn, get, update } = await page(t, { bad: TRAPS_ON_INPUT, good: ENDS_ON_INPUT })
  await spawn('bad')
  await spawn('good')
  const errors: unknown[] = []
  const driver = createProcTreeDriver(app as OsApp & { caughtUp: () => Promise<void> }, { onError: error => errors.push(error) })
  t.after(() => driver.stop())
  driver.start()
  for (const pid of ['bad', 'good']) await deliverToProc(app, { pid, kind: 'stdin', data: 'x', step: false })
  for (let i = 0; i < 6; i++) { await update(); await sleep(150) }
  assert.deepEqual(stepFacts(app), ['bad', 'good'], 'one fact each')
  assert.equal((await get('good')).status, 'exited')
  assert.deepEqual([(await get('bad')).status, (await get('bad')).inbox.length], ['waiting', 1], 'refused: it is as it was')
  assert.equal(errors.length, 1)
  assert.match(String((errors[0] as CodedError).reason ?? ''), /^proc:wasi:/u)
  assert.equal(explainFailure(errors[0])?.title, 'The program crashed.', 'the person is told what it was')
  // More input makes it another state: that step is tried, once.
  await deliverToProc(app, { pid: 'bad', kind: 'stdin', data: 'y', step: false })
  for (let i = 0; i < 4; i++) { await update(); await sleep(150) }
  assert.deepEqual(stepFacts(app), ['bad', 'bad', 'good'])
})

test('a driver whose step came after another change of the process looks again at once, and waits where nothing changed', async () => {
  const G = 1_000_000_000
  // `moves`: an answer of the owner's device or another device's step comes first, before each of the driver's first two tries
  // An answer that steps the process has its input read: the driver's step finds none
  for (const [moves, reason] of [[true, 'proc:continuation_fenced'], [true, 'proc:input_pending'], [false, 'proc:continuation_fenced']] as const) {
    const proc = { pid: 'n', status: 'yielded', step: 0, incarnation: 1, checkpointRoot: 'c0', stateRoot: 's0', inbox: [], fuelUsed: 0, halt: { quantumFuel: G },
      pendingContinuation: { incarnation: 1, checkpointRoot: 'c0', stepId: 'i0' } }
    const move = () => { proc.step++; proc.checkpointRoot = `c${proc.step}`; proc.stateRoot = `s${proc.step}`; proc.fuelUsed += G; proc.pendingContinuation = { incarnation: 1, checkpointRoot: proc.checkpointRoot, stepId: `i${proc.step}` } }
    const asked: (number | null)[] = [], errors: unknown[] = []
    const app = {
      caughtUp: async () => {},
      query: async (_topic: string, { query }: { query: string }) => query === 'list' ? { procs: { n: { ...proc } } } : { ...proc },
      submit: async ({ updates }: { updates: { input: { arguments: { quantumFuel?: number | null } } }[] }) => {
        asked.push(present(updates[0]).input.arguments.quantumFuel ?? null)
        await sleep(5) // a step takes its time, so the clock is past the look that it began with
        if (moves ? asked.length === 1 || asked.length === 3 : true) {
          if (moves) move()
          return { stored: false, outcomes: [{ outcome: 'rejected', reason }] }
        }
        move()
        if (proc.step >= 4) proc.status = 'exited'
        return { stored: true, outcomes: [{ outcome: 'accepted' }] }
      },
    } as unknown as OsApp & { caughtUp: () => Promise<void> }
    const driver = createProcTreeDriver(app, { onError: error => errors.push(error) })
    for (let i = 0; i < 6; i++) await driver.tick()
    if (moves) {
      assert.deepEqual([proc.status, errors, asked.length], ['exited', [], 4], 'four tries, none of them after a wait')
      assert.deepEqual([asked[0], Number(present(asked[2])) >= G], [null, true], 'a first step and one of a size of its own')
    } else assert.deepEqual([proc.status, errors.length, asked.length], ['yielded', 1, 2], 'once more at once, then it waits and says so')
  }
})

test('a program whose step the page can never record is ended once, with a message that names the setting', async () => {
  const procs: Record<string, { pid: string, status: string, step: number, incarnation: number, stateRoot: string | null, inbox: unknown[] }> = {
    much: { pid: 'much', status: 'yielded', step: 3, incarnation: 1, stateRoot: 'cas:sha256-' + 'a'.repeat(64), inbox: [] },
    good: { pid: 'good', status: 'yielded', step: 0, incarnation: 1, stateRoot: null, inbox: [] },
  }
  const sent: [string, string][] = [], errors: unknown[] = []
  const app = { // a page that can't pay for what `much` wrote
    caughtUp: async () => {},
    query: async (_topic: string, { query, arguments: { pid } }: { query: string, arguments: { pid: string } }) => query === 'list' ? { procs } : procs[pid],
    submit: async ({ updates }: { updates: { input: { command: string, arguments: { pid: string } } }[] }) => {
      const { command, arguments: args } = present(updates[0]).input
      sent.push([command, args.pid])
      if (command === 'step' && args.pid === 'much') return { stored: false, outcomes: [{ outcome: 'rejected', reason: 'vm:fuel_exhausted: budget 1000000 exceeded (totalFuel=1000000)' }] }
      if (command === 'signal') assert.deepEqual(args, { pid: 'much', signal: 'SIGKILL', step: false, expectedProcess: { incarnation: 1, stateRoot: present(procs.much).stateRoot } })
      present(procs[args.pid]).status = command === 'signal' ? 'killed' : 'exited'
      return { stored: true, outcomes: [{ outcome: 'accepted' }] }
    },
  } as unknown as OsApp
  const driver = createProcTreeDriver(app as OsApp & { caughtUp: () => Promise<void> }, { onError: error => errors.push(error) })
  for (let i = 0; i < 4; i++) await driver.tick()
  assert.deepEqual(sent, [['step', 'much'], ['signal', 'much'], ['step', 'good']])
  assert.equal(errors.length, 1, errors.map(String).join())
  assert.match(explainFailure(errors[0])?.next ?? '', /factFuel/u)
})

test('a coprocessor stops at a step that always fails until the process moves, and goes on at one that may pass', async () => {
  let t = 1000
  const proc = { pid: 'py', status: 'yielded', step: 1, incarnation: 1, checkpointRoot: 'a' }
  let refusal: string | null = 'proc:wasi:output_too_large'
  let steps = 0
  const events: CoprocessorEvent[] = []
  const runner = createProcessCoprocessor({
    pid: 'py', now: () => t, getProc: async () => ({ ...proc }), onStatus: event => events.push(event), onError: () => {},
    stepProc: async () => {
      steps++
      if (refusal !== null) throw Object.assign(new Error(refusal), { code: 'kernel:refused', reason: refusal })
      proc.status = 'waiting'
      return { stepped: true, yielded: false, proc: { ...proc } }
    },
  })
  try {
    await assert.rejects(runner.tick(), /output_too_large/u, 'told once')
    for (let i = 0; i < 5; i++) { t += 600_000; assert.deepEqual(await runner.tick(), { action: 'refused', step: 1, waitMs: Infinity }) }
    assert.equal(steps, 1)
    assert.deepEqual(events.at(-1), { event: 'refused', pid: 'py', step: 1, reason: 'proc:wasi:output_too_large', retryAtMs: null })
    // Another state: another step. This one is refused for what may pass, and waits twice as long each time.
    Object.assign(proc, { step: 2, checkpointRoot: 'b' })
    refusal = 'proc:input_pending'
    for (const wait of [1000, 2000, 4000]) {
      await assert.rejects(runner.tick(), /input_pending/u)
      t += wait - 1
      assert.equal((await runner.tick()).action, 'refused')
      t += 1
    }
    assert.equal(steps, 4)
    // Moved on by someone else, it says; the look shows the same state, so the next one waits.
    Object.assign(proc, { step: 3 })
    refusal = 'proc:continuation_fenced'
    assert.equal((await runner.tick()).action, 'converged')
    assert.equal((await runner.tick()).action, 'converged')
    assert.equal((await runner.tick()).action, 'refused')
    t += 2000
    refusal = null
    assert.equal((await runner.tick()).action, 'stepped')
    assert.equal(steps, 7)
  } finally { runner.stop() }
  // A step whose write was lost on its way is not refused: it is retried as soon each time
  const lost = stepRefusals({ now: () => 0 })
  assert.deepEqual([1, 2].map(() => lost.note('py', 's', new Error('offline'))), [1000, 1000])
})

test('a step that writes more than one write may is not run again, one refused for another reason is', () => {
  const refused = stepRefusals({ now: () => 0 })
  const says = (reason: string) => refused.note('py', 's', Object.assign(new Error(`PROC_TREE_REFUSED:${reason}`), { outcome: 'rejected' }))
  assert.equal(says('vm:fuel_exhausted: budget 1000000 exceeded (totalFuel=1000000)'), Infinity)
  assert.equal(refused.waits('py', 's'), Infinity)
  assert.notEqual(refused.waits('py', 'the next state'), Infinity, 'it runs again once the process has moved')
  assert.notEqual(says('vfs:path_locked'), Infinity)
})

test('a program built for an earlier version is refused with a sentence that says so', () => {
  const old = explainFailure('OS_EXEC_REFUSED:proc:wasi:wasm_continuation_program_identity')
  assert.match(old?.title ?? '', /made for an earlier version/u)
  assert.equal(old?.kind, 'unavailable', 'and not as a crash')
  assert.equal(explainFailure('OS_EXEC_REFUSED:proc:wasi:trapped')?.title, 'The program crashed.', 'one that crashes still says that')
  assert.equal(explainFailure('OS_EXEC_REFUSED:proc:wasi:deadlock')?.kind, 'invalid', 'programs that wait for each other are the command\'s, not a bug of the OS')
})

test('a step finds the incarnation, the checkpoint by its bare hash, and the step it goes on from', () => {
  const hash = 'a'.repeat(64)
  assert.deepEqual(stepFence({ incarnation: 2, checkpointRoot: `cas:sha256-${hash}`, stepId: 'step-7' } as Parameters<typeof stepFence>[0]),
    { incarnation: 2, checkpoint: hash, consumedStepId: 'step-7' })
})
