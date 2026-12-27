// SPDX-License-Identifier: MIT
// What a run's failure records is a stable code, never an engine's words. Chronolog's runner turns
// an unexpected exception in a quantum into `wasi:<its message, lowercased>`; V8, SpiderMonkey and
// JavaScriptCore word a stack overflow or a link error differently, so the os/<name> reducer keeps
// a runner code only when it is one lowercase word (os-topic.ts `runnerCode`). The reducer runs
// here as plain JS with its builtins stubbed: `derive` answers what each engine would.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { osTopicConfig, osTopicState } from '../packages/wasm-os/src/os-browser.ts'

const src = resolve(import.meta.dirname, '../packages/wasm-os/src')
let answer: { output: { rejected: unknown }, reads: null } | null = null
const stubs = {
  derive: (_request?: unknown): { output: { rejected: unknown }, reads: null } | null => answer,
  sha256: (text: string) => createHash('sha256').update(text).digest('hex'),
}
Object.assign(globalThis, { __osTopicStubs: stubs })
const stubbed = stripTypeScriptTypes(readFileSync(resolve(src, 'os-topic.ts'), 'utf8'), { mode: 'strip' })
  .replace("import { derive } from 'chronolog:derive'", 'const derive = (...args) => globalThis.__osTopicStubs.derive(...args)')
  .replace("import { sha256 } from 'chronolog:crypto'", 'const { sha256 } = globalThis.__osTopicStubs')
  .replaceAll("from './accounts.ts'", `from '${pathToFileURL(resolve(src, 'accounts.ts')).href}'`)
const { default: os } = await import(`data:text/javascript,${encodeURIComponent(stubbed)}`)

const config = osTopicConfig('cas:sha256-' + '1'.repeat(64))
const ctx = { config, topic: () => ({}) }
const run = (rejected: unknown) => {
  answer = { output: { rejected }, reads: null }
  const tx = { author: 'a'.repeat(64), opId: 'op-1', operationId: 'o-1', authorTimestampMs: 0, clockMs: 0, intent: 'run',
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
  let asked: number | null = null
  const member = {}, signedIn = { guest: { account: 'visitor' } }, anonymous = { guest: { account: null } }
  const fuelOf = (who: object, { maxFuel = 0, config: own = 0, policy = 0 } = {}) => {
    stubs.derive = request => { asked = (request as { inputs: { maxFuel: number } }).inputs.maxFuel; return { output: { rejected: 'wasi:fuel_exhausted' }, reads: null } }
    const tx = { author: 'a'.repeat(64), opId: 'op-1', operationId: 'o-1', authorTimestampMs: 0, clockMs: 0, intent: 'run', ...who,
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

test("members install, but the image's programs and guests stay out of it, and where administrators do so do members", () => {
  const ref = 'cas:sha256-' + '4'.repeat(64), jobs = { python3: { descriptor: ref } }
  const install = (name: string, config: object, who: object = {}) => os.reduce(osTopicState(), { author: 'a'.repeat(64), opId: 'op-1', operationId: 'o-1', authorTimestampMs: 0, clockMs: 0,
    intent: 'installPackage', payload: { name, ref }, updates: [], updateIndex: 0, ...who }, { config, topic: () => ({}), can: (role: string) => role === 'writer' })
  const open = osTopicConfig(ref, { jobs }), refused = { ok: false, code: 'os:admin_only' }
  assert.equal(install('hello', open).state.packages.hello.ref, ref)
  assert.deepEqual(install('python3', open), refused)
  assert.deepEqual(install('hello', open, { guest: { account: 'visitor' } }), refused)
  assert.deepEqual(install('hello', osTopicConfig(ref, { jobs, installs: 'administrators' })), refused)
})
