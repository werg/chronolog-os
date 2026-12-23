// SPDX-License-Identifier: MIT
// What a run's failure records is a stable code, never an engine's words. Chronolog's runner turns
// an unexpected exception in a quantum into `wasi:<its message, lowercased>`; V8, SpiderMonkey and
// JavaScriptCore word a stack overflow or a link error differently, so the os/<name> reducer keeps
// a runner code only when it is one lowercase word (os-topic.mjs `runnerCode`). The reducer runs
// here as plain JS with its builtins stubbed: `derive` answers what each engine would.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { osTopicConfig, osTopicState } from '../packages/wasm-os/src/os-browser.mjs'
import { explainFailure } from '../packages/wasm-os/src/friendly-errors.mjs'
import { present } from './present.mjs'

const src = resolve(import.meta.dirname, '../packages/wasm-os/src')
let answer = null
globalThis.__osTopicStubs = {
  derive: () => answer,
  sha256: text => createHash('sha256').update(text).digest('hex'),
}
const stubbed = readFileSync(resolve(src, 'os-topic.mjs'), 'utf8')
  .replace("import { derive } from 'chronolog:derive'", 'const derive = (...args) => globalThis.__osTopicStubs.derive(...args)')
  .replace("import { sha256 } from 'chronolog:crypto'", 'const { sha256 } = globalThis.__osTopicStubs')
  .replace("import { get as prollyGet } from 'chronolog:prolly'", '')
  .replaceAll("from './accounts.mjs'", `from '${pathToFileURL(resolve(src, 'accounts.mjs')).href}'`)
const { default: os } = await import(`data:text/javascript,${encodeURIComponent(stubbed)}`)

const config = osTopicConfig('cas:sha256-' + '1'.repeat(64))
const ctx = { config, topic: () => ({}) }
const run = rejected => {
  answer = { output: { rejected }, reads: null }
  const tx = { author: 'a'.repeat(64), opId: 'op-1', operationId: 'o-1', authorTimestampMs: 0, intent: 'run',
    payload: { command: { cmd: 'python3 deep.py' } }, updates: [], updateIndex: 0 }
  return os.reduce(osTopicState(), tx, ctx)
}

// What each engine's message becomes after the runner's `wasi:${message.toLowerCase()}`.
const ENGINES = {
  v8: 'wasi:maximum call stack size exceeded',
  spidermonkey: 'wasi:too much recursion',
  jsc: 'wasi:maximum call stack size exceeded.',
  link: 'wasi:webassembly.instance(): import #0 "env" "f": function import requires a callable',
  linkFirefox: 'wasi:import object field \'f\' is not a function',
}

test('an engine-worded runner failure records one fixed code, the same on every engine', () => {
  const codes = Object.values(ENGINES).map(text => run(text))
  for (const outcome of codes) assert.deepEqual(outcome, { ok: false, code: 'os:wasi:quantum_failed' }, 'engine text reached the recorded code')
  // A person reads it in plain words (an internal failure), and the code stays in the details line.
  const explained = present(explainFailure(codes[0].code))
  assert.equal(explained.kind, 'internal')
  assert.equal(explained.details, 'os:wasi:quantum_failed')
})

test('nearest kept case: a runner code (one lowercase word) is recorded as it is', () => {
  for (const code of ['wasi:fuel_exhausted', 'wasi:memory_limit', 'wasi:output_too_large', 'wasi:wasm_continuation_depth_exhausted']) {
    assert.deepEqual(run(code), { ok: false, code: 'os:' + code })
  }
  // Not a string at all (a runner bug): the fixed code too.
  assert.deepEqual(run(42), { ok: false, code: 'os:wasi:quantum_failed' })
})

test('job descriptors are opt-in and follow installed package overrides', () => {
  const descriptor = 'cas:sha256-' + '2'.repeat(64)
  const override = 'cas:sha256-' + '3'.repeat(64)
  const binding = { config: { jobs: { python3: { descriptor }, missing: 'invalid' } } }
  const state = { ...osTopicState(), packages: { python3: { job: override } } }
  assert.deepEqual(os.query(state, { query: 'jobs' }, binding), ['python3'])
  const request = { query: 'jobs', includeDescriptors: true }
  assert.deepEqual(os.query(state, request, binding), [{ name: 'python3', descriptor: override }])
  assert.deepEqual(os.query({ ...state, packages: {} }, request, binding), [{ name: 'python3', descriptor }])
})

test('a run\'s fuel goes by who signed it, unless the page or its policy names a number', () => {
  let asked = null
  const member = {}, signedIn = { guest: { account: 'visitor' } }, anonymous = { guest: { account: null } }
  const fuelOf = (/** @type {object} */ who, { maxFuel = 0, config: own = 0, policy = 0 } = {}) => {
    globalThis.__osTopicStubs.derive = request => { asked = request.inputs.maxFuel; return { output: { rejected: 'wasi:fuel_exhausted' }, reads: null } }
    const tx = { author: 'a'.repeat(64), opId: 'op-1', operationId: 'o-1', authorTimestampMs: 0, intent: 'run', ...who,
      payload: { command: { cmd: 'make' }, ...(maxFuel ? { maxFuel } : {}) }, updates: [], updateIndex: 0 }
    os.reduce({ ...osTopicState(), ...(policy ? { policy: { maxFuel: policy } } : {}) }, tx, { ...ctx, config: osTopicConfig('cas:sha256-' + '1'.repeat(64), own ? { maxFuel: own } : {}) })
    return asked
  }
  assert.equal(fuelOf(member), 1e12)
  assert.equal(fuelOf(signedIn), 1e11)
  assert.equal(fuelOf(anonymous), 1e11)
  // A command may ask for less, and nobody for more than their run may have
  assert.equal(fuelOf(member, { maxFuel: 5e9 }), 5e9)
  assert.equal(fuelOf(anonymous, { maxFuel: 5e11 }), 1e11)
  // The page's number holds for everybody, and its policy's over that
  assert.equal(fuelOf(anonymous, { config: 4e11, maxFuel: 5e11 }), 4e11)
  assert.equal(fuelOf(member, { config: 4e11 }), 4e11)
  assert.equal(fuelOf(member, { config: 4e11, policy: 2e11 }), 2e11)
})
