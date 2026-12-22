#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Positive page persistence and cold execution of a source-built native image.
import { checkpointEvidenceFiles as files, publishObservation } from '../linux-wasm/gate-evidence.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ContentAddressedStore, MemoryBytesStore, computeCasHash, parseCasRef } from '@chronolog/records'
import { prepareAutomaticUserProbe } from './kernel-auto-transform.mjs'
import { automaticUserConfiguration } from './kernel-auto-config.mjs'
import { createAutomaticUserMachine, stringifyUserProbe } from './kernel-auto-host.mjs'
import { NATIVE_CHECKPOINT_PAGE_BYTES as PAGE, putNativeCheckpoint, readNativeCheckpointWithStats } from './kernel-checkpoint-cas.mjs'

const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--work', '--binaryen', '--compiler', '--chronolog', '--fixture', '--checkpoint'].includes(flag) && value && !value.startsWith('--'))
  assert.equal(options[flag], undefined); options[flag] = value
}
assert.ok(['signal', 'exec'].includes(options['--fixture']))
for (const name of ['--work', '--binaryen', '--compiler', '--chronolog', '--checkpoint']) assert.ok(options[name])
const work = resolve(options['--work']), compilerRoot = resolve(options['--chronolog'])
const exec = options['--fixture'] === 'exec', name = exec ? 'exec-reentry' : 'signal-reentry'
const resultFile = join(work, `${name}-checkpoint-pages-result.json`)
await Promise.all([rm(resultFile, { force: true }), rm(join(work, name + '-reducer-result.json'), { force: true })])
const hash = value => createHash('sha256').update(value).digest('hex')
const implementation = Object.fromEntries(await Promise.all(files.map(async file => [file, hash(await readFile(new URL(file, import.meta.url)))])))
const preparedManifestSha256 = hash(await readFile(join(work, 'kernel-auto-programs.json')))
const prepared = await prepareAutomaticUserProbe(work, options['--binaryen'], options['--compiler'], { fixture: name, cacheOnly: true })
const meterPath = join(compilerRoot, 'tools/prototypes/continuation-work.mjs')
const { createContinuationWorkMeter } = await import(pathToFileURL(meterPath).href)
const execution = { createMeter: createContinuationWorkMeter, implementationSha256: hash(await readFile(meterPath)),
  policy: { fuelPolicy: 'per-transition', maxFuel: 1_000_000_000, taskSliceFuel: 50_000, maxCounterBytes: 32, maxTasks: 128 },
  preemptExport: 'interrupt_user', userInterruptABI: { runningCpuOffset: 16, execCountOffset: 32, inUserContextOffset: 36 },
  userReentry: exec ? 'signals-exec/v1' : 'signals/v1',
  userWorkFrontiers: exec ? [...Array.from({ length: 30 }, (_value, index) => (index + 1) * 50_000),
    1_800_000, 2_400_000, 3_200_000, 4_000_000, 5_000_000]
    : [50_000, 100_000, 150_000, 200_000, 250_000, 300_000, 400_000, 500_000, 650_000, 800_000, 1_000_000] }
const configuration = await automaticUserConfiguration(prepared, work, execution,
  { bootTaskAddress: null, guestSliceFuel: execution.policy.taskSliceFuel, panicOnWarn: true })
const source = await readFile(resolve(options['--checkpoint']), 'utf8')
// First establish the expected identity with the actual qualified adapter. A
// supplied manifest is never allowed to select a different machine binding.
/** @type {ReturnType<typeof createAutomaticUserMachine> | null} */
let machine = createAutomaticUserMachine(configuration, source)
assert.equal(machine.snapshot(), source)
const observed = machine.summary()
const inventory = { tasks: observed.tasks.length, memories: observed.memories.length,
  maximumNestedSignalFrames: Math.max(0, ...observed.tasks.map(task =>
    task.frames.filter(frame => frame.descriptor.kind === 'signal-handler').length)),
  replacements: observed.tasks.filter(task => task.replacement !== null && task.replacement !== undefined)
    .map(task => ({ taskId: task.id, user: task.user, replacement: task.replacement })) }
if (exec) {
  assert.equal(inventory.replacements.length, 1, 'Expected one live pending executable replacement')
  const { user, replacement } = inventory.replacements[0]
  assert.equal(user.program, 'user'); assert.equal(replacement.program, 'replacement')
  assert.notEqual(user.imageId, replacement.imageId); assert.notEqual(user.memoryId, replacement.memoryId)
  assert.notEqual(prepared.programs.user.hash, prepared.programs.replacement.hash)
} else assert.ok(inventory.maximumNestedSignalFrames >= 2, 'Expected two live nested signal handlers')
const binding = source.match(/"binding":"([0-9a-f]{64})"/u)?.[1]
assert.ok(binding)
const admission = { ...configuration, format: 'chronolog-native-scheduled-machine-probe/v1', binding }
const store = new MemoryBytesStore(), cas = new ContentAddressedStore({ store })

/** @template T @param {T} value @returns {NonNullable<T>} */
function present(value) { assert.ok(value !== null && value !== undefined, 'a stored node is missing'); return value }

// Use whole-region decoding and one independent hash per logical page as the
// oracle for chunked capture, including duplicate pages and partial tails.
async function compareFullScan(saved, snapshot) {
  const metadata = async ref => JSON.parse(new TextDecoder().decode(present(await cas.get(parseCasRef(ref), 'public')).bytes))
  const manifest = await metadata(saved.ref)
  const state = JSON.parse(snapshot), unique = new Set()
  const zeroHash = computeCasHash(new Uint8Array(PAGE))
  let pages = 0, bytes = 0, zeroPages = 0
  for (const { path, ref } of manifest.regions) {
    const descriptor = await metadata(ref)
    const image = Buffer.from(path.reduce((owner, key) => owner[key], state), 'base64')
    assert.equal(descriptor.bytes, image.length)
    assert.equal(descriptor.pages.length, Math.ceil(image.length / PAGE))
    for (let at = 0; at < image.length; at += PAGE) {
      const expected = computeCasHash(image.subarray(at, at + PAGE))
      assert.equal(parseCasRef(descriptor.pages[at / PAGE]), expected)
      if (expected === zeroHash) zeroPages++
      unique.add(expected); pages++
    }
    bytes += image.length
  }
  assert.equal(saved.imageBytes, bytes)
  assert.equal(saved.imagePageLookups, unique.size)
  assert.ok(saved.maxImageChunkBytes <= 3 * PAGE)
  assert.equal(saved.imagePageHashBytes, bytes - Math.max(0, zeroPages - 1) * PAGE)
  return { pages, bytes, zeroPages, uniquePages: unique.size }
}

async function coldRead(saved, fullScan) {
  const { snapshot, stats } = await readNativeCheckpointWithStats(new ContentAddressedStore({ store }), saved.ref, admission)
  assert.equal(stats.imagePageReads + stats.imagePageHits, fullScan.pages)
  assert.ok(stats.imagePageBytesRead < fullScan.bytes)
  assert.ok(stats.maxImageChunkBytes <= 3 * PAGE)
  return { snapshot, stats }
}

const predecessor = await putNativeCheckpoint(cas, source, admission)
const before = await compareFullScan(predecessor, source)
const repeated = await putNativeCheckpoint(cas, source, admission)
assert.equal(repeated.ref, predecessor.ref); assert.equal(repeated.nodesWritten, 0)
const { snapshot: restored, stats: predecessorRead } = await coldRead(predecessor, before)
assert.equal(restored, source)
const request = { maxFuel: execution.policy.maxFuel, quantumFuel: 3072 }
const expected = machine.advance(request)
assert.equal(expected.status, 'suspended', expected.error)
/** @type {string | null} */
let successor = machine.snapshot()
const successorHash = hash(successor)
const persistedSuccessor = await putNativeCheckpoint(cas, successor, admission)
const after = await compareFullScan(persistedSuccessor, successor)
machine = null; successor = null; global.gc?.()
machine = createAutomaticUserMachine(configuration, restored)
assert.equal(machine.snapshot(), source)
assert.deepEqual(machine.advance(request), expected)
assert.equal(hash(machine.snapshot()), successorHash)
const { snapshot: freshSuccessor, stats: successorRead } = await coldRead(persistedSuccessor, after)
assert.equal(hash(freshSuccessor), successorHash)
const reachable = await cas.reachable([parseCasRef(predecessor.ref), parseCasRef(persistedSuccessor.ref)])
let payloadBytes = 0
for (const ref of reachable) payloadBytes += present(await cas.get(ref, 'public')).bytes.length
for (const [file, expectedHash] of Object.entries(implementation)) assert.equal(hash(await readFile(new URL(file, import.meta.url))), expectedHash,
  `Implementation changed during positive page qualification: ${file}`)
assert.equal(hash(await readFile(join(work, 'kernel-auto-programs.json'))), preparedManifestSha256,
  'Prepared manifest changed during positive page qualification')
assert.equal(hash(await readFile(meterPath)), execution.implementationSha256,
  'Work meter changed during positive page qualification')
const result = { format: 'chronolog-native-checkpoint-pages-result/v1', status: 'passed', fixture: name,
  implementation, programs: Object.fromEntries(Object.entries(prepared.programs).map(([name, program]) => [name, program.hash])),
  preparedManifestSha256,
  workMeterSha256: execution.implementationSha256, nodeVersion: process.version,
  checkpoint: basename(resolve(options['--checkpoint'])), request, inventory,
  binding, snapshotBytes: Buffer.byteLength(source, 'utf8'), snapshotSha256: hash(source), successorSha256: successorHash,
  predecessor, successor: persistedSuccessor, repeatedWrites: repeated.nodesWritten,
  fullScan: { predecessor: before, successor: after }, hydration: { predecessor: predecessorRead, successor: successorRead },
  retainedGraph: { nodes: reachable.size, payloadBytes },
  checks: { exactCanonicalRoundTrip: true, exactColdSuccessor: true, predecessorUnchanged: true,
    unchangedPagesReused: true, completeGraphLinks: true, fullImageScan: true, dirtyPageCapture: false,
    independentAncestryClaim: false, savedKernelFaultControlsRun: false } }
await publishObservation(resultFile, stringifyUserProbe(result, 2) + '\n')
process.stdout.write(stringifyUserProbe(result, 2) + '\n')
