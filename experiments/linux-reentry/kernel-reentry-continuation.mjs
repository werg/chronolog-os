#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Positive source-built conformance of nested signal and executable reentry.
import { publishObservation, runGate } from '../linux-wasm/gate-evidence.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { prepareAutomaticUserProbe } from './kernel-auto-transform.mjs'
import { automaticUserConfiguration } from './kernel-auto-config.mjs'
import { createAutomaticUserMachine, parseUserProbe, stringifyUserProbe } from './kernel-auto-host.mjs'
import { qualifyUserWorkFrontiers } from './kernel-frontier-regression.mjs'

const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--work', '--binaryen', '--compiler', '--chronolog', '--fixture', '--child'].includes(flag) && value && !value.startsWith('--'),
    'Usage: node kernel-reentry-continuation.mjs --fixture signal|exec --work PATH --binaryen PATH --compiler PATH --chronolog PATH')
  assert.equal(options[flag], undefined); options[flag] = value
}
assert.ok(['signal', 'exec'].includes(options['--fixture']))
for (const name of ['--work', '--binaryen', '--compiler', '--chronolog']) assert.ok(options[name])
const exec = options['--fixture'] === 'exec', name = exec ? 'exec-reentry' : 'signal-reentry'
const work = resolve(options['--work']), compilerRoot = resolve(options['--chronolog'])
const resultPath = join(work, `${name}-continuation-result.json`)
// A failed new run invalidates the downstream evidence from the previous run.
await Promise.all([resultPath, join(work, name + '-checkpoint-pages-result.json'), join(work, name + '-reducer-result.json')]
  .map(path => rm(path, { force: true })))
if (options['--child'] === undefined) {
  process.exit(await runGate([...process.execArgv.filter(flag => flag !== '--expose-gc'), '--expose-gc',
    fileURLToPath(import.meta.url), ...process.argv.slice(2), '--child', 'true'], 1_800_000))
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const compilerRevision = '4010cb80952972a1b02feabf90fd71a01c7b8d2c'
// The prepared cache is a build optimization, never a source of accepted
// program hashes, global inventories, import names or resource policies.
const preparedProgramsSha256 = exec
  ? 'da1d8bfed951e907a0d7650987ba27bc5dc5ea56487ef987bb7a2e0d5d585b2a'
  : 'c35e3aba11dfd24be529c4aa2c51971c18e05015783ce2e6b7e0a11def30097c'
const meterPath = join(compilerRoot, 'tools/prototypes/continuation-work.mjs')
const owned = ['../linux-wasm/gate-evidence.mjs', 'kernel-reentry-continuation.mjs', 'kernel-auto-host.mjs', 'kernel-auto-config.mjs',
  'kernel-auto-transform.mjs', 'kernel-signal-reentry-binding.mjs', 'kernel-exec-reentry-binding.mjs',
  'kernel-snapshot-admission.mjs', 'kernel-frontier-regression.mjs', 'compiler-provenance.mjs']
const implementation = Object.fromEntries(await Promise.all(owned.map(async path => [path, hash(await readFile(new URL(path, import.meta.url)))])))
const assertUnchanged = async () => {
  for (const [path, expected] of Object.entries(implementation)) assert.equal(hash(await readFile(new URL(path, import.meta.url))), expected,
    `Loaded native implementation changed: ${path}; rerun the gate`)
}
let machine, phase = 'preparation', maximumSuccessfulTransitionFuel = 0, coldSuccessors = 0
const seeds = {}
const release = () => { machine = null; global.gc?.() }
const save = async label => {
  const text = machine.snapshot(), path = join(work, `${name}-${label}-checkpoint.json`)
  await publishObservation(path, text)
  seeds[label] = { path, sha256: hash(text) }
  return text
}
const load = async label => {
  const text = await readFile(seeds[label].path, 'utf8')
  assert.equal(hash(text), seeds[label].sha256, `Saved checkpoint changed: ${label}`)
  return text
}
const advance = (configuration, allowance) => {
  const outcome = machine.advance({ maxFuel: configuration.execution.policy.maxFuel, quantumFuel: allowance })
  assert.equal(outcome.status, 'suspended', outcome.error ?? 'The main process must remain runnable')
  maximumSuccessfulTransitionFuel = Math.max(maximumSuccessfulTransitionFuel, outcome.usage.fuelUsed)
  return outcome
}
const cold = async (configuration, label, allowance) => {
  await save(label)
  const retained = advance(configuration, allowance), successor = hash(machine.snapshot())
  release()
  machine = createAutomaticUserMachine(configuration, await load(label))
  assert.equal(hash(machine.snapshot()), seeds[label].sha256, 'A cold executor changed the predecessor')
  const resumed = advance(configuration, allowance)
  assert.deepEqual(resumed, retained, 'Cold execution changed the transition outcome')
  assert.equal(hash(machine.snapshot()), successor, 'Cold execution changed the complete successor')
  Object.assign(seeds[label], { quantumFuel: allowance, successorSha256: successor })
  coldSuccessors++
  return resumed
}
try {
  const buildBytes = await readFile(join(work, `${name}-fixture-result.json`)), build = JSON.parse(buildBytes.toString('utf8'))
  assert.equal(build.format, `chronolog-linux-${name}-fixture/v1`)
  const provenancePath = join(work, 'kernel-auto-compiler-provenance-result.json')
  const compilerProvenance = JSON.parse(await readFile(provenancePath, 'utf8'))
  assert.equal(compilerProvenance.cleanGitStatus, true)
  assert.equal(compilerProvenance.revision, compilerRevision, 'Unexpected compiler for the reviewed reentry fixture')
  assert.equal(resolve(options['--compiler']), join(compilerRoot, 'tools/prototypes/compile-native-wasm-continuation.ts'))
  assert.equal(resolve(options['--binaryen']), join(compilerRoot, 'node_modules/binaryen/index.js'))
  const checkCompiler = () => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('compiler-provenance.mjs', import.meta.url)),
      '--root', compilerRoot, '--expected-rev', compilerRevision, '--output', provenancePath, '--mode', 'check'],
    { encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024 })
    assert.equal(result.status, 0, result.stderr ?? String(result.error))
  }
  checkCompiler()
  const prepared = await prepareAutomaticUserProbe(work, options['--binaryen'], options['--compiler'], { fixture: name })
  assert.equal(hash(buildBytes), prepared.manifest.fixture.buildResultSha256,
    'Fixture read before preparation differs from the exact prepared fixture binding')
  assert.equal(hash(JSON.stringify(prepared.manifest.programs)), preparedProgramsSha256,
    'Prepared programs differ from the source-built reentry inventory')
  await assertUnchanged()
  const { createContinuationWorkMeter } = await import(pathToFileURL(meterPath).href)
  const execution = { createMeter: createContinuationWorkMeter, implementationSha256: hash(await readFile(meterPath)),
    policy: { fuelPolicy: 'per-transition', maxFuel: 1_000_000_000, taskSliceFuel: 50_000, maxCounterBytes: 32, maxTasks: 128 },
    preemptExport: 'interrupt_user', userInterruptABI: { runningCpuOffset: 16, execCountOffset: 32, inUserContextOffset: 36 },
    userReentry: exec ? 'signals-exec/v1' : 'signals/v1',
    userWorkFrontiers: exec ? [...Array.from({ length: 30 }, (_value, index) => (index + 1) * 50_000),
      1_800_000, 2_400_000, 3_200_000, 4_000_000, 5_000_000]
      : [50_000, 100_000, 150_000, 200_000, 250_000, 300_000, 400_000, 500_000, 650_000, 800_000, 1_000_000] }
  const frontierRegression = qualifyUserWorkFrontiers(
    (await import(pathToFileURL(resolve(options['--binaryen'])).href)).default,
    createContinuationWorkMeter, execution.implementationSha256)
  const configuration = await automaticUserConfiguration(prepared, work, execution,
    { bootTaskAddress: null, guestSliceFuel: execution.policy.taskSliceFuel, panicOnWarn: true })
  const observe = outcome => {
    assert.deepEqual(outcome.frontier.reached,
      [{ index: outcome.frontier.index, targetUserFuel: outcome.frontier.targetUserFuel }],
      'These widely spaced conformance frontiers must each observe a different paid poll')
    const text = machine.snapshot(), saved = parseUserProbe(text), projection = machine.guestProjection()
    const kernel = Buffer.from(saved.memories.find(item => item.id === 'kernel').bytes, 'base64')
    const debug = Object.fromEntries(build.kernel.debugStateFields.map((field, index) =>
      [field, kernel.readUInt32LE(build.kernel.debugStateAddress + index * 4)]))
    assert.equal(debug.magic, 0x57444247); assert.equal(debug.features, exec ? 15 : 7)
    assert.equal(kernel.readUInt32LE(debug.contextStateAddress) & 3, 2, 'User code did not run in tracked USER context')
    assert.equal(kernel.readUInt32LE(debug.contextStateAddress) & debug.rcuWatchingMask, 0, 'RCU watched a USER extended quiescent state')
    assert.equal(kernel.readUInt32LE(debug.irqFlagsAddress), 1, 'User code resumed with IRQs disabled')
    assert.equal(debug.userEntries, debug.kernelEntries)
    assert.equal(debug.irqEntries, debug.irqReturns)
    const users = saved.tasks.filter(task => task.user).map(task => {
      const schema = task.user.program === 'replacement' ? build.replacement : build.user
      const bytes = Buffer.from(saved.memories.find(item => item.id === task.user.memoryId).bytes, 'base64')
      const state = Object.fromEntries(schema.stateWords.map((field, index) => [field, bytes.readUInt32LE(schema.stateAddress + index * 4)]))
      return { id: task.id, status: task.status, ...task.user, state, interrupts: task.interrupts, frames: task.frames }
    })
    const events = saved.host.trace
    const entered = events.filter(event => event.kind === 'frame-enter' && event.frame.descriptor.kind === 'preemption')
    const returned = events.filter(event => event.kind === 'preemption-return')
    const acknowledgments = events.filter(event => event.kind === 'preemption-acknowledge')
    const installed = events.filter(event => event.kind === 'image-installed')
    const retired = events.filter(event => event.kind === 'image-retired')
    assert.equal(new Set(returned.map(event => event.frameId)).size, returned.length)
    assert.equal(debug.interruptEntries, entered.length)
    assert.equal(debug.interruptReturns, returned.length)
    for (const task of saved.work.tasks) {
      const completed = new Set([...returned, ...acknowledgments].filter(event => event.taskId === task.id).map(event => String(event.eventId)))
      assert.equal(BigInt(task.completedSlices), BigInt(completed.size), 'A host pause changed a task slice acknowledgment')
    }
    const augment = (task, state) => ({ ...task, depth: state.depth, suspendedInstances: state.suspendedInstances,
      preemption: state.preemption, pendingImage: state.pendingImage,
      stagingSha256: state.staging === null ? null : hash(state.staging) })
    const completeGuest = { ...projection, main: augment(projection.main, saved.main),
      tasks: projection.tasks.map((task, index) => augment(task, saved.tasks[index])) }
    return { frontier: outcome.frontier, guestSha256: hash(stringifyUserProbe(completeGuest)), snapshotSha256: hash(text),
      users, debug, work: saved.work, memoryIds: saved.memories.map(item => item.id),
      interruptions: { entered: entered.length, returned: returned.length, signalAcknowledgments: acknowledgments.length },
      installed, retired, exits: events.filter(event => event.kind === 'frame-enter' && event.frame.descriptor.kind === 'syscall' &&
        event.frame.descriptor.args[0] === 93).map(event => ({ taskId: event.taskId, status: event.frame.descriptor.args[1] })) }
  }
  phase = 'booting the source-built kernel and reaching the first paid user frontier'
  process.stderr.write(`${name}: ${phase}\n`)
  machine = createAutomaticUserMachine(configuration)
  const first = advance(configuration, 900_000_000)
  assert.equal(first.frontier?.index, 0)
  const initialCut = observe(first)
  await save('initialUser')
  const runCuts = async (schedule, label, firstCut = initialCut) => {
    const cuts = [firstCut]
    let pauses = 0
    for (; pauses < 4096; pauses++) {
      const outcome = advance(configuration, schedule[pauses % schedule.length])
      if (!outcome.frontier) continue
      assert.equal(outcome.frontier.index, cuts.length)
      cuts.push(observe(outcome))
      if (label === 'reference' && (cuts[cuts.length - 1].debug.signalDepth === 2 || cuts.length === execution.userWorkFrontiers.length))
        await save(`cut${outcome.frontier.index}`)
      if (cuts.length === execution.userWorkFrontiers.length) return { schedule, pauses: pauses + 1, cuts }
    }
    assert.fail('User semantic frontiers exceeded the bounded transition inventory')
  }
  phase = 'executing nested user reentry at fixed semantic cuts'
  process.stderr.write(`${name}: ${phase}\n`)
  const reference = await runCuts([900_000_000], 'reference')
  const final = reference.cuts[reference.cuts.length - 1], lastParent = final.users[0]
  assert.equal(final.debug.maximumSignalDepth, 2)
  assert.ok(final.debug.irqEntries > 0 && final.debug.interruptEntries > 0)
  assert.equal(final.debug.signalEntries, 2)
  if (!exec) {
    assert.deepEqual(Object.fromEntries(['alarmEnter', 'alarmPid', 'alarmAfterNested', 'alarmDone', 'usrEnter', 'usrPid', 'usrDone']
      .map(field => [field, lastParent.state[field]])), { alarmEnter: 1, alarmPid: 1, alarmAfterNested: 1, alarmDone: 1, usrEnter: 1, usrPid: 1, usrDone: 1 })
    assert.equal(lastParent.state.alarmWork, 16384); assert.equal(lastParent.state.usrWork, 32768)
    assert.equal(final.debug.signalReturns, 2); assert.equal(final.debug.signalDepth, 0)
    const nested = reference.cuts.find(cut => cut.debug.signalDepth === 2)
    assert.ok(nested && nested.users[0].state.mainSpins > 0)
    assert.ok(lastParent.state.mainSpins > nested.users[0].state.mainSpins)
  } else {
    assert.notEqual(prepared.programs.user.sourceHash, prepared.programs.replacement.sourceHash)
    assert.notEqual(prepared.programs.user.hash, prepared.programs.replacement.hash)
    assert.equal(final.users.length, 2)
    const child = final.users[1]
    assert.equal(lastParent.program, 'user'); assert.equal(child.program, 'replacement'); assert.equal(child.status, 'halted')
    assert.deepEqual(child.state, { marker: 0x45584543, pid: lastParent.state.clonePid, work: 65536, done: 1 })
    assert.ok(final.exits.some(event => event.taskId === child.id && event.status === 7))
    assert.equal(final.retired.length, 1); assert.equal(final.installed.length, 1)
    assert.equal(final.debug.execRetirements, 1); assert.equal(final.debug.retiredSignalFrames, 2)
    assert.ok(final.debug.retiredInterruptFrames >= 1)
    assert.equal(final.debug.signalReturns, 0); assert.equal(final.debug.signalDepth, 0)
    assert.equal(final.retired[0].imageId, child.imageId)
    const old = reference.cuts.flatMap(cut => cut.users).find(task => task.id === child.id && task.program === 'user')
    assert.ok(old); assert.notEqual(old.imageId, child.imageId); assert.notEqual(old.memoryId, child.memoryId)
    assert.ok(!final.memoryIds.includes(old.memoryId), 'An unreferenced retired private image remained live')
    const completed = reference.cuts.find(cut => cut.users[1]?.status === 'halted')
    assert.ok(completed && lastParent.state.parentSpins > completed.users[0].state.parentSpins)
  }
  release()
  phase = 'comparing complete guest prefixes under independent checkpoint schedules'
  process.stderr.write(`${name}: ${phase}\n`)
  const schedules = []
  for (const schedule of [[16384, 32768, 65536], [49152, 98304]]) {
    machine = createAutomaticUserMachine(configuration, await load('initialUser'))
    const actual = await runCuts(schedule, 'comparison')
    for (let index = 0; index < actual.cuts.length; index++) {
      assert.equal(actual.cuts[index].guestSha256, reference.cuts[index].guestSha256, 'Checkpoint allowances changed the guest prefix')
      assert.deepEqual(actual.cuts[index].work.tasks, reference.cuts[index].work.tasks)
      for (const kind of ['kernel', 'user', 'host']) assert.equal(actual.cuts[index].work.byKind[kind], reference.cuts[index].work.byKind[kind])
    }
    schedules.push(actual); release()
  }
  phase = 'restoring complete successors inside nested callbacks and Linux interruptions'
  process.stderr.write(`${name}: ${phase}\n`)
  machine = createAutomaticUserMachine(configuration, await load('initialUser'))
  await cold(configuration, 'paidUserSlice', 1)
  await cold(configuration, 'kernelEntry', 4096)
  release()
  const nestedCut = reference.cuts.findIndex(cut => cut.debug.signalDepth === 2)
  assert.ok(nestedCut > 0)
  machine = createAutomaticUserMachine(configuration, await load(`cut${nestedCut}`))
  await cold(configuration, 'nestedSignals', 32768)
  const found = { nestedKernel: false, nestedInterrupt: false, installedImage: !exec, newImage: !exec }
  for (let index = 0; index < 4096; index++) {
    const state = machine.summary()
    const task = state.tasks.find(item => item.id === state.activeInvocation?.taskId)
    const signalFrames = task?.frames.filter(frame => frame.descriptor.kind === 'signal-handler').length ?? 0
    let label = null, allowance = 4096
    if (!found.nestedKernel && signalFrames >= 1 && task?.pending?.module === 'kernel') label = 'nestedKernel'
    else if (!found.nestedInterrupt && (task?.interrupts?.length ?? 0) >= 2 && task.pending?.module === 'kernel') label = 'nestedInterrupt'
    else if (exec && !found.installedImage && task?.replacement) label = 'installedImage'
    else if (exec && !found.newImage && task?.user?.program === 'replacement') label = 'newImage'
    if (exec && !found.installedImage && task?.pendingImage) allowance = 1
    if (label) { found[label] = true; await cold(configuration, label, allowance) }
    else advance(configuration, allowance)
    if (Object.values(found).every(Boolean)) break
  }
  assert.ok(Object.values(found).every(Boolean), `Required reentry cut was not reached: ${JSON.stringify(found)}`)
  release()
  const rechecked = await prepareAutomaticUserProbe(work, options['--binaryen'], options['--compiler'],
    { fixture: name, cacheOnly: true })
  assert.deepEqual(rechecked.manifest, prepared.manifest, 'Pinned fixture or compiler inputs changed during execution')
  await assertUnchanged(); checkCompiler()
  const result = { format: `chronolog-linux-${name}-observation/v1`, implementation,
    workMeterSha256: execution.implementationSha256, fixtureBuildSha256: hash(buildBytes), fixtureBuild: build,
    compilerProvenance, preparedProgramsSha256, prepared: prepared.manifest, policy: execution.policy, userReentry: execution.userReentry,
    userWorkFrontiers: execution.userWorkFrontiers, frontierRegression, reference, schedules, coldSuccessors,
    maximumSuccessfulTransitionFuel, seeds: Object.fromEntries(Object.entries(seeds).map(([label, { path, ...seed }]) => [label, seed])),
    qualification: { forcedUserContextTracking: true, irqAndRcuEntryAssertionsExecuted: true,
      nestedSignalHandlersAndSyscalls: true, handlerCpuWorkPreempted: true,
      allTargetsCrossedByOnePaidPollGrouped: true,
      sameSemanticCutsAcrossCheckpointSchedules: true, exactColdSuccessors: true,
      distinctExecutableReplacement: exec, bothGenerationsPreservedUntilUnwind: exec,
      oldSignalAndInterruptFramesRetired: exec, kernelShadowStackBaselineRestored: exec,
      sharedTaskWorkAcrossExec: exec, conditionalSnapshotAdmission: true,
      syntheticKernelFaultControlsRun: false, generalSignalAbi: false, arbitraryExecutableAdmission: false,
      acceptedNativeReducerProfile: false, generalProcessFairness: false, productionPerformance: false } }
  await publishObservation(resultPath, stringifyUserProbe(result, 2) + '\n')
  process.stdout.write(stringifyUserProbe(result, 2) + '\n')
} catch (error) {
  process.stderr.write(`${name}: ${phase}: ${/** @type {Partial<Error> | undefined} */ (error)?.stack ?? error}\n`)
  if (machine) { try { process.stderr.write(stringifyUserProbe(machine.summary(), 2) + '\n') } catch { /* Preserve the original failure. */ } }
  process.exitCode = 1
}
