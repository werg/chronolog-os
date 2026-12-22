#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Source-built qualification of the signed resumption at the two hardest cuts.
import { checkpointEvidenceFiles, checkPageEvidence, publishObservation } from '../linux-wasm/gate-evidence.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { prepareAutomaticUserProbe } from './kernel-auto-transform.mjs'
import { automaticUserConfiguration } from './kernel-auto-config.mjs'
import { createAutomaticUserMachine } from './kernel-auto-host.mjs'
import { proveSignedReentry } from './kernel-reentry-proof.mjs'

const { values } = parseArgs({ options: {
  work: { type: 'string' }, binaryen: { type: 'string' }, compiler: { type: 'string' },
  chronolog: { type: 'string' }, fixture: { type: 'string' }, checkpoint: { type: 'string' },
} })
assert.ok(values.fixture && ['signal', 'exec'].includes(values.fixture))
assert.ok(values.work && values.binaryen && values.compiler && values.chronolog && values.checkpoint,
  '--work, --binaryen, --compiler, --chronolog and --checkpoint are required')
const exec = values.fixture === 'exec', name = values.fixture + '-reentry'
const label = exec ? 'installedImage' : 'nestedSignals'
const work = resolve(values.work), compiler = resolve(values.chronolog)
const resultPath = join(work, name + '-reducer-result.json')
await rm(resultPath, { force: true })
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const meterPath = join(compiler, 'tools/prototypes/continuation-work.mjs')
assert.equal(resolve(values.checkpoint), join(work, name + '-' + label + '-checkpoint.json'))
assert.equal(resolve(values.compiler), join(compiler, 'tools/prototypes/compile-native-wasm-continuation.ts'))
assert.equal(resolve(values.binaryen), join(compiler, 'node_modules/binaryen/index.js'))
const paths = [...checkpointEvidenceFiles, 'kernel-reentry-reducer.mjs', 'kernel-reentry-proof.mjs',
  'kernel-reentry-adapter.mjs', 'kernel-reentry-topic.mjs', 'kernel-reentry-receipt.mjs']
const fingerprints = async () => Object.fromEntries(await Promise.all(paths.map(async path =>
  [path, hash(await readFile(new URL(path, import.meta.url)))])))
const implementation = await fingerprints()
const provenance = JSON.parse(await readFile(join(work, 'kernel-auto-compiler-provenance-result.json'), 'utf8'))
assert.equal(provenance.revision, '4010cb80952972a1b02feabf90fd71a01c7b8d2c')
assert.equal(provenance.cleanGitStatus, true)
const prepared = await prepareAutomaticUserProbe(work, values.binaryen, values.compiler, { fixture: name, cacheOnly: true })
const preparedProgramsSha256 = hash(JSON.stringify(prepared.manifest.programs))
assert.equal(preparedProgramsSha256, exec
  ? 'da1d8bfed951e907a0d7650987ba27bc5dc5ea56487ef987bb7a2e0d5d585b2a'
  : 'c35e3aba11dfd24be529c4aa2c51971c18e05015783ce2e6b7e0a11def30097c')
const implementationSha256 = hash(await readFile(meterPath))
assert.equal(implementationSha256, 'c639c41da2207a7ff6132acc1fc716467e1dadd7250c305140ca61929717691f')
const { createContinuationWorkMeter } = await import(pathToFileURL(meterPath).href)
const maxFuel = 1_000_000_000, quantumFuel = 3072
const execution = { createMeter: createContinuationWorkMeter, implementationSha256,
  policy: { fuelPolicy: 'per-transition', maxFuel, taskSliceFuel: 50_000, maxCounterBytes: 32, maxTasks: 128 },
  preemptExport: 'interrupt_user', userInterruptABI: { runningCpuOffset: 16, execCountOffset: 32, inUserContextOffset: 36 },
  userReentry: exec ? 'signals-exec/v1' : 'signals/v1',
  userWorkFrontiers: exec ? [...Array.from({ length: 30 }, (_, index) => (index + 1) * 50_000),
    1_800_000, 2_400_000, 3_200_000, 4_000_000, 5_000_000]
    : [50_000, 100_000, 150_000, 200_000, 250_000, 300_000, 400_000, 500_000, 650_000, 800_000, 1_000_000] }
const config = await automaticUserConfiguration(prepared, work, execution,
  { bootTaskAddress: null, guestSliceFuel: execution.policy.taskSliceFuel, panicOnWarn: true })

// Recompute the anchor from local boot, independently of the saved checkpoint,
// page manifest, signed claim and their alleged digests. Follow the same paid
// poll schedule as the conformance gate, without loading any of its snapshots.
function replayFromBoot() {
  const machine = createAutomaticUserMachine(config)
  const advance = allowance => {
    const result = machine.advance({ maxFuel, quantumFuel: allowance })
    assert.equal(result.status, 'suspended', result.error)
    return result
  }
  // Locate the first actual nested callback from the running machine. A
  // checkpoint or its author cannot choose which frontier we accept.
  let nested = false
  for (let index = 0; index < execution.userWorkFrontiers.length; index++) {
    assert.equal(advance(900_000_000).frontier?.index, index)
    if (machine.summary().tasks.some(t => t.frames.filter(f => f.descriptor.kind === 'signal-handler').length === 2)) {
      nested = true
      break
    }
  }
  assert.ok(nested, 'Missing nested signal handlers')
  if (exec) {
    advance(32_768)
    let installed = false
    for (let count = 0; count < 4096; count++) {
      const { tasks, activeInvocation } = machine.summary()
      const task = tasks.find(item => item.id === activeInvocation?.taskId)
      if (task?.replacement) {
        assert.equal(task.user.program, 'user')
        assert.equal(task.replacement.program, 'replacement')
        installed = true
        break
      }
      advance(task?.pendingImage ? 1 : 4096)
    }
    assert.ok(installed, 'Missed the pending exec installation')
  }
  const acceptedSha256 = hash(machine.snapshot())
  const retainedDigests = []
  for (let index = 0; index < 2; index++) {
    advance(quantumFuel)
    retainedDigests.push(hash(machine.snapshot()))
  }
  return { acceptedSha256, retainedDigests }
}
const { acceptedSha256, retainedDigests } = replayFromBoot()
const [successorSha256] = retainedDigests
global.gc?.()
const checkpoint = await readFile(values.checkpoint, 'utf8')
const pages = JSON.parse(await readFile(join(work, name + '-checkpoint-pages-result.json'), 'utf8'))
assert.equal(pages.format, 'chronolog-native-checkpoint-pages-result/v1')
assert.equal(pages.status, 'passed')
assert.equal(pages.fixture, name)
assert.equal(pages.checkpoint, name + '-' + label + '-checkpoint.json')
assert.equal(pages.nodeVersion, process.version)
// Refuse evidence from a different preparation, adapter or vendored runtime.
// Check the current run, since changing admission changes both image digests.
assert.equal(pages.workMeterSha256, implementationSha256)
assert.equal(pages.preparedManifestSha256, hash(await readFile(join(work, 'kernel-auto-programs.json'))))
checkPageEvidence(pages.implementation, implementation)
assert.deepEqual(pages.request, { maxFuel, quantumFuel })
assert.equal(hash(checkpoint), acceptedSha256)
assert.equal(pages.snapshotSha256, acceptedSha256)
assert.equal(pages.successorSha256, successorSha256)
const signed = await proveSignedReentry(config, { checkpoint, acceptedSha256, maxFuel, quantumFuel,
  maxTransitions: retainedDigests.length }, pages.successor.ref, retainedDigests)
assert.equal(signed.stateRef, pages.predecessor.ref)
assert.deepEqual(await fingerprints(), implementation)
assert.equal(hash(await readFile(meterPath)), implementationSha256)
const result = { format: 'chronolog-native-reentry-reducer-result/v2', fixture: name, label, implementation,
  compilerRevision: provenance.revision, preparedProgramsSha256, workMeterSha256: implementationSha256, maxFuel, quantumFuel,
  acceptedSha256, firstSuccessorSha256: successorSha256, retainedDigests, signed, status: 'passed' }
await publishObservation(resultPath, JSON.stringify(result, null, 2) + '\n')
console.log(result)
