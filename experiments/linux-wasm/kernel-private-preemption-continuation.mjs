#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// A finite semantic prefix of Linux running a call-free endless parent and a
// finite, private-memory child. Host checkpoint frequency cannot choose the cut.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { prepareAutomaticUserProbe } from './kernel-auto-transform.mjs'
import { automaticUserConfiguration } from './kernel-auto-config.mjs'
import { createAutomaticUserMachine, parseUserProbe, stringifyUserProbe } from './kernel-auto-host.mjs'

const options = {}
for (let index = 2; index < process.argv.length; index += 2) {
  const flag = process.argv[index], value = process.argv[index + 1]
  assert.ok(['--work', '--binaryen', '--compiler', '--chronolog', '--child'].includes(flag) && value && !value.startsWith('--'),
    'Usage: node kernel-private-preemption-continuation.mjs --work PATH --binaryen PATH --compiler PATH --chronolog PATH')
  assert.equal(options[flag], undefined)
  options[flag] = value
}
assert.ok(options['--work'] && options['--binaryen'] && options['--compiler'] && options['--chronolog'])
// A failed child must not leave a previous successful result looking current.
await rm(join(resolve(options['--work']), 'private-preemption-continuation-result.json'), { force: true })
if (options['--child'] === undefined) {
  const child = spawnSync(process.execPath, [...process.execArgv.filter(flag => flag !== '--expose-gc'), '--expose-gc',
    fileURLToPath(import.meta.url), ...process.argv.slice(2), '--child', 'true'],
  { stdio: 'inherit', timeout: 1_200_000 })
  if (child.error) process.stderr.write(`Private preemption watchdog: ${child.error.message}\n`)
  process.exit(child.status ?? 1)
}

const work = resolve(options['--work'])
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const collect = () => global.gc?.()
const meterPath = join(resolve(options['--chronolog']), 'tools/prototypes/continuation-work.mjs')
const ownedPaths = ['kernel-private-preemption-continuation.mjs', 'kernel-auto-host.mjs', 'kernel-auto-state.mjs', 'kernel-auto-config.mjs',
  'kernel-auto-transform.mjs', 'compiler-provenance.mjs']
const ownedHashes = Object.fromEntries(await Promise.all(ownedPaths.map(async path => [path, hash(await readFile(new URL(path, import.meta.url)))])))
const assertUnchanged = async () => {
  for (const [path, expected] of Object.entries(ownedHashes)) assert.equal(hash(await readFile(new URL(path, import.meta.url))), expected,
    `Loaded native recipe changed: ${path}; rerun the gate`)
}
const seeds = {}
const holder = { machine: null }
let phase = 'preparing the private-memory fixture'
let maximumSuccessfulTransitionFuel = 0
let restoredTransitions = 0
const hasPreemption = task => task?.frames.some(frame => frame.descriptor.kind === 'preemption')
const saveSeed = async name => {
  if (seeds[name]) return
  const bytes = holder.machine.snapshot()
  const path = join(work, `private-preemption-${name}-checkpoint.json`)
  await writeFile(path, bytes)
  seeds[name] = { path, sha256: hash(bytes) }
}
const loadSeed = async name => {
  const text = await readFile(seeds[name].path, 'utf8')
  assert.equal(hash(text), seeds[name].sha256, 'Changed predecessor checkpoint')
  return text
}
const release = () => { holder.machine = null; collect() }
const step = (configuration, allowance) => {
  const outcome = holder.machine.advance({ maxFuel: configuration.execution.policy.maxFuel, quantumFuel: allowance })
  assert.equal(outcome.status, 'suspended', outcome.error ?? 'The endless parent must remain runnable')
  assert.equal(outcome.termination, null)
  maximumSuccessfulTransitionFuel = Math.max(maximumSuccessfulTransitionFuel, outcome.usage.fuelUsed)
  return outcome
}
const coldStep = async (configuration, name, allowance) => {
  await saveSeed(name)
  const retained = step(configuration, allowance)
  const expected = hash(holder.machine.snapshot())
  release()
  holder.machine = createAutomaticUserMachine(configuration, await loadSeed(name))
  assert.equal(hash(holder.machine.snapshot()), seeds[name].sha256, 'Fresh restoration changed its predecessor')
  const cold = step(configuration, allowance)
  assert.deepEqual(cold, retained, 'Fresh restoration changed the quantum outcome')
  assert.equal(hash(holder.machine.snapshot()), expected, 'Fresh restoration changed the complete successor')
  restoredTransitions++
  return cold
}

try {
  const buildBytes = await readFile(join(work, 'private-preemption-fixture-result.json'))
  const build = JSON.parse(buildBytes)
  assert.equal(build.format, 'chronolog-linux-private-preemption-fixture/v1')
  assert.equal(build.user.privateMemory, true)
  assert.equal(build.user.endlessParent, true)
  assert.equal(build.user.childIterations, 65536)
  assert.deepEqual(build.user.stateWords, ['parentReady', 'parentSpins', 'childStarted', 'childWork', 'childDone', 'clonePid'])
  const compilerProvenancePath = join(work, 'kernel-auto-compiler-provenance-result.json')
  const compilerProvenance = JSON.parse(await readFile(compilerProvenancePath, 'utf8'))
  assert.equal(compilerProvenance.format, 'chronolog-native-compiler-provenance/v1')
  assert.equal(compilerProvenance.cleanGitStatus, true)
  assert.match(compilerProvenance.revision, /^[0-9a-f]{40}$/)
  assert.equal(resolve(options['--compiler']), join(resolve(options['--chronolog']), 'tools/prototypes/compile-native-wasm-continuation.ts'))
  assert.equal(resolve(options['--binaryen']), join(resolve(options['--chronolog']), 'node_modules/binaryen/index.js'))
  const checkCompiler = () => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('compiler-provenance.mjs', import.meta.url)),
      '--root', resolve(options['--chronolog']), '--expected-rev', compilerProvenance.revision,
      '--output', compilerProvenancePath, '--mode', 'check'], { encoding: 'utf8', timeout: 60_000, maxBuffer: 1024 * 1024 })
    assert.equal(result.status, 0, result.stderr ?? String(result.error))
  }
  checkCompiler()
  const prepared = await prepareAutomaticUserProbe(work, options['--binaryen'], options['--compiler'], { fixture: 'private-preemption' })
  assert.equal(hash(buildBytes), prepared.manifest.fixture.buildResultSha256,
    'Fixture read before preparation differs from the exact prepared fixture binding')
  await assertUnchanged()
  const { createContinuationWorkMeter } = await import(pathToFileURL(meterPath).href)
  const execution = {
    createMeter: createContinuationWorkMeter, implementationSha256: hash(await readFile(meterPath)),
    policy: { fuelPolicy: 'per-transition', maxFuel: 1_000_000_000, taskSliceFuel: 100_000, maxCounterBytes: 32, maxTasks: 128 },
    preemptExport: 'interrupt_user',
    userInterruptABI: { runningCpuOffset: 16, execCountOffset: 32, inUserContextOffset: 36 },
    // Fixed semantic cuts, never a fixed number of host transitions. Each is
    // the first original user poll whose cumulative paid work reaches it.
    userWorkFrontiers: [100_000, 200_000, 300_000, 500_000, 800_000, 1_200_000,
      1_800_000, 2_400_000, 3_200_000, 4_000_000, 5_000_000],
  }
  const configuration = await automaticUserConfiguration(prepared, work, execution,
    { bootTaskAddress: null, guestSliceFuel: execution.policy.taskSliceFuel })
  const bootAllowance = 1_000_000
  const unpausedAllowance = 900_000_000

  const probeState = snapshot => {
    const userTasks = snapshot.tasks.filter(task => task.user !== null)
    assert.ok(userTasks.length >= 1 && userTasks.length <= 2)
    const inspect = task => {
      const record = snapshot.memories.find(item => item.id === task.user.memoryId)
      assert.ok(record, 'Private memory vanished while its completion marker was still observed')
      const bytes = Buffer.from(record.bytes, 'base64')
      const state = Object.fromEntries(build.user.stateWords.map((name, index) =>
        [name, bytes.readUInt32LE(build.user.stateAddress + index * 4)]))
      return { id: task.id, memoryId: task.user.memoryId, imageId: task.user.imageId, status: task.status, state }
    }
    const parent = inspect(userTasks[0])
    const child = userTasks.length === 2 ? inspect(userTasks[1]) : null
    assert.equal(parent.state.childStarted, 0, 'Child writes reached the parent private memory')
    assert.equal(parent.state.childWork, 0)
    assert.equal(parent.state.childDone, 0)
    if (child) {
      assert.notEqual(parent.memoryId, child.memoryId, 'Private clone unexpectedly shares memory')
      assert.notEqual(parent.imageId, child.imageId)
      assert.equal(child.state.parentReady, 0, 'Parent writes reached the child private memory')
      assert.equal(child.state.parentSpins, 0)
      assert.equal(child.state.clonePid, 0)
      assert.ok(child.state.childWork <= build.user.childIterations)
      if (child.state.childDone === 1) assert.equal(child.state.childWork, build.user.childIterations)
    }
    return { parent, child }
  }
  const observation = outcome => {
    const text = holder.machine.snapshot()
    const snapshot = parseUserProbe(text)
    const projection = holder.machine.guestProjection()
    const augment = (task, saved) => ({ ...task, depth: saved.depth, suspendedInstances: saved.suspendedInstances,
      preemption: saved.preemption, pendingImage: saved.pendingImage,
      stagingSha256: saved.staging === null ? null : hash(saved.staging) })
    const completeGuest = { ...projection, main: augment(projection.main, snapshot.main),
      tasks: projection.tasks.map((task, index) => augment(task, snapshot.tasks[index])) }
    const entered = snapshot.host.trace.filter(event => event.kind === 'frame-enter' && event.frame.descriptor.kind === 'preemption')
    const returned = snapshot.host.trace.filter(event => event.kind === 'preemption-return')
    assert.equal(new Set(returned.map(event => event.frameId)).size, returned.length, 'A resumed interrupt returned twice')
    for (const event of returned) assert.equal(entered.filter(item => item.frame.id === event.frameId && item.taskId === event.taskId).length, 1)
    for (const task of snapshot.work.tasks) assert.equal(BigInt(task.completedSlices),
      BigInt(returned.filter(event => event.taskId === task.id).length), 'A parked interruption acknowledged a task slice')
    const exits = snapshot.host.trace.filter(event => event.kind === 'frame-enter' && event.frame.descriptor.kind === 'syscall' &&
      event.frame.descriptor.args[0] === 93).map(event => ({ taskId: event.taskId, status: event.frame.descriptor.args[1] }))
    return { frontier: outcome?.frontier ?? null, ...probeState(snapshot),
      guestSha256: hash(stringifyUserProbe(completeGuest)), snapshotSha256: hash(text),
      work: snapshot.work, activeInvocation: snapshot.host.activeInvocation,
      interrupts: { entered: entered.length, returned: returned.length,
        byTask: snapshot.work.tasks.map(task => ({ id: task.id, entered: entered.filter(event => event.taskId === task.id).length,
          returned: returned.filter(event => event.taskId === task.id).length })) },
      exits, halted: snapshot.host.trace.filter(event => event.kind === 'task-halted').map(event => event.taskId) }
  }
  const progressSequence = cuts => {
    const before = cuts.findIndex(cut => cut.parent.state.parentReady === 1 && cut.parent.state.parentSpins > 0 &&
      cut.child !== null && cut.child.state.childDone === 0 && cut.child.status !== 'halted')
    if (before < 0) return null
    const completed = cuts.findIndex((cut, index) => index > before && cut.child?.state.childDone === 1 &&
      cut.child.status === 'halted' && cut.exits.some(exit => exit.taskId === cut.child.id && exit.status === 7) &&
      cut.halted.includes(cut.child.id))
    if (completed < 0) return null
    const after = cuts.findIndex((cut, index) => index > completed &&
      cut.parent.state.parentSpins > cuts[completed].parent.state.parentSpins && cut.parent.status !== 'halted')
    if (after < 0) return null
    return { before, completed, after, beforeUserFuel: cuts[before].frontier.userFuel,
      completedUserFuel: cuts[completed].frontier.userFuel, afterUserFuel: cuts[after].frontier.userFuel,
      childWorkBefore: cuts[before].child.state.childWork,
      parentSpinsAtFirstHaltedChildCut: cuts[completed].parent.state.parentSpins,
      parentSpinsAfter: cuts[after].parent.state.parentSpins }
  }

  phase = 'discovering the boot prefix before any original user work'
  process.stderr.write(`${phase}\n`)
  holder.machine = createAutomaticUserMachine(configuration)
  let prefixSteps = 0, prefixOutcome
  for (; prefixSteps < 8192; prefixSteps++) {
    const outcome = step(configuration, bootAllowance)
    if (outcome.usage.byKind.user > 0) break
    prefixOutcome = outcome
  }
  assert.ok(prefixSteps < 8192)
  release()
  const bootPrefix = config => {
    holder.machine = createAutomaticUserMachine(config)
    let outcome
    for (let index = 0; index < prefixSteps; index++) {
      outcome = step(config, bootAllowance)
      assert.equal(outcome.usage.byKind.user, 0)
    }
    return outcome
  }
  assert.deepEqual(bootPrefix(configuration), prefixOutcome)
  await saveSeed('beforeUser')

  const runFrontiers = async (config, schedule, label, checkCold = false) => {
    const cuts = []
    let pauses = 0
    for (let index = 0; index < 8192; index++) {
      const allowance = schedule[index % schedule.length]
      const outcome = checkCold && (index === 17 || index === 71)
        ? await coldStep(config, `${label}-step${index}`, allowance) : step(config, allowance)
      pauses++
      if (outcome.frontier) {
        assert.equal(outcome.frontier.index, cuts.length)
        assert.equal(outcome.frontier.targetUserFuel, config.execution.userWorkFrontiers[cuts.length])
        const observed = observation(outcome)
        cuts.push(observed)
        collect()
        if (cuts.length === config.execution.userWorkFrontiers.length) return { cuts, pauses, schedule }
      }
    }
    assert.fail('The semantic user-work prefix was not reached within its transition bound')
  }

  phase = 'executing private Linux processes through semantic user-work cuts'
  process.stderr.write(`${phase}\n`)
  const reference = await runFrontiers(configuration, [unpausedAllowance], 'reference')
  const sequence = progressSequence(reference.cuts)
  assert.ok(sequence, 'The parent must spin before child completion, the child must exit(7), then the parent must advance again')
  const last = reference.cuts.at(-1)
  assert.ok(last.interrupts.byTask.find(task => task.id === last.parent.id)?.entered > 0, 'The endless parent was never interrupted')
  assert.ok(last.interrupts.byTask.find(task => task.id === last.child.id)?.entered > 0, 'The child workload did not span a logical slice')
  await saveSeed('finalFrontier')
  release()

  phase = 'comparing exact semantic cuts under independent host allowance schedules'
  process.stderr.write(`${phase}\n`)
  const schedules = []
  for (const [index, schedule] of [[65536, 32768, 131072], [98304, 49152]].entries()) {
    holder.machine = createAutomaticUserMachine(configuration, await loadSeed('beforeUser'))
    const actual = await runFrontiers(configuration, schedule, `schedule${index}`, true)
    assert.deepEqual(progressSequence(actual.cuts), sequence)
    for (let cut = 0; cut < reference.cuts.length; cut++) {
      const expected = reference.cuts[cut], found = actual.cuts[cut]
      assert.deepEqual(found.frontier, expected.frontier)
      assert.equal(found.guestSha256, expected.guestSha256, 'Host checkpoint allowances changed the canonical guest prefix')
      assert.deepEqual(found.work.tasks, expected.work.tasks, 'A machine pause refilled a Linux task slice')
      for (const kind of ['kernel', 'user', 'host']) assert.equal(found.work.byKind[kind], expected.work.byKind[kind])
    }
    schedules.push(actual)
    release()
  }

  phase = 'restoring private CPU work inside the actual Linux interruption and scheduler handoff'
  process.stderr.write(`${phase}\n`)
  holder.machine = createAutomaticUserMachine(configuration, await loadSeed('beforeUser'))
  let interruptedTaskId
  for (let index = 0; index < 1024; index++) {
    let outcome = step(configuration, 4096)
    if (outcome.stopped.module !== 'user') continue
    let summary = holder.machine.summary()
    let task = summary.tasks.find(item => item.id === outcome.stopped.taskId)
    if (hasPreemption(task)) continue
    const account = summary.work.tasks.find(item => item.id === task.id)
    if (!account) continue
    const remaining = execution.policy.taskSliceFuel - Number(account.sliceFuelUsed)
    if (remaining > 0) {
      outcome = step(configuration, remaining)
      if (outcome.stopped.module !== 'user') continue
      summary = holder.machine.summary()
      task = summary.tasks.find(item => item.id === outcome.stopped.taskId)
      if (hasPreemption(task) || BigInt(summary.work.tasks.find(item => item.id === task.id).sliceFuelUsed) < BigInt(execution.policy.taskSliceFuel)) continue
    }
    interruptedTaskId = task.id
    await saveSeed('pendingUserSlice')
    break
  }
  assert.ok(seeds.pendingUserSlice)
  const inside = await coldStep(configuration, 'pendingUserSlice', 1)
  assert.equal(inside.stopped.module, 'kernel')
  assert.ok(hasPreemption(holder.machine.summary().tasks.find(task => task.id === interruptedTaskId)))
  await saveSeed('preemptKernelPause')
  await coldStep(configuration, 'preemptKernelPause', 3072)
  for (let index = 0; index < 2048; index++) {
    const parked = holder.machine.summary().tasks.find(task => task.pending?.kind === 'atomic' && hasPreemption(task))
    if (parked) {
      assert.ok(parked.suspendedInstances.includes('user') && parked.suspendedInstances.includes('kernel'))
      await saveSeed('preemptWait')
      break
    }
    step(configuration, 3072)
  }
  assert.ok(seeds.preemptWait, 'The private-memory fixture must park inside interrupt_user -> Linux scheduling')
  await coldStep(configuration, 'preemptWait', 3072)
  release()

  phase = 'rejecting changed interruption and semantic-cut state'
  process.stderr.write(`${phase}\n`)
  const rejectCorrupt = async mutate => {
    let damaged = parseUserProbe(await loadSeed('preemptKernelPause'))
    const task = damaged.tasks.find(item => item.id === damaged.host.activeInvocation.taskId)
    assert.ok(task.preemption)
    mutate(damaged, task)
    let text = stringifyUserProbe(damaged)
    damaged = null
    collect()
    assert.throws(() => createAutomaticUserMachine(configuration, text), /AUTOMATIC_MACHINE_SNAPSHOT_/)
    text = null
    release()
  }
  await rejectCorrupt((_snapshot, task) => { task.frames = task.frames.filter(frame => frame.descriptor.kind !== 'preemption') })
  await rejectCorrupt((_snapshot, task) => { task.user.imageId++ })
  await rejectCorrupt((_snapshot, task) => { task.preemption.eventId++ })
  let checkpoint = await loadSeed('beforeUser')
  assert.throws(() => createAutomaticUserMachine({ ...configuration,
    execution: { ...execution, userWorkFrontiers: [1, ...execution.userWorkFrontiers] } }, checkpoint), /SNAPSHOT_BINDING/)

  phase = 'disabling user interruption while retaining the same semantic work bound'
  process.stderr.write(`${phase}\n`)
  // Give the counterfactual strictly more user work, with its own immutable cut
  // policy. Different user loops can round the same target to different polls.
  const disabled = { ...configuration, execution: { ...execution, preemptExport: null,
    userWorkFrontiers: [...execution.userWorkFrontiers.slice(0, -1), Number(last.frontier.userFuel) + 8192] } }
  assert.throws(() => createAutomaticUserMachine(disabled, checkpoint), /SNAPSHOT_BINDING/)
  checkpoint = null
  collect()
  bootPrefix(disabled)
  const counterfactual = await runFrontiers(disabled, [65536, 32768, 131072], 'disabled')
  assert.equal(progressSequence(counterfactual.cuts), null,
    'Automatic machine suspension alone satisfied the full private-process progress predicate')
  assert.equal(counterfactual.cuts.at(-1).interrupts.entered, 0)
  assert.ok(BigInt(counterfactual.cuts.at(-1).work.byKind.user) >= BigInt(reference.cuts.at(-1).work.byKind.user),
    'The disabled control must receive at least the successful reference user work')
  release()

  phase = 'checking multiple targets crossed at a single paid user poll'
  const dense = { ...configuration, execution: { ...execution, userWorkFrontiers: [1, 2, 3] } }
  bootPrefix(dense)
  const denseCut = step(dense, unpausedAllowance)
  assert.deepEqual(denseCut.frontiers?.map(item => item.targetUserFuel), [1, 2, 3])
  assert.ok(denseCut.frontiers.every(item => item.userFuel === denseCut.frontiers[0].userFuel))
  await coldStep(dense, 'denseCut', 4096)
  release()

  phase = 'exhausting the hard cap after the verified finite prefix'
  process.stderr.write(`${phase}\n`)
  const largestObserved = maximumSuccessfulTransitionFuel
  const hardCap = largestObserved + Math.max(1_000_000, Math.ceil(largestObserved / 20))
  assert.ok(hardCap < execution.policy.maxFuel)
  const hard = { ...disabled, execution: { ...disabled.execution, policy: { ...execution.policy, maxFuel: hardCap } } }
  bootPrefix(hard)
  const hardPrefix = await runFrontiers(hard, [65536, 32768, 131072], 'hard')
  assert.equal(hardPrefix.cuts.at(-1).guestSha256, counterfactual.cuts.at(-1).guestSha256)
  await saveSeed('beforeHardFailure')
  const failure = holder.machine.advance({ maxFuel: hardCap, quantumFuel: hardCap })
  assert.equal(failure.status, 'failed')
  assert.equal(failure.successor, null)
  assert.match(failure.error, /FUEL/)
  assert.throws(() => holder.machine.snapshot(), /FAILED_NO_SUCCESSOR/)
  assert.throws(() => holder.machine.advance({ maxFuel: hardCap, quantumFuel: 1 }), /FAILED_NO_SUCCESSOR/)
  release()
  holder.machine = createAutomaticUserMachine(hard, await loadSeed('beforeHardFailure'))
  assert.equal(hash(holder.machine.snapshot()), seeds.beforeHardFailure.sha256,
    'Fresh hard-failure retry changed its predecessor before executing')
  step(hard, 8192)
  assert.equal(hash(await loadSeed('beforeHardFailure')), seeds.beforeHardFailure.sha256)
  release()
  await assertUnchanged()
  checkCompiler()

  const result = {
    format: 'chronolog-linux-private-preemption-observation/v1',
    implementation: ownedHashes, workMeterSha256: execution.implementationSha256,
    fixtureBuildSha256: hash(buildBytes), fixtureBuild: build, compilerProvenance, prepared: prepared.manifest,
    policy: execution.policy, userWorkFrontiers: execution.userWorkFrontiers,
    prefixSteps, reference, sequence, schedules, counterfactual, denseCut: denseCut.frontiers,
    restoredTransitions, seeds: Object.fromEntries(Object.entries(seeds).map(([name, seed]) => [name, { sha256: seed.sha256 }])),
    hardFailure: { hardCap, largestObservedTransitionFuel: largestObserved, status: failure.status,
      error: failure.error, successor: failure.successor, preservedPredecessorColdRetry: true },
    qualification: { privateMemoryEndlessParentFinitePrefix: true, parentProgressBeforeChildExit: true,
      childExit7WhileParentRemainsRunnable: true, parentProgressAfterChildExit: true,
      sameSemanticCutsAcrossCheckpointSchedules: true, restoredPrivateInterruptAndSchedulerWait: true,
      changedFrameImageEventRejected: true, changedObservationPolicyRejected: true,
      untrustedStateAdmission: false, generalProcessFairness: false, userContextTrackingDebug: false,
      signalsAndReplacementExec: false, productionClockMapping: false, acceptedNativeReducerProfile: false,
      dirtyPageSnapshots: false, generalDistributionCompatibility: false },
  }
  await writeFile(join(work, 'private-preemption-continuation-result.json'), stringifyUserProbe(result, 2) + '\n')
  process.stdout.write(stringifyUserProbe(result, 2) + '\n')
} catch (error) {
  process.stderr.write(`${phase}: ${error?.stack ?? error}\n`)
  if (holder.machine) {
    try { process.stderr.write(stringifyUserProbe(holder.machine.summary(), 2) + '\n') } catch { /* Preserve the original failure. */ }
  }
  process.exitCode = 1
}
