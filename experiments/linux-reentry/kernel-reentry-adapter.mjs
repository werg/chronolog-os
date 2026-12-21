// SPDX-License-Identifier: MIT
// The caller supplies one locally authenticated checkpoint and audited boot
// preparation. The log can never install a new guest or authorize a new seed.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { bindLogEffects } from '@chronolog/peer-session/effects'
import { canonicalJson } from '@chronolog/protocol'
import { casRef, contentResourceHashes, parseCasRef, putBlobDag, putPackageDag } from '@chronolog/records'
import {
  CONTINUATION_DESCRIPTOR_FORMAT, CONTINUATION_PROFILE, CONTINUATION_DEFINITION_FORMAT,
  CONTINUATION_OUTPUT_FORMAT, CONTINUATION_SEED_FORMAT, CONTINUATION_STEP_FORMAT, ContinuationChain, continuationRequest,
  putContinuationDefinition, putContinuationDescriptor, putContinuationSeed,
} from '@chronolog/materializer'
import { createAutomaticUserMachine } from './kernel-auto-host.mjs'
import { nativeSnapshotLimits } from './kernel-snapshot-admission.mjs'
import { putNativeCheckpoint, readNativeCheckpoint } from './kernel-checkpoint-cas.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const source = file => readFileSync(new URL(file, import.meta.url))

// Bound both the binding's list of requests and the number of guest executions
// one signed operation may require. A single interval remains the default.
export const MAX_REENTRY_TRANSITIONS = 8

/**
 * @typedef {object} InstallReentryOptions
 * @property {any} [logId]
 * @property {any} [topic]
 * @property {any} [checkpoint]
 * @property {any} [acceptedSha256]
 * @property {any} [maxFuel]
 * @property {any} [quantumFuel]
 * @property {number} [maxTransitions]
 * @property {boolean} [notifyCompletion]
 */
export async function installReentry(cas, prepared, /** @type {InstallReentryOptions} */ {
  logId, topic, checkpoint, acceptedSha256, maxFuel, quantumFuel, maxTransitions = 1, notifyCompletion = false,
}) {
  assert.equal(typeof notifyCompletion, 'boolean')
  assert.ok(Number.isSafeInteger(maxTransitions) && maxTransitions >= 1 && maxTransitions <= MAX_REENTRY_TRANSITIONS,
    'Invalid reentry transition limit')
  assert.equal(hash(checkpoint), acceptedSha256, 'Unaccepted native checkpoint')
  assert.ok(Number.isSafeInteger(maxFuel) && maxFuel > 0)
  assert.ok(Number.isSafeInteger(quantumFuel) && quantumFuel > 0 && quantumFuel <= maxFuel)
  // Capture the complete local policy synchronously before installing any
  // public content. Recompile from the exact bytes we hash and publish.
  const { programs, boot } = structuredClone({ programs: prepared.programs, boot: prepared.boot })
  const configuration = { programs, boot }
  if (prepared.execution) {
    const { createMeter, ...execution } = prepared.execution
    configuration.execution = { ...structuredClone(execution), createMeter }
    assert.equal(execution.policy.fuelPolicy, 'per-transition')
    assert.equal(execution.policy.maxFuel, maxFuel)
  }
  for (const program of Object.values(programs)) {
    assert.equal(hash(program.bytes), program.hash)
    program.module = new WebAssembly.Module(program.bytes)
  }
  // The adapter recomputes the complete binding from the local configuration
  // and checks it before restoration. Never infer a trusted ABI from CAS.
  const machine = createAutomaticUserMachine(configuration, checkpoint)
  assert.equal(hash(machine.snapshot()), acceptedSha256, 'Restoration changed the accepted checkpoint')
  const header = /^\{"format":"([^"]+)","binding":"([0-9a-f]{64})"/u.exec(checkpoint)
  assert.ok(header)
  const admission = { ...configuration, format: header[1], binding: header[2] }
  const { maximumImageBytes, maximumControlBytes, maximumStagingBytes } = nativeSnapshotLimits(configuration.execution)
  const maxMemoryBytes = maximumImageBytes + maximumControlBytes + maximumStagingBytes
  const assets = {
    ...Object.fromEntries(Object.entries(programs).map(([name, program]) => [name, program.bytes])),
    deviceTree: boot.deviceTree, initcpio: boot.initcpio, initramfs: boot.initramfs,
    adapter: source('kernel-reentry-adapter.mjs'), host: source('kernel-auto-host.mjs'),
    admission: source('kernel-snapshot-admission.mjs'), pages: source('kernel-checkpoint-cas.mjs'),
  }
  const topicSource = source('kernel-reentry-topic.mjs').toString('utf8')
  const put = async value => casRef(await cas.put(Buffer.from(canonicalJson(value)), contentResourceHashes([value]), 'public'))
  const refs = {}
  for (const [name, bytes] of Object.entries(assets)) refs[name] = casRef((await putBlobDag(cas, bytes, 'public')).hash)
  const stateRef = (await putNativeCheckpoint(cas, checkpoint, admission)).ref
  const authorityRef = await put({ format: 'chronolog-native-reentry-anchor/v1', acceptedSha256, stateRef })
  // Registrations are keyed only by descriptor. Two accepted cuts of the same
  // machine must not overwrite one another's local implementation.
  const program = await put({ format: 'chronolog-native-reentry-program/v1', binding: admission.binding, refs,
    logId, topic, anchor: authorityRef, quantumFuel, maxTransitions, notifyCompletion })
  const descriptor = /** @satisfies {Parameters<typeof putContinuationDescriptor>[1]} */ ({ format: CONTINUATION_DESCRIPTOR_FORMAT, profile: CONTINUATION_PROFILE, program, maxMemoryBytes, maxFuel })
  const fn = await putContinuationDescriptor(cas, descriptor)
  const pkg = await putPackageDag(cas, { name: 'chronolog-os/native-reentry', version: '1.0.0', runtime: 'esm-quickjs',
    files: { 'index.mjs': topicSource }, exports: { '.': 'index.mjs' }, builtins: ['chronolog:derive'] }, 'public')
  // One new incarnation starts at this accepted cut. Its nominal scheduler
  // interval is separate from the guest clock already preserved in the image.
  const definition = /** @satisfies {import('@chronolog/materializer').ContinuationDefinition} */ ({ format: CONTINUATION_DEFINITION_FORMAT, logId, topic, incarnation: acceptedSha256,
    revision: pkg.ref, fn, inputs: [{ name: 'anchor', ref: authorityRef }], quantumWork: quantumFuel,
    clock: { epochNanoseconds: String(boot.clock.epochNs), nanosecondsPerWorkUnit: '1' } })
  const definitionRef = await putContinuationDefinition(cas, definition)
  const seed = /** @satisfies {import('@chronolog/materializer').ContinuationSeed} */ ({ format: CONTINUATION_SEED_FORMAT, definition: definitionRef, sequence: 0,
    stateRef, status: 'runnable', authorityRef })
  const seedRef = await putContinuationSeed(cas, seed)
  const request = /** @type {{ fn: string, inputs: any, context: any, reads?: boolean }} */ (continuationRequest(definition, { ...seed, ref: seedRef }))
  const acceptedInputs = canonicalJson(request.inputs)
  const runner = async (store, actual, inputs) => {
    assert.deepEqual(actual, descriptor, 'Unexpected native execution descriptor')
    // Check the exact *locally installed* seed, including authority, before
    // traversing any page graph. A public, well-formed seed is insufficient.
    const { predecessor, sequence, stateRef: priorRef } = inputs
    if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > maxTransitions ||
        inputs.definition !== definitionRef) throw new Error('REENTRY_UNAUTHORIZED_CUT')
    if (sequence === 1) {
      if (canonicalJson(inputs) !== acceptedInputs) throw new Error('REENTRY_UNAUTHORIZED_CUT')
    } else {
      // DerivationTable requires a locally executed predecessor for steps.
      // A seed may start at *any* sequence, so exclude alternate seeds here
      // even when they point to the exact same public machine bytes.
      const node = await store.get(parseCasRef(predecessor), 'public')
      if (!node || node.bytes.length > 32_768) throw new Error('REENTRY_UNAUTHORIZED_CUT')
      const parent = JSON.parse(new TextDecoder().decode(node.bytes))
      if (parent.format !== CONTINUATION_STEP_FORMAT || parent.definition !== definitionRef ||
          parent.sequence !== sequence - 1 || parent.stateRef !== priorRef || parent.status !== 'runnable' ||
          canonicalJson(continuationRequest(definition, { ...parent, ref: predecessor }).inputs) !== canonicalJson(inputs)) {
        throw new Error('REENTRY_UNAUTHORIZED_CUT')
      }
    }
    const snapshot = await readNativeCheckpoint(store, priorRef, admission)
    if (sequence === 1) assert.equal(hash(snapshot), acceptedSha256)
    const guest = createAutomaticUserMachine(configuration, snapshot)
    const outcome = guest.advance({ maxFuel, quantumFuel })
    assert.ok(outcome.status === 'suspended' || outcome.status === 'terminated',
      outcome.error ?? 'Missing native successor')
    const next = await putNativeCheckpoint(store, guest.snapshot(), admission)
    return { format: CONTINUATION_OUTPUT_FORMAT, definition: definitionRef, predecessor,
      sequence, status: outcome.status === 'terminated' ? 'terminated' : 'runnable',
      stateRef: next.ref, intentionsRef: null }
  }
  const acceptSeed = async candidate => canonicalJson(candidate) === canonicalJson(seed)
  return { fn, request, definition: structuredClone(definition), seedRef, acceptSeed, runner, maxTransitions,
    binding: { module: pkg.ref, imports: {}, config: { derive: { descriptors: [fn] },
      logId, topic, maxTransitions, notifyCompletion, requests: [request.inputs] } } }
}

// Discover the permitted work from a local seed without authoring any facts.
// Only the binding owner fixes the request list. A writer cannot supply a
// guest, page graph, predecessor from another fork, or different clock cut.
export async function planReentry(installed, table, signal) {
  const { definition, seedRef, acceptSeed, maxTransitions } = installed
  const binding = structuredClone(installed.binding)
  signal?.throwIfAborted()
  assert.ok(Number.isSafeInteger(maxTransitions) && maxTransitions >= 1 && maxTransitions <= MAX_REENTRY_TRANSITIONS &&
    maxTransitions === binding.config.maxTransitions)
  const chain = await ContinuationChain.open({ cas: table.cas, table, definition, seedRef, acceptSeed })
  const requests = []
  for (let sequence = 1; sequence <= maxTransitions; sequence++) {
    signal?.throwIfAborted()
    requests.push(continuationRequest(chain.definition, chain.frontier).inputs)
    if (sequence < maxTransitions) {
      const step = await chain.advance({ target: sequence, maxTransitions: 1, signal })
      if (step.status === 'terminated') break
    }
  }
  return { ...binding, config: { ...binding.config, requests } }
}

/** Opt in to an administrator-released receipt for one completed prefix. */
export async function bindReentryReceipts(app, binding, /** @type {{ domain?: any, destinations?: any }} */ { domain, destinations }) {
  const { logId, topic, notifyCompletion, maxTransitions, requests } = binding.config
  assert.ok(notifyCompletion && logId === app.logId && requests.length >= 1 && requests.length <= maxTransitions,
    'Receipts require a locally enabled binding on the original log')
  assert.ok(Array.isArray(destinations) && destinations.length > 0)
  const definition = requests[0].definition
  const allowed = [...destinations]
  const projection = topic + '/receipts'
  const module = casRef(await app.cas.put(source('kernel-reentry-receipt.mjs'), [], 'public'))
  const bound = await app.session.bindTopic({ domain, topic: projection, module,
    config: { logId, topic, maxTransitions, definition } })
  assert.equal(bound.ok, true, JSON.stringify(bound))
  await app.sync()
  await bindLogEffects(app, { format: 'chronolog-effect-program/v1',
    source: { topic: projection, query: 'intention' }, capability: 'administrator', destinations: allowed })
  await app.sync()
}
