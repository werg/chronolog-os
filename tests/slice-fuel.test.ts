import test from 'node:test'
import assert from 'node:assert/strict'
import { sliceFuel } from '../packages/wasm-os/src/slice-fuel.ts'
import { createProcTreeDriver } from '../packages/wasm-os/src/proc-tree.ts'
import { createProcessCoprocessor } from '../packages/wasm-os/src/proc-coprocessor.ts'
import type { OsApp } from '../packages/wasm-os/src/shapes.ts'
import { present } from './present.ts'

const G = 1_000_000_000
const TOO_MUCH = 'vm:fuel_exhausted: budget 1000000 exceeded (totalFuel=1000000)'
const job = (used: number, more = {}) => ({ pid: 'j', status: 'yielded', incarnation: 1, fuelUsed: String(used), halt: { quantumFuel: G }, ...more })

test('a slice takes the time a person may wait, by what the last one took', () => {
  const slices = sliceFuel()
  assert.equal(slices.next(job(0)), undefined, 'the first is the job\'s own')
  slices.took(job(0), job(G), 800)
  assert.equal(slices.next(job(G)), 5 * G)
  slices.took(job(G), job(6 * G), 10_000)
  assert.equal(slices.next(job(6 * G)), 2 * G)
  slices.took(job(6 * G), job(8 * G), 1)
  assert.equal(slices.next(job(8 * G)), 16 * G, 'the most')
  slices.took(job(8 * G), job(9 * G), 60_000)
  assert.equal(slices.next(job(9 * G)), G, 'the least')
  // A step that ended because the program waits says nothing of the speed
  slices.took(job(9 * G), job(9 * G + 5, { status: 'waiting' }), 1)
  assert.equal(slices.next(job(9 * G)), G)
  assert.equal(slices.next(job(0, { incarnation: 2 })), undefined, 'another process of that name')
  // A job that asked for small slices keeps them
  const small = { halt: { quantumFuel: 6_000_000 } }
  slices.took({ ...job(0, small), pid: 'k' }, { ...job(6_000_000, small), pid: 'k' }, 1)
  assert.equal(slices.next({ ...job(0, small), pid: 'k' }), undefined)
})

test('a step that wrote too much is tried in smaller slices, which then stay small; other refusals are not', () => {
  const slices = sliceFuel()
  assert.equal(slices.less(job(0), new Error('proc:wasi:trapped')), false)
  assert.equal(slices.less(job(0), new Error(TOO_MUCH)), true)
  assert.equal(slices.next(job(0)), G / 4)
  slices.took(job(0), job(G / 4), 1)
  assert.equal(slices.next(job(G / 4)), G / 4, 'fast as it is')
  let tries = 0
  while (slices.less(job(0), new Error(TOO_MUCH))) tries++
  assert.equal(tries, 2, 'it ends')
})

/** A process tree with one job of 10 G fuel that writes a file for every 100 M; one operation takes `most` files. */
function tree(most: number) {
  const proc = { ...job(G), stateRoot: 's0', step: 1, lastSignal: null as string | null, halt: { quantumFuel: G, maxFuel: 100 * G }, pendingContinuation: { incarnation: 1, checkpointRoot: 'c0', stepId: 'i0' } }
  const asked: (number | null)[] = [], ids: string[] = []
  const app = {
    session: { domainOfTopic: () => 'os' }, caughtUp: async () => {}, onChange: () => () => {},
    query: async (_topic: string, input: { query: string }) => input.query === 'list' ? { procs: { j: structuredClone(proc) } } : structuredClone(proc),
    submit: async ({ updates, operationId }: { operationId: string, updates: { input: { command: string, arguments: { quantumFuel?: number } } }[] }) => {
      const { command, arguments: args } = present(updates[0]).input
      if (command === 'signal') { proc.status = 'killed'; return { stored: true, outcomes: [{ outcome: 'accepted' }] } }
      asked.push(args.quantumFuel ?? null); ids.push(operationId)
      const fuel = Math.min(args.quantumFuel ?? G, 10 * G - Number(proc.fuelUsed))
      if (fuel / 100_000_000 > most) return { stored: false, outcomes: [{ outcome: 'rejected', reason: TOO_MUCH }] }
      proc.fuelUsed = String(Number(proc.fuelUsed) + fuel); proc.step++; proc.stateRoot = `s${proc.step}`
      proc.pendingContinuation = { incarnation: 1, checkpointRoot: `c${proc.step}`, stepId: `i${proc.step}` }
      if (Number(proc.fuelUsed) >= 10 * G) proc.status = 'exited'
      return { stored: true, outcomes: [{ outcome: 'accepted' }] }
    },
  } as unknown as OsApp & { caughtUp: () => Promise<void> }
  return { app, proc, asked, ids }
}

test('a driver makes a long job\'s slices longer, and one that writes much shorter, instead of ending it', async () => {
  for (const [most, slices] of [[1000, [null, 16 * G]], [5, [null, G / 4]]] as const) {
    const { app, proc, asked, ids } = tree(most), errors: unknown[] = []
    const driver = createProcTreeDriver(app, { onError: error => errors.push(error) })
    for (let i = 0; i < 60 && proc.status === 'yielded'; i++) await driver.tick()
    assert.deepEqual([proc.status, errors], ['exited', []])
    assert.deepEqual(asked.slice(0, 2), slices)
    assert.equal(new Set(ids).size, ids.length, 'a slice of another size is another operation')
  }
  // Nearest refusal: what does not fit in the smallest slice either
  const { app, proc, asked } = tree(0), errors: unknown[] = []
  const driver = createProcTreeDriver(app, { onError: error => errors.push(error) })
  for (let i = 0; i < 20; i++) await driver.tick()
  assert.deepEqual([proc.status, errors.length, asked], ['killed', 1, [null, G / 4, G / 16, G / 64]])
})

test('a coprocessor sizes the steps of a caller that passes the size on, and tries one that wrote too much again', async () => {
  for (const sized of [true, false]) {
    const proc = { ...job(G), step: 1, checkpointRoot: 'a' }, asked: (number | undefined)[] = [], actions: string[] = []
    const runner = createProcessCoprocessor({
      pid: 'j', sized, getProc: async () => ({ ...proc }), onError: () => {},
      stepProc: async (_pid, _proc, _signal, fuel) => {
        asked.push(fuel)
        if ((fuel ?? G) > G / 4) throw Object.assign(new Error(TOO_MUCH), { outcome: 'rejected', reason: TOO_MUCH })
        proc.status = 'exited'
        return { stepped: true, yielded: false, proc: { ...proc } }
      },
    })
    try {
      for (let i = 0; i < 2; i++) actions.push(await runner.tick().then(done => done.action, () => 'refused aloud'))
    } finally { runner.stop() }
    assert.deepEqual([asked, actions], sized ? [[undefined, G / 4], ['smaller', 'stepped']] : [[undefined], ['refused aloud', 'refused']])
  }
})

test('Ctrl-C stops the running step and goes before the next one', async () => {
  const log: string[] = [], proc = { ...job(G), step: 1, checkpointRoot: 'a' }
  let entered = () => {}
  const inStep = new Promise<void>(resolve => { entered = resolve })
  const runner = createProcessCoprocessor({
    pid: 'j', getProc: async () => ({ ...proc }), onError: error => log.push(`error ${String(error)}`),
    stepProc: async (_pid, _proc, signal) => {
      log.push('step')
      entered()
      await new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { log.push('stopped'); reject(signal.reason as Error) }) })
      return undefined
    },
  })
  try {
    const step = runner.tick()
    await inStep
    const sent = runner.interrupt(async () => {
      log.push('signal')
      assert.deepEqual(await runner.tick(), { action: 'busy' }, 'no step while the signal is on its way')
      proc.status = 'exited'
    })
    assert.deepEqual(await step, { action: 'interrupted', step: 1 })
    await sent
    assert.equal((await runner.tick()).action, 'settled')
    assert.deepEqual(log, ['step', 'stopped', 'signal'])
  } finally { runner.stop() }
})
