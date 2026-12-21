// SPDX-License-Identifier: MIT
// Exact opt-in bridge from Chronolog's standard derivation evaluator to one
// audited, source-built native kernel. No code is loaded from a received image.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { casRef, parseCasRef, putBlobDag, putPackageDag } from '@chronolog/records'
import {
  CONTINUATION_DEFINITION_FORMAT, CONTINUATION_DESCRIPTOR_FORMAT, CONTINUATION_OUTPUT_FORMAT,
  CONTINUATION_PROFILE, CONTINUATION_SEED_FORMAT, CONTINUATION_STEP_FORMAT, ContinuationChain,
  DerivationTable, QuickJsSandbox, continuationRequest, putContinuationDefinition,
  putContinuationDescriptor, putContinuationSeed,
} from '@chronolog/materializer'
import { canonicalJson } from '@chronolog/protocol'
import { createAutomaticUserMachine, stringifyUserProbe } from './kernel-auto-host.mjs'
import { putLinuxState, readLinuxState } from './kernel-step-state.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => readFileSync(new URL(file, import.meta.url))
const manifestBytes = value => Buffer.from(stringifyUserProbe(value))
const codec = 'chronolog-linux-step-program/v2'
const maxMemoryBytes = (64 + 160) * 1024 * 1024

/** Install from a trusted local preparation; the descriptor commits to every
 * executable byte and to one quantum. The runner never selects a wildcard. */
export async function installLinuxStep(cas, prepared, /** @type {{ logId?: any, topic?: any, quantumFuel?: any, maxSteps?: any }} */ { logId, topic, quantumFuel, maxSteps }) {
  // Detach all policy and boot data before the first await. Recompile the
  // registered instances from the pinned bytes, never a caller's module.
  const { createMeter, ...policy } = prepared.execution
  const configuration = structuredClone({ programs: prepared.programs, boot: prepared.boot, execution: policy })
  configuration.execution.createMeter = createMeter
  const { execution, boot, programs } = configuration
  assert.equal(execution.signalCallbacks, true)
  assert.equal(execution.replacementExec, undefined)
  assert.equal(execution.policy.fuelPolicy, 'per-transition')
  const maxFuel = execution.policy.maxFuel
  assert.ok(Number.isSafeInteger(quantumFuel) && quantumFuel > 0 && quantumFuel <= maxFuel)
  assert.ok(Number.isSafeInteger(maxSteps) && maxSteps >= 1 && maxSteps <= 64)
  const limits = { maxFuel, maxMemoryBytes }
  for (const code of [programs.kernel, programs.user]) {
    assert.ok(code.inventory)
    assert.equal(sha(code.bytes), code.hash)
    code.module = new WebAssembly.Module(code.bytes)
  }
  const initial = createAutomaticUserMachine(configuration).snapshot()
  const inputs = { kernel: programs.kernel.bytes, user: programs.user.bytes,
    initcpio: boot.initcpio, initramfs: boot.initramfs, deviceTree: boot.deviceTree,
    adapter: read('kernel-auto-host.mjs'), admission: read('kernel-auto-state.mjs'),
    storage: read('kernel-step-state.mjs'), runner: read('kernel-step.mjs') }
  const refs = {}
  for (const [name, data] of Object.entries(inputs)) {
    refs[name] = casRef((await putBlobDag(cas, data, 'public')).hash)
  }
  const advance = (/** @type {{ text?: any, sha256?: any }} */ { text, sha256 }, sequence) => {
    const machine = createAutomaticUserMachine(configuration, text, sha256)
    const before = machine.summary()
    assert.equal(before.termination, null, 'Linux machine already halted')
    assert.equal(before.machineStats.transitions, sequence - 1, 'Linux transition count changed')
    const outcome = machine.advance({ maxFuel, quantumFuel })
    assert.ok(outcome.status === 'suspended' || outcome.status === 'terminated', outcome.error)
    return { text: machine.snapshot(), status: outcome.status === 'terminated' ? 'terminated' : 'runnable' }
  }
  return bindLinuxPrefix(cas, { logId, topic, initial, epochNs: boot.clock.epochNs,
    quantumFuel, maxSteps, limits, refs, advance })
}

// The source-built gate and the small CI fixture share the signed protocol.
// Only locally installed code supplies advance. A writer chooses a prefix,
// never the implementation, boot state, work budget or predecessor schedule.
/**
 * @typedef {object} BindLinuxPrefixOptions
 * @property {any} [logId]
 * @property {any} [topic]
 * @property {any} [initial]
 * @property {any} [epochNs]
 * @property {any} [quantumFuel]
 * @property {any} [maxSteps]
 * @property {any} [limits]
 * @property {any} [refs]
 * @property {any} [advance]
 */
export async function bindLinuxPrefix(cas, /** @type {BindLinuxPrefixOptions} */ { logId, topic, initial, epochNs, quantumFuel, maxSteps, limits, refs, advance }) {
  assert.ok(Number.isSafeInteger(quantumFuel) && quantumFuel > 0 && quantumFuel <= limits.maxFuel)
  assert.ok(Number.isSafeInteger(maxSteps) && maxSteps >= 1 && maxSteps <= 64)
  const incarnation = sha(initial)
  const bytes = manifestBytes({ format: codec, logId, topic, initial: incarnation, quantumFuel, maxSteps, limits, refs })
  const program = casRef(await cas.put(bytes, Object.values(refs).map(ref => parseCasRef(ref)), 'public'))
  const expected = /** @satisfies {Parameters<typeof putContinuationDescriptor>[1]} */ ({ format: CONTINUATION_DESCRIPTOR_FORMAT, profile: CONTINUATION_PROFILE, program,
    maxFuel: limits.maxFuel, maxMemoryBytes: limits.maxMemoryBytes })
  const descriptor = await putContinuationDescriptor(cas, expected)
  const seed = await putLinuxState(cas, descriptor, initial)
  const pkg = await putPackageDag(cas, {
    name: 'chronolog-os/linux-step', version: '2.0.0', runtime: 'esm-quickjs',
    files: { 'index.mjs': read('kernel-step-topic.mjs').toString('utf8') },
    exports: { '.': 'index.mjs' }, builtins: ['chronolog:derive'],
  }, 'public')
  const definition = /** @satisfies {import('@chronolog/materializer').ContinuationDefinition} */ ({ format: CONTINUATION_DEFINITION_FORMAT, logId, topic, incarnation,
    revision: pkg.ref, fn: descriptor, inputs: [{ name: 'program', ref: program }], quantumWork: quantumFuel,
    clock: { epochNanoseconds: String(epochNs), nanosecondsPerWorkUnit: '1' } })
  const definitionRef = await putContinuationDefinition(cas, definition)
  const boot = /** @satisfies {import('@chronolog/materializer').ContinuationSeed} */ ({ format: CONTINUATION_SEED_FORMAT, definition: definitionRef, sequence: 0,
    stateRef: seed, status: 'runnable', authorityRef: program })
  const seedRef = await putContinuationSeed(cas, boot)
  const acceptSeed = async candidate => canonicalJson(candidate) === canonicalJson(boot)
  const runner = async (store, actual, inputs) => {
    assert.deepEqual(actual, expected, 'Unexpected Linux descriptor')
    const { predecessor, sequence, stateRef } = inputs
    assert.ok(inputs.definition === definitionRef && Number.isSafeInteger(sequence) &&
      sequence >= 1 && sequence <= maxSteps, 'Unexpected Linux cut')
    if (sequence === 1) {
      assert.ok(predecessor === seedRef && stateRef === seed, 'Unapproved Linux boot seed')
    } else {
      // The table checks request identity and independently executes step
      // predecessors. Exclude an alternate public seed at a later sequence.
      const parent = await store.get(parseCasRef(predecessor), 'public')
      assert.ok(parent && parent.bytes.length <= 32_768)
      const prior = JSON.parse(new TextDecoder().decode(parent.bytes))
      assert.ok(prior.format === CONTINUATION_STEP_FORMAT && prior.definition === definitionRef &&
        prior.sequence === sequence - 1 && prior.status === 'runnable' && prior.stateRef === stateRef,
        'Unapproved Linux predecessor')
    }
    const next = advance(await readLinuxState(store, descriptor, stateRef), sequence)
    return { format: CONTINUATION_OUTPUT_FORMAT, definition: definitionRef, predecessor, sequence,
      status: next.status, stateRef: await putLinuxState(store, descriptor, next.text), intentionsRef: null }
  }
  const continuationRunners = Object.freeze({ [descriptor]: runner })
  // Planning and verification always start at local boot with a fresh table.
  // Planning stops one edge early. Verification recomputes every claimed edge.
  async function walk(steps) {
    const sandbox = new QuickJsSandbox()
    try {
      const table = new DerivationTable({ cas, sandbox, logId, allowed: new Set([descriptor]),
        policy: { mode: 'execute' }, continuationRunners })
      const chain = await ContinuationChain.open({ cas, table, definition, seedRef, acceptSeed })
      const requests = []
      const length = steps?.length ?? maxSteps
      for (let i = 0; i < length; i++) {
        const previous = chain.frontier
        if (steps) {
          assert.equal(steps[i].predecessor, previous.stateRef, 'Discontinuous Linux step')
          assert.equal(steps[i].continuationRef, previous.ref, 'Linux invocation changed')
        } else {
          requests.push(continuationRequest(chain.definition, previous).inputs)
          if (i === length - 1) break
        }
        const next = await chain.advance({ target: i + 1, maxTransitions: 1 })
        if (steps) assert.equal(steps[i].resultRef, next.stateRef, 'Linux output changed')
        if (!steps && next.status !== 'runnable') break
      }
      return steps ? chain.frontier.stateRef : { module: pkg.ref, imports: {},
        config: { logId, seed, maxSteps, requests, derive: { descriptors: [descriptor] } } }
    } finally { sandbox.dispose() }
  }
  // `walk(steps)` answers the final state ref; `walk()` answers the binding to bind the topic with
  const verifyPrefix = async steps => {
    assert.ok(Array.isArray(steps) && steps.length > 0 && steps.length <= maxSteps)
    return /** @type {string} */ (await walk(steps))
  }
  const planBinding = async () => /** @type {{ module: string, imports: {}, config: any }} */ (await walk())
  return { descriptor, seed, continuationRunners, planBinding, verifyPrefix }
}
