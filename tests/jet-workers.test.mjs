// SPDX-License-Identifier: MIT
//! Native jets in worker threads (Chronolog's unified pool runs reducer calls and WASI jobs on
//! workers, with the session's worker-safe jets): each addon loads in two worker threads at once and
//! gives the same answer there as on this thread, and Wasmtime's pooled instance slots, shared by
//! every thread of the process, fall back to the canonical engine with the same answer when full.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import * as k from '@chronolog/peer-session/kernel'
import { REACTOR_WASM_PATH } from '../packages/riscv-core/ts/reactor.mjs'
import { createRiscvMachineJet, RISCV_JET_NODE_PATH } from '../packages/riscv-core/ts/riscv-jet.mjs'
import { registerJets } from '../packages/wasi-jet/index.mjs'
import { helloSetup, runRiscv, runWasiHello } from './fixtures/jet-worker-programs.mjs'
import { present } from './present.mjs'

const WORKER = new URL('./fixtures/jet-worker.mjs', import.meta.url)
const WASI_NATIVE = new URL('../packages/wasi-jet/wasmtime-' + process.platform + '-' + process.arch + '.node', import.meta.url)
/** Wasmtime's pooling allocator: `total_memories(32)` in packages/wasi-jet/src/lib.rs. */
const POOLED_SLOTS = 32

/** `value` as data (a result from a worker is a structured clone: plain prototypes). */
const plain = value => JSON.parse(JSON.stringify(value))

/**
 * Run `task` in a worker thread; `onMessage` sees its messages before the last.
 * @param {string} task
 * @param {any} [data]
 * @param {(message: any) => void} [onMessage]
 * @returns {Promise<any>}
 */
function inWorker(task, data = {}, onMessage = () => {}) {
  const worker = new Worker(WORKER, { workerData: { task, ...data } })
  return new Promise((resolve, reject) => {
    worker.on('message', message => {
      if ('error' in message) { reject(new Error(message.error)); return }
      if ('done' in message) { resolve(message.done); void worker.terminate(); return }
      onMessage(message)
    })
    worker.on('error', reject)
    worker.on('exit', code => { if (code !== 0) reject(new Error('worker exited ' + code)) })
  })
}

test('the RISC-V Cranelift jet runs in two worker threads at once, as on this thread and as the Wasm reactor', {
  skip: (!existsSync(REACTOR_WASM_PATH) || !existsSync(RISCV_JET_NODE_PATH)) && 'build the reactor and RISC-V jet first',
  timeout: 120_000,
}, async () => {
  const canonical = await runRiscv({ native: false })
  assert.ok(canonical.result.ok, canonical.result.code + ' ' + canonical.result.detail)
  assert.equal(canonical.opens, 0)
  const here = await runRiscv({ native: true })
  const workers = await Promise.all([inWorker('runRiscv', { options: { native: true } }), inWorker('runRiscv', { options: { native: true } })])
  for (const run of [here, ...workers]) {
    assert.deepEqual(plain(run.result), plain(canonical.result))
    assert.equal(run.opens, 1)
    assert.ok(run.jitted > 3 * 8192, 'the JIT retired the hot loop (' + run.jitted + ')')
  }
})

test('the Wasmtime WASI jet runs a hello world in two worker threads at once, as on this thread and canonically', {
  skip: !existsSync(WASI_NATIVE) && 'Run npm run build --prefix packages/wasi-jet first', timeout: 120_000,
}, async () => {
  const canonical = await runWasiHello({ jet: false })
  assert.equal(canonical.result.output.stdout, 'hello\n')
  const here = await runWasiHello({ jet: true })
  const workers = await Promise.all([inWorker('runWasiHello', { options: { jet: true } }), inWorker('runWasiHello', { options: { jet: true } })])
  for (const run of [here, ...workers]) {
    assert.deepEqual(plain(run.result), plain(canonical.result))
    assert.equal(run.instances, 1)
  }
})

test('with every pooled Wasmtime slot held by another thread, a run falls back to the canonical engine with the same answer; freed, the jet runs again', {
  skip: !existsSync(WASI_NATIVE) && 'Run npm run build --prefix packages/wasi-jet first', timeout: 120_000,
}, async () => {
  const { hash, options } = await helloSetup()
  const oracle = await k.executeWasiProcV3(options)
  const jetRegistry = new k.JetRegistry()
  const [wasmtime] = registerJets(jetRegistry, { programHashes: [hash] })
  // Another thread holds all the slots: nested instances, the innermost waiting on `flag`
  const sab = new SharedArrayBuffer(4)
  const flag = new Int32Array(sab)
  let reached
  const ready = new Promise(resolve => { reached = resolve })
  const holder = inWorker('holdWasiSlots', { sab, hold: POOLED_SLOTS }, message => { if ('held' in message) reached(message.held) })
  assert.equal(await Promise.race([ready, holder.then(held => 'holder finished early at ' + held)]), POOLED_SLOTS)
  try {
    assert.deepEqual(await k.executeWasiProcV3({ ...options, jetRegistry }), oracle)
    assert.equal(wasmtime.stats().instances, 0, 'the jet could not instantiate: the run was canonical')
  } finally {
    Atomics.store(flag, 0, 1)
    Atomics.notify(flag, 0)
  }
  assert.equal(await holder, POOLED_SLOTS)
  assert.deepEqual(await k.executeWasiProcV3({ ...options, jetRegistry }), oracle)
  assert.equal(wasmtime.stats().instances, 1)
})

test('each jet\'s worker entry builds the same jet in a worker thread, marked worker-safe', {
  skip: (!existsSync(WASI_NATIVE) || !existsSync(RISCV_JET_NODE_PATH)) && 'build both jets first', timeout: 120_000,
}, async () => {
  const { hash } = await helloSetup()
  const [wasmtime] = registerJets(new k.JetRegistry(), { programHashes: [hash] })
  const riscv = createRiscvMachineJet('ab'.repeat(32))
  for (const jet of [wasmtime, riscv]) {
    assert.equal(present(present(jet).worker).workerSafe, true)
    const built = await inWorker('buildFromEntry', { entry: present(jet).worker })
    assert.deepEqual(built, [{ jetId: present(jet).jetId, programHash: present(jet).programHash, profileId: present(jet).profileId, workerSafe: true }])
  }
})
