// SPDX-License-Identifier: MIT
// The caller supplies one locally authenticated checkpoint and audited boot
// preparation. The log can never install a new guest or authorize a new seed.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { canonicalJson } from '@chronolog/protocol'
import { casRef, contentResourceHashes, putBlobDag, putPackageDag } from '@chronolog/records'
import {
  CONTINUATION_DESCRIPTOR_FORMAT, CONTINUATION_PROFILE, CONTINUATION_DEFINITION_FORMAT,
  CONTINUATION_OUTPUT_FORMAT, CONTINUATION_SEED_FORMAT, continuationRequest,
  putContinuationDefinition, putContinuationDescriptor, putContinuationSeed,
} from '@chronolog/materializer'
import { createAutomaticUserMachine } from './kernel-auto-host.mjs'
import { nativeSnapshotLimits } from './kernel-snapshot-admission.mjs'
import { putNativeCheckpoint, readNativeCheckpoint } from './kernel-checkpoint-cas.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const source = file => readFileSync(new URL(file, import.meta.url))

export async function installReentry(cas, prepared, { logId, topic, checkpoint, acceptedSha256, maxFuel, quantumFuel }) {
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
    topic, anchor: authorityRef, quantumFuel, maxTransitions: 1 })
  const descriptor = { format: CONTINUATION_DESCRIPTOR_FORMAT, profile: CONTINUATION_PROFILE, program, maxMemoryBytes, maxFuel }
  const fn = await putContinuationDescriptor(cas, descriptor)
  const pkg = await putPackageDag(cas, { name: 'chronolog-os/native-reentry', version: '1.0.0', runtime: 'esm-quickjs',
    files: { 'index.mjs': topicSource }, exports: { '.': 'index.mjs' }, builtins: ['chronolog:derive'] }, 'public')
  // One new incarnation starts at this accepted cut. Its nominal scheduler
  // interval is separate from the guest clock already preserved in the image.
  const definition = { format: CONTINUATION_DEFINITION_FORMAT, logId, topic, incarnation: acceptedSha256,
    revision: pkg.ref, fn, inputs: [{ name: 'anchor', ref: authorityRef }], quantumWork: quantumFuel,
    clock: { epochNanoseconds: String(boot.clock.epochNs), nanosecondsPerWorkUnit: '1' } }
  const definitionRef = await putContinuationDefinition(cas, definition)
  const seed = { format: CONTINUATION_SEED_FORMAT, definition: definitionRef, sequence: 0,
    stateRef, status: 'runnable', authorityRef }
  const seedRef = await putContinuationSeed(cas, seed)
  const request = continuationRequest(definition, { ...seed, ref: seedRef })
  const acceptedInputs = canonicalJson(request.inputs)
  const runner = async (store, actual, inputs) => {
    assert.deepEqual(actual, descriptor, 'Unexpected native execution descriptor')
    // Check the exact *locally installed* seed, including authority, before
    // traversing any page graph. A public, well-formed seed is insufficient.
    if (canonicalJson(inputs) !== acceptedInputs) throw new Error('REENTRY_UNAUTHORIZED_CUT')
    const snapshot = await readNativeCheckpoint(store, stateRef, admission)
    assert.equal(hash(snapshot), acceptedSha256)
    const guest = createAutomaticUserMachine(configuration, snapshot)
    const outcome = guest.advance({ maxFuel, quantumFuel })
    assert.equal(outcome.status, 'suspended', outcome.error ?? 'Expected a runnable native successor')
    const next = await putNativeCheckpoint(store, guest.snapshot(), admission)
    return { format: CONTINUATION_OUTPUT_FORMAT, definition: definitionRef, predecessor: seedRef,
      sequence: 1, status: 'runnable', stateRef: next.ref, intentionsRef: null }
  }
  const acceptSeed = async candidate => canonicalJson(candidate) === canonicalJson(seed)
  return { fn, request, definition, seedRef, acceptSeed, runner,
    binding: { module: pkg.ref, imports: {}, config: { derive: { descriptors: [fn] }, request } } }
}
