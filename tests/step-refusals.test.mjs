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
import { bindProcTree, createProcTreeDriver, deliverToProc, spawnProc } from '../packages/wasm-os/src/proc-tree.mjs'
import { createProcessCoprocessor } from '../packages/wasm-os/src/proc-coprocessor.mjs'
import { createEgressGateway } from '../packages/wasm-os/src/http.mjs'
import { explainFailure } from '../packages/wasm-os/src/friendly-errors.mjs'
import { MAX_REFUSED_WAIT_MS, failsAlways, stepRefusals } from '../packages/wasm-os/src/step-refusals.mjs'
import { quickSettlement } from './helpers.mjs'

const REQUEST = { format: 'chronolog-http/v2', id: 'news', url: 'https://api.example.org/v2/list', method: 'GET' }
// Each waits, and with what it waits for traps: every device refuses that step.
const IMPORTS = `(import "chronolog_proc" "await_input" (func $input (param i32) (result i32)))
  (import "chronolog_proc" "await_http" (func $http (param i32 i32) (result i32)))`
const TRAPS_ON_INPUT = `(module ${IMPORTS} (memory (export "memory") 1 4)
  (func (export "_start") (loop $w (br_if $w (i32.eqz (call $input (i32.const 0))))) (unreachable)))`
const TRAPS_ON_HTTP = `(module ${IMPORTS} (memory (export "memory") 1 4) (data (i32.const 128) ${JSON.stringify(JSON.stringify(REQUEST))})
  (func (export "_start") (loop $w (br_if $w (i32.eqz (call $http (i32.const 128) (i32.const ${JSON.stringify(REQUEST).length}))))) (unreachable)))`
const ENDS_ON_INPUT = TRAPS_ON_INPUT.replace('(unreachable)', '')

function wasm(text) {
  const module = binaryen.parseText(text)
  module.setFeatures(binaryen.Features.All)
  const bytes = module.emitBinary()
  module.dispose()
  return bytes
}

async function page(t, programs) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const genesis = await createLog(host, { finality: quickSettlement(host), creator: alice, creatorAccountId: 'alice',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'procs'] }] })
  const app = await LogApplicationSession.open({ genesis, identity: alice, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true } })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std })).ok, true)
  await app.sync()
  const bound = await bindProcTree(app, { maxMemoryBytes: 262144,
    programs: Object.entries(programs).map(([name, text]) => ({ name, wasmBytes: wasm(text), maxMemoryBytes: 262144 })) })
  const spawn = name => spawnProc(app, { pid: name, descriptorRef: bound.programs[name].descriptorRef })
  const get = pid => app.query('procs', { query: 'get', arguments: { pid } })
  let writes = 0
  return { app, spawn, get, /** Another write of the page. */ update: () => app.write('vfs', 'writeFile', { command: 'writeFile', arguments: { path: '/note', text: String(writes++) } }) }
}

/** The processes stepped by a fact the log holds, refused facts among them. */
const stepFacts = app => app.session.heldFacts('os').flatMap(fact => fact.parts).map(part => part.input)
  .filter(input => input?.command === 'step' || input?.arguments?.step === true).map(input => input.arguments.pid).sort()

test('a driver submits a step its program makes fail once, however often the page updates, and steps the others', { timeout: 120_000 }, async t => {
  const { app, spawn, get, update } = await page(t, { bad: TRAPS_ON_INPUT, good: ENDS_ON_INPUT })
  await spawn('bad')
  await spawn('good')
  const errors = []
  const driver = createProcTreeDriver(app, { onError: error => errors.push(error) })
  t.after(() => driver.stop())
  driver.start()
  for (const pid of ['bad', 'good']) await deliverToProc(app, { pid, kind: 'stdin', data: 'x', step: false })
  for (let i = 0; i < 6; i++) { await update(); await sleep(150) }
  assert.deepEqual(stepFacts(app), ['good'], 'a step refused when tried here is not written')
  assert.equal((await get('good')).status, 'exited')
  assert.deepEqual([(await get('bad')).status, (await get('bad')).inbox.length], ['waiting', 1], 'refused: it is as it was')
  assert.equal(errors.length, 1)
  assert.match(errors[0].reason, /^proc:wasi:/u)
  assert.equal(explainFailure(errors[0])?.title, 'The program crashed.', 'the person is told what it was')
  // More input makes it another state: that step is tried, once.
  await deliverToProc(app, { pid: 'bad', kind: 'stdin', data: 'y', step: false })
  for (let i = 0; i < 4; i++) { await update(); await sleep(150) }
  assert.deepEqual(stepFacts(app), ['good'])
  assert.equal(errors.length, 2)
})

test('a gateway delivers a receipt its program fails on once, however often the page updates', { timeout: 120_000 }, async t => {
  const { app, spawn, get, update } = await page(t, { fetcher: TRAPS_ON_HTTP })
  await spawn('fetcher')
  const errors = []
  let fetched = 0
  const gateway = createEgressGateway(app, { owner: 'alice', watchFiles: false, approve: async () => /** @type {const} */ ('origin'),
    fetchFn: /** @type {any} a stub */ (async () => { fetched++; return new Response('ok') }), onError: error => errors.push(error) })
  t.after(() => gateway.stop())
  gateway.start()
  for (let i = 0; i < 8; i++) { await update(); await sleep(150) }
  await gateway.idle()
  assert.deepEqual([stepFacts(app), fetched, errors.length], [['fetcher'], 1, 1])
  assert.match(errors[0].reason, /^proc:wasi:/u)
  assert.equal((await get('fetcher')).waitReason, 'http:news')
})

test('a coprocessor stops at a step that always fails until the process moves, and goes on at one that may pass', async () => {
  let t = 1000
  const proc = { pid: 'py', status: 'yielded', step: 1, incarnation: 1, checkpointRoot: 'a' }
  /** @type {string | null} */
  let refusal = 'proc:wasi:output_too_large'
  let steps = 0
  const events = []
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
})

test('a refused step waits at most five minutes, a lost one always the same, and the program\'s own failure for ever', () => {
  let t = 0
  const refusals = stepRefusals({ now: () => t })
  const wait = error => { const until = refusals.note('p', 's', error) - t; t += until; return until }
  const refused = { outcome: 'rejected', reason: 'late' }
  assert.deepEqual(Array.from({ length: 10 }, () => wait(refused)), [1000, 2000, 4000, 8000, 16_000, 32_000, 64_000, 128_000, 256_000, MAX_REFUSED_WAIT_MS])
  refusals.keep(new Set())
  assert.deepEqual([wait(new Error('offline')), wait(new Error('offline'))], [1000, 1000])
  assert.equal(refusals.note('p', 's', { reason: 'proc:wasi:output_too_large' }), Infinity)
  assert.equal(refusals.waits('p', 'moved'), null)
  assert.equal(failsAlways(new Error('PROC_TREE_REFUSED:proc:wasi:trapped')), true)
  assert.equal(failsAlways({ reason: 'proc:continuation_fenced' }), false)
})
