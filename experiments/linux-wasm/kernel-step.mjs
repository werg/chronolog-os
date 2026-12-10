// SPDX-License-Identifier: MIT
// Exact opt-in bridge from Chronolog's standard derivation evaluator to one
// audited, source-built native kernel. No code is loaded from a received image.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { casRef, parseCasRef, putBlobDag, putDerivationNode, putPackageDag } from '@chronolog/records'
import {
  WASM_LINUX_STEP_DESCRIPTOR_FORMAT, WASM_LINUX_STEP_PROFILE as profile, putWasmLinuxStepDescriptor,
  evaluateDerivation, seedStandardPackages,
} from '@chronolog/materializer'
import { createAutomaticUserMachine, stringifyUserProbe } from './kernel-auto-host.mjs'
import { putLinuxState, readLinuxState } from './kernel-step-state.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => readFileSync(new URL(file, import.meta.url))
const manifestBytes = value => Buffer.from(stringifyUserProbe(value))
const codec = 'chronolog-linux-step-program/v1'
const maxMemoryBytes = (64 + 160) * 1024 * 1024

/** Install from a trusted local preparation; the descriptor commits to every
 * executable byte and to one quantum. The runner never selects a wildcard. */
export async function installLinuxStep(cas, prepared, { quantumFuel, maxSteps }) {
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
  // Initial state binds program specs, host ABI and clock, boot placement,
  // metering implementation, control capacity and semantic user-work frontiers.
  const bytes = manifestBytes({ format: codec, initial: sha(initial), quantumFuel, maxSteps, limits, refs })
  const program = casRef(await cas.put(bytes, Object.values(refs).map(ref => parseCasRef(ref)), 'public'))
  const descriptor = await putWasmLinuxStepDescriptor(cas, {
    format: WASM_LINUX_STEP_DESCRIPTOR_FORMAT, profile, program, ...limits,
  }, 'public')
  const seed = await putLinuxState(cas, descriptor, initial)
  const runner = async (drv, inputs, store, partition) => {
    assert.equal(partition, 'public')
    assert.equal(drv.profile, profile)
    assert.equal(drv.fn, descriptor)
    assert.equal(drv.verifiable, true)
    assert.deepEqual(Object.keys(drv.params), [])
    assert.deepEqual(drv.limits, limits)
    assert.deepEqual(drv.inputs, [{ name: 'state', ref: inputs.state }])
    const { text, sha256 } = await readLinuxState(store, descriptor, inputs.state)
    const machine = createAutomaticUserMachine(configuration, text, sha256)
    const before = machine.summary()
    assert.equal(before.termination, null, 'Linux machine already halted')
    assert.ok(before.machineStats.transitions < maxSteps, 'Linux prefix limit')
    const outcome = machine.advance({ maxFuel, quantumFuel })
    if (outcome.status === 'failed') throw new Error('Linux step failed: ' + outcome.error)
    return putLinuxState(store, descriptor, machine.snapshot())
  }
  const spec = previous => ({
    format: 'chronolog-drv/v2', profile, fn: descriptor,
    inputs: [{ name: 'state', ref: previous }], params: {}, limits, verifiable: true,
  })
  const linuxStepRunners = Object.freeze({ [descriptor]: runner })
  // The input state cannot prove its own history. A finite prefix starts at
  // our locally reconstructed boot seed and recomputes every claimed edge.
  async function verifyPrefix(store, steps) {
    assert.ok(Array.isArray(steps) && steps.length > 0 && steps.length <= maxSteps)
    let previous = seed
    for (const step of steps) {
      assert.equal(step.predecessor, previous, 'Discontinuous Linux step')
      const drv = await putDerivationNode(store, spec(previous), 'public')
      assert.equal(step.derivationRef, drv.ref, 'Linux invocation changed')
      const result = await evaluateDerivation({ cas: store, drvRefOrHash: drv.ref, partition: 'public',
        runners: { [profile]: linuxStepRunners }, skipMemo: true })
      assert.equal(step.resultRef, result.outputRef, 'Linux output changed')
      previous = result.outputRef
    }
    return previous
  }
  const topicModule = await putPackageDag(cas, {
    name: 'chronolog-os/linux-step', version: '1.0.0', runtime: 'esm-quickjs',
    files: { 'index.mjs': read('kernel-step-topic.mjs').toString('utf8') },
    exports: { '.': 'index.mjs' }, builtins: ['chronolog:derive'],
  }, 'public')
  const binding = { module: topicModule.ref, imports: await seedStandardPackages(cas),
    config: { seed, maxSteps, derive: { descriptors: [descriptor] } } }
  return { descriptor, seed, binding, linuxStepRunners, verifyPrefix }
}
