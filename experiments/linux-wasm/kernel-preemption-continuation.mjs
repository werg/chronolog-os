#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Source-built Linux scheduling of CPU-only, shared-memory native Wasm code.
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
    'Usage: node kernel-preemption-continuation.mjs --work PATH --binaryen PATH --compiler PATH --chronolog PATH')
  assert.equal(options[flag], undefined)
  options[flag] = value
}
assert.ok(options['--work'] && options['--binaryen'] && options['--compiler'] && options['--chronolog'])
const work = resolve(options['--work'])
const resultFile = join(work, 'kernel-preemption-continuation-result.json')
// A terminated child cannot leave an earlier run's observation looking current.
await rm(resultFile, { force: true })
if (options['--child'] === undefined) {
  const child = spawnSync(process.execPath, [...process.execArgv.filter(flag => flag !== '--expose-gc'),
    '--expose-gc', fileURLToPath(import.meta.url),
    ...process.argv.slice(2), '--child', 'true'], { encoding: 'utf8', timeout: 900_000, maxBuffer: 8 * 1024 * 1024 })
  process.stdout.write(child.stdout ?? '')
  process.stderr.write(child.stderr ?? '')
  if (child.error) process.stderr.write(`Native preemption probe watchdog: ${child.error.message}\n`)
  if (child.signal) process.stderr.write(`Native preemption probe terminated by ${child.signal}\n`)
  process.exit(child.status ?? 1)
}

const meterPath = join(resolve(options['--chronolog']), 'tools/prototypes/continuation-work.mjs')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const collect = () => global.gc?.()
const recipeSha256 = hash(await readFile(fileURLToPath(import.meta.url)))
const hostAdapterSha256 = hash(await readFile(new URL('./kernel-auto-host.mjs', import.meta.url)))
const admissionSha256 = hash(await readFile(new URL('./kernel-auto-state.mjs', import.meta.url)))
const bootRecipeSha256 = hash(await readFile(new URL('./kernel-auto-config.mjs', import.meta.url)))
const assertLoadedRecipesUnchanged = async () => {
  assert.equal(hash(await readFile(fileURLToPath(import.meta.url))), recipeSha256, 'Gate recipe changed during execution; rerun')
  assert.equal(hash(await readFile(new URL('./kernel-auto-host.mjs', import.meta.url))), hostAdapterSha256,
    'Host adapter changed after module loading; rerun with the current source')
  assert.equal(hash(await readFile(new URL('./kernel-auto-state.mjs', import.meta.url))), admissionSha256,
    'State admission changed after module loading; rerun with the current source')
  assert.equal(hash(await readFile(new URL('./kernel-auto-config.mjs', import.meta.url))), bootRecipeSha256,
    'Boot recipe changed after module loading; rerun with the current source')
}
const seeds = {}
let phase = 'offline transform'
let activeHolder
let maximumSuccessfulTransitionFuel = 0

// Whole memory images are still deliberately used. Keep only selected seeds on
// disk; compare their hashes instead of retaining or diffing many 70 MB strings.
const saveSeed = async (name, machine) => {
  if (seeds[name]) return
  const text = machine.snapshot()
  const path = join(work, `kernel-preemption-${name}-checkpoint.json`)
  await writeFile(path, text)
  seeds[name] = { path, sha256: hash(text) }
}
const loadSeed = async name => {
  const text = await readFile(seeds[name].path, 'utf8')
  assert.equal(hash(text), seeds[name].sha256, 'Changed predecessor checkpoint')
  return text
}
const hasPreemption = task => task?.frames.some(frame => frame.descriptor.kind === 'preemption')
// Test-only result normalization. All execution remains in the single standard
// automatic adapter; an advance may cross several Linux task handoffs.
/** @typedef {{ machine: ReturnType<typeof createMachine> | null }} Holder */
const live = (/** @type {Holder} */ holder) => { assert.ok(holder.machine, 'no machine is loaded'); return holder.machine }
const createMachine = (configuration, checkpoint) => {
  const machine = createAutomaticUserMachine(configuration, checkpoint)
  return { ...machine, step(quantumFuel) {
    const outcome = machine.advance({ maxFuel: configuration.execution.policy.maxFuel, quantumFuel })
    if (outcome.status === 'failed') throw new Error(outcome.error)
    maximumSuccessfulTransitionFuel = Math.max(maximumSuccessfulTransitionFuel, outcome.usage.fuelUsed)
    return { ...outcome, status: outcome.status === 'suspended' ? 'paused' : 'halted',
      taskId: outcome.stopped?.taskId ?? outcome.termination?.taskId,
      pause: outcome.stopped ? { name: outcome.stopped.module } : null }
  } }
}
const saveParkedPreemption = async machine => {
  if (seeds.preemptWait) return
  const task = machine.summary().tasks.find(item => item.pending?.kind === 'atomic' && hasPreemption(item))
  if (task) await saveSeed('preemptWait', machine)
}
const guestProjection = (semantic, snapshot) => {
  // The host inventory includes every original kernel/user mutable global,
  // task address/entry/image and the complete host trace. Private Asyncify
  // storage residue is excluded; live scheduling and construction state is not.
  const { host, ...guest } = semantic
  const augment = (task, saved) => {
    assert.equal(task.id, saved.id)
    return { ...task, depth: saved.depth, suspendedInstances: saved.suspendedInstances,
      preemption: saved.preemption ?? null,
      stagingSha256: saved.staging === null ? null : hash(saved.staging), pendingImage: saved.pendingImage }
  }
  return { ...guest, hostSha256: hash(stringifyUserProbe(host)),
    main: augment(guest.main, snapshot.main),
    tasks: guest.tasks.map((task, index) => augment(task, snapshot.tasks[index])) }
}

try {
  const buildBytes = await readFile(join(work, 'preemption-fixture-result.json'))
  const build = JSON.parse(buildBytes.toString('utf8'))
  assert.equal(build.format, 'chronolog-linux-logical-preemption-fixture/v1')
  assert.equal(build.kernel.export, 'interrupt_user')
  assert.equal(build.kernel.signature, '() -> ()')
  assert.equal(build.user.stateAddress, 1024)
  assert.deepEqual(build.user.stateWords,
    ['parentReady', 'childReady', 'parentDone', 'parentSpins', 'childSpins', 'result', 'waitStatus'])
  const prepared = await prepareAutomaticUserProbe(work, options['--binaryen'], options['--compiler'],
    { fixture: 'logical-preemption' })
  assert.equal(hash(buildBytes), prepared.manifest.fixture.buildResultSha256,
    'Fixture read before preparation differs from the exact prepared fixture binding')
  await assertLoadedRecipesUnchanged()
  const { createContinuationWorkMeter } = await import(pathToFileURL(meterPath).href)
  const threadInfo = build.kernelBuild.abi.threadInfo
  assert.deepEqual(threadInfo.runningCpu, { offset: 16, type: 'i32' })
  assert.deepEqual(threadInfo.execCount, { offset: 32, type: 'u32' })
  assert.deepEqual(threadInfo.inUserContext, { offset: 36, type: 'u8', size: 1 })
  const execution = {
    createMeter: createContinuationWorkMeter, implementationSha256: hash(await readFile(meterPath)),
    policy: { fuelPolicy: 'per-transition', maxFuel: 1_000_000_000, taskSliceFuel: 100_000,
      maxCounterBytes: 32, maxTasks: 128 },
    preemptExport: build.kernel.export,
    userInterruptABI: { runningCpuOffset: threadInfo.runningCpu.offset,
      execCountOffset: threadInfo.execCount.offset, inUserContextOffset: threadInfo.inUserContext.offset },
  }
  const configuration = await automaticUserConfiguration(prepared, work, execution,
    { bootTaskAddress: null, guestSliceFuel: execution.policy.taskSliceFuel })
  const unpausedAllowance = 900_000_000
  const bootAllowance = 1_000_000

  const probeState = snapshot => {
    const userTasks = snapshot.tasks.filter(task => task.user !== null)
    assert.ok(userTasks.length >= 1 && userTasks.length <= 2, 'The fixture admits one parent and one CLONE_VM child')
    const memoryId = userTasks[0].user.memoryId
    assert.ok(userTasks.every(task => task.user.memoryId === memoryId), 'CLONE_VM contexts lost their memory alias')
    assert.equal(new Set(userTasks.map(task => task.user.imageId)).size, userTasks.length,
      'Shared guest memory must not merge per-instance continuation state')
    const image = snapshot.memories.find(memory => memory.id === memoryId)
    assert.ok(image)
    const bytes = Buffer.from(image.bytes, 'base64')
    const words = build.user.stateWords.map((_name, index) => bytes.readUInt32LE(build.user.stateAddress + 4 * index))
    return { state: Object.fromEntries(build.user.stateWords.map((name, index) => [name, words[index]])),
      memoryId, userTaskIds: userTasks.map(task => task.id), imageIds: userTasks.map(task => task.user.imageId) }
  }
  const observation = machine => {
    const snapshot = parseUserProbe(machine.snapshot())
    return { ...probeState(snapshot), guestSha256: hash(stringifyUserProbe(guestProjection(machine.guestProjection(), snapshot))),
      work: snapshot.work, termination: snapshot.host.termination,
      trace: snapshot.host.trace, snapshotSha256: hash(stringifyUserProbe(snapshot)) }
  }
  const checkCompletion = observed => {
    assert.deepEqual(observed.termination && { reason: observed.termination.reason }, { reason: 0 })
    assert.equal(observed.userTaskIds.length, 2)
    for (const name of ['parentReady', 'childReady', 'parentDone', 'result']) assert.equal(observed.state[name], 1, name)
    assert.equal(observed.state.waitStatus, 7 << 8)
    assert.ok(observed.state.parentSpins > 0 || observed.state.childSpins > 0,
      'The real CPU-only handshake must have entered at least one wait loop')
    const entered = observed.trace.filter(event => event.kind === 'frame-enter' && event.frame.descriptor.kind === 'preemption')
    const returned = observed.trace.filter(event => event.kind === 'preemption-return')
    assert.ok(entered.length > 0, 'No real Linux user-preemption entry was executed')
    assert.equal(returned.length, entered.length, 'A preemption frame was lost or returned twice')
    assert.equal(new Set(returned.map(event => event.frameId)).size, returned.length,
      'A resumed host postlude ran more than once')
    for (const event of entered) assert.equal(returned.filter(item => item.frameId === event.frame.id && item.taskId === event.taskId).length, 1)
    for (const task of observed.work.tasks) assert.equal(BigInt(task.completedSlices),
      BigInt(returned.filter(event => event.taskId === task.id).length), 'Slice completion must follow the actual preemption return')
    return { entered: entered.length, returned: returned.length,
      byTask: observed.userTaskIds.map(id => ({ id, returned: returned.filter(event => event.taskId === id).length })) }
  }
  const sameGuestAndSlices = (actual, expected) => {
    checkCompletion(actual)
    assert.equal(actual.guestSha256, expected.guestSha256, 'Machine checkpoint allowances changed guest memory or observable host effects')
    assert.deepEqual(actual.state, expected.state)
    for (const kind of ['kernel', 'user', 'host']) assert.equal(actual.work.byKind[kind], expected.work.byKind[kind],
      `Machine checkpoints changed the ${kind} debit`)
    assert.deepEqual(actual.work.tasks, expected.work.tasks, 'Machine checkpoints refilled a persistent Linux task slice')
  }
  const coldStep = async (holder, name, allowance) => {
    await saveSeed(name, holder.machine)
    const retained = live(holder).step(allowance)
    const expectedHash = hash(live(holder).snapshot())
    holder.machine = null
    collect()
    holder.machine = createMachine(configuration, await loadSeed(name))
    assert.equal(hash(live(holder).snapshot()), seeds[name].sha256, 'Fresh restore changed the checkpoint')
    const restored = live(holder).step(allowance)
    assert.deepEqual(restored, retained, 'Fresh restore changed the next quantum outcome')
    assert.equal(hash(live(holder).snapshot()), expectedHash, 'Fresh restore changed the complete successor')
    collect()
    return restored
  }

  // Discover the prefix dynamically. Replaying only that prefix gives every
  // schedule a common checkpoint immediately before any native user work.
  // The discovery allowance is finite even if the first user call spins.
  phase = 'discovering the source-built Linux boot prefix'
  process.stderr.write(`${phase}\n`)
  const holder = /** @type {Holder} */ ({ machine: createMachine(configuration) })
  activeHolder = holder
  let prefixSteps = 0, prefixOutcome
  for (; prefixSteps < 8192; prefixSteps++) {
    const outcome = live(holder).step(bootAllowance)
    if (outcome.usage.byKind.user > 0) break
    assert.equal(outcome.termination, null, 'The fixture terminated before reaching native user code')
    prefixOutcome = outcome
  }
  assert.ok(prefixSteps < 8192, 'Native user code was not reached within the boot bound')
  holder.machine = null
  collect()
  holder.machine = createMachine(configuration)
  let replayed
  for (let step = 0; step < prefixSteps; step++) {
    replayed = live(holder).step(bootAllowance)
    assert.equal(replayed.usage.byKind.user, 0)
  }
  assert.deepEqual(replayed, prefixOutcome)
  await saveSeed('beforeUser', holder.machine)

  phase = 'running the real Linux preemption reference'
  process.stderr.write(`${phase}\n`)
  for (let step = 0; step < 4096; step++) {
    const outcome = live(holder).step(unpausedAllowance)
    if (outcome.termination === null) await saveParkedPreemption(holder.machine)
    if (outcome.termination !== null) break
    assert.ok(step < 4095, 'Logical user preemption did not complete the CPU-only handshake')
  }
  const reference = observation(holder.machine)
  const referenceFrames = checkCompletion(reference)
  delete reference.trace
  holder.machine = null
  collect()

  phase = 'restoring the pending user slice and the nested Linux interrupt'
  process.stderr.write(`${phase}\n`)
  holder.machine = createMachine(configuration, await loadSeed('beforeUser'))
  let pendingTaskId, pendingSlice
  for (let step = 0; step < 4096; step++) {
    const outcome = live(holder).step(4096)
    assert.equal(outcome.termination, null, 'The fixture completed before exposing its CPU loop')
    if (outcome.status !== 'paused' || outcome.pause?.name !== 'user') continue
    const summary = live(holder).summary()
    const running = summary.tasks.find(item => item.id === outcome.taskId)
    const observed = probeState(parseUserProbe(live(holder).snapshot()))
    if (observed.userTaskIds.length !== 2) continue
    const state = observed.state
    const inWaitLoop = running.user.entry.kind === 'start'
      ? state.parentReady === 1 && state.childReady === 0
      : state.childReady === 1 && state.parentDone === 0
    if (!inWaitLoop) continue
    const task = summary.work.tasks.find(item => item.id === outcome.taskId)
    assert.ok(task)
    const remaining = execution.policy.taskSliceFuel - Number(task.sliceFuelUsed)
    if (remaining > 0) {
      const boundary = live(holder).step(remaining)
      assert.equal(boundary.taskId, outcome.taskId)
      assert.equal(boundary.status, 'paused')
      assert.equal(boundary.pause?.name, 'user')
    }
    const boundary = live(holder).summary()
    pendingTaskId = outcome.taskId
    pendingSlice = boundary.work.tasks.find(item => item.id === pendingTaskId)
    assert.ok(BigInt(pendingSlice.sliceFuelUsed) >= BigInt(execution.policy.taskSliceFuel))
    assert.ok(!hasPreemption(boundary.tasks.find(item => item.id === pendingTaskId)),
      'The seed must stop before invoking the Linux preemption entry')
    await saveSeed('pendingUserSlice', holder.machine)
    break
  }
  assert.ok(seeds.pendingUserSlice)
  const inside = await coldStep(holder, 'pendingUserSlice', 1)
  assert.equal(inside.status, 'paused')
  assert.equal(inside.pause?.name, 'kernel')
  const insideSummary = live(holder).summary()
  assert.ok(hasPreemption(insideSummary.tasks.find(task => task.id === pendingTaskId)))
  assert.deepEqual(insideSummary.work.tasks.find(task => task.id === pendingTaskId), pendingSlice,
    'Entering or checkpointing the kernel cannot acknowledge a still-pending slice')
  await saveSeed('preemptKernelPause', holder.machine)
  let outcome = await coldStep(holder, 'preemptKernelPause', 3072)
  for (let step = 0; outcome.termination === null && step < 4096; step++) {
    await saveParkedPreemption(holder.machine)
    outcome = live(holder).step(seeds.preemptWait ? unpausedAllowance : 3072)
  }
  const targeted = observation(holder.machine)
  sameGuestAndSlices(targeted, reference)
  const targetedEvidence = { guestSha256: targeted.guestSha256, pendingTaskId, pendingSlice,
    work: targeted.work, restoredTransitions: 2 }
  holder.machine = null
  collect()
  assert.ok(seeds.preemptWait, 'The fixture must park inside the actual user-preemption frame')

  phase = 'varying machine checkpoints independently of Linux task slices'
  process.stderr.write(`${phase}\n`)
  const cases = []
  for (const [index, schedule] of [[16384, 32768, 8192], [32768, 12288]].entries()) {
    holder.machine = createMachine(configuration, await loadSeed('beforeUser'))
    let paused = 0, restoredTransitions = 0
    for (let step = 0; step < 8192; step++) {
      let outcome = live(holder).step(schedule[step % schedule.length])
      if (outcome.status === 'paused') {
        paused++
        if (paused === 17 || paused === 71) {
          outcome = await coldStep(holder, `schedule${index}-pause${paused}`, schedule[(step + 1) % schedule.length])
          restoredTransitions++
          if (outcome.status === 'paused') paused++
          step++
        }
      }
      if (outcome.termination !== null) break
      assert.ok(step < 8191, 'Bounded machine checkpoint schedule did not finish')
    }
    const actual = observation(holder.machine)
    sameGuestAndSlices(actual, reference)
    cases.push({ schedule, paused, restoredTransitions, guestSha256: actual.guestSha256,
      state: actual.state, work: actual.work })
    holder.machine = null
    collect()
  }

  phase = 'restoring wait and notification inside the preemption frame'
  holder.machine = createMachine(configuration, await loadSeed('preemptWait'))
  {
    const summary = live(holder).summary()
    const parked = summary.tasks.find(task => task.pending?.kind === 'atomic' && hasPreemption(task))
    assert.ok(parked && parked.suspendedInstances.includes('user') && parked.suspendedInstances.includes('kernel'))
    const counter = summary.work.tasks.find(task => task.id === parked.id)
    assert.ok(counter && BigInt(counter.sliceFuelUsed) >= BigInt(execution.policy.taskSliceFuel))
  }
  outcome = await coldStep(holder, 'preemptWait', 3072)
  for (let step = 0; outcome.termination === null && step < 4096; step++) outcome = live(holder).step(unpausedAllowance)
  const afterWait = observation(holder.machine)
  sameGuestAndSlices(afterWait, reference)
  holder.machine = null
  collect()
  const rejectCorruptCheckpoint = async (seedName, mutate) => {
    let corrupted = parseUserProbe(await loadSeed(seedName))
    const task = corrupted.tasks.find(item => item.id === corrupted.host.activeInvocation.taskId)
    assert.ok(task)
    if (seedName === 'preemptKernelPause') assert.ok(task.preemption)
    mutate(corrupted, task)
    let checkpoint = /** @type {string | undefined | null} */ (stringifyUserProbe(corrupted))
    corrupted = null
    collect()
    assert.throws(() => createMachine(configuration, checkpoint ?? undefined), /AUTOMATIC_MACHINE_SNAPSHOT_/)
    checkpoint = null
    collect()
  }
  await rejectCorruptCheckpoint('preemptKernelPause', (_snapshot, task) => {
    const index = task.frames.findIndex(frame => frame.descriptor.kind === 'preemption')
    assert.ok(index >= 0)
    task.frames.splice(index, 1)
  })
  await rejectCorruptCheckpoint('preemptKernelPause', (_snapshot, task) => { task.user.imageId++ })
  await rejectCorruptCheckpoint('preemptKernelPause', (_snapshot, task) => { task.preemption.eventId++ })
  // Saved kernel-memory fault controls are omitted from current qualification.
  // Keep the separately published historical observations unchanged.

  phase = 'bounding the counterfactual with user preemption disabled'
  process.stderr.write(`${phase}\n`)
  const disabled = { ...configuration, execution: { ...execution, preemptExport: undefined } }
  // This is a separate, correctly bound machine. A checkpoint cannot switch its
  // pinned scheduling behavior by turning off the export after restoration.
  {
    const checkpoint = await loadSeed('pendingUserSlice')
    assert.throws(() => createMachine(disabled, checkpoint), /Expected values|binding|Binding|SNAPSHOT_BINDING/)
  }
  collect()
  const bootSpinner = boundConfiguration => {
    holder.machine = createMachine(boundConfiguration)
    for (let step = 0; step < prefixSteps; step++) assert.equal(live(holder).step(bootAllowance).usage.byKind.user, 0)
    for (let step = 0; step < 256; step++) {
      const outcome = live(holder).step(8192)
      assert.equal(outcome.termination, null)
      if (outcome.status !== 'paused' || outcome.pause?.name !== 'user') continue
      const observed = observation(holder.machine)
      if (observed.userTaskIds.length === 2 && observed.state.parentReady + observed.state.childReady === 1)
        return { state: observed.state, work: observed.work, taskId: outcome.taskId }
    }
    assert.fail('Disabled preemption did not reach the fixed CPU-only wait loop')
  }
  const referenceUserFuel = BigInt(reference.work.byKind.user)
  const spinnerAllowance = Math.max(8192, Number((referenceUserFuel + 63n) / 64n))
  assert.ok(Number.isSafeInteger(spinnerAllowance) && spinnerAllowance <= execution.policy.maxFuel)
  const spinnerQuantumBound = 256
  const runSpinner = start => {
    let userFuel = BigInt(start.work.byKind.user)
    for (let step = 0; step < spinnerQuantumBound; step++) {
      const outcome = live(holder).step(spinnerAllowance)
      assert.equal(outcome.status, 'paused')
      assert.equal(outcome.pause?.name, 'user')
      assert.equal(outcome.taskId, start.taskId)
      assert.equal(outcome.termination, null)
      userFuel += BigInt(outcome.usage.byKind.user)
      if (step + 1 >= 64 && userFuel >= referenceUserFuel)
        return { quanta: step + 1, userFuel: userFuel.toString() }
    }
    assert.fail('Disabled-preemption control did not reach the positive reference work within its finite bound')
  }
  const stalledStart = bootSpinner(disabled)
  const stalledRun = runSpinner(stalledStart)
  const stalled = observation(holder.machine)
  assert.equal(stalled.state.result, 0)
  assert.equal(stalled.state.parentDone, 0)
  assert.equal(stalled.state.waitStatus, 0)
  assert.equal(stalled.state.parentReady, stalledStart.state.parentReady)
  assert.equal(stalled.state.childReady, stalledStart.state.childReady)
  assert.ok(stalled.state.parentSpins > stalledStart.state.parentSpins || stalled.state.childSpins > stalledStart.state.childSpins)
  assert.ok(stalled.work.tasks.some(task => BigInt(task.sliceFuelUsed) >= BigInt(execution.policy.taskSliceFuel)))
  assert.ok(stalled.work.tasks.every(task => task.completedSlices === '0'))
  assert.ok(!stalled.trace.some(event => event.kind === 'preemption-return'))
  assert.ok(BigInt(stalled.work.byKind.user) >= referenceUserFuel)
  const counterfactual = { status: 'paused', extraBoundedQuanta: stalledRun.quanta, quantumFuel: spinnerAllowance,
    minimumQuanta: 64, finiteQuantumBound: spinnerQuantumBound, referenceUserFuel: referenceUserFuel.toString(),
    achievedUserFuel: stalledRun.userFuel,
    before: stalledStart, after: { state: stalled.state, work: stalled.work },
    checkpointSha256: stalled.snapshotSha256, noOtherUserContextProgress: true }
  holder.machine = null
  collect()

  phase = 'rejecting hard-cap exhaustion after valid native user progress'
  process.stderr.write(`${phase}\n`)
  const largestObserved = maximumSuccessfulTransitionFuel
  const reserve = Math.max(1_000_000, Math.ceil(largestObserved / 20))
  const hardCap = largestObserved + reserve
  assert.ok(hardCap < execution.policy.maxFuel, 'The failure control must use a strictly smaller bound')
  const hardPolicy = { ...execution.policy, maxFuel: hardCap }
  const hardConfiguration = { ...disabled, execution: { ...disabled.execution, policy: hardPolicy } }
  // This cap is bound at creation, never spliced into an existing checkpoint.
  // Boot and 64 accepted quanta demonstrate that it supports real execution.
  const hardStart = bootSpinner(hardConfiguration)
  const hardRun = runSpinner(hardStart)
  const beforeFailure = observation(holder.machine)
  assert.equal(beforeFailure.guestSha256, stalled.guestSha256,
    'Spare hard budget must not alter the accepted spinner prefix')
  assert.ok(beforeFailure.state.parentSpins > hardStart.state.parentSpins ||
    beforeFailure.state.childSpins > hardStart.state.childSpins)
  await saveSeed('beforeHardFailure', holder.machine)
  const failure = live(holder).advance({ maxFuel: hardCap, quantumFuel: hardCap })
  assert.equal(failure.status, 'failed')
  assert.equal(failure.successor, null)
  assert.match(String(failure.error), /FUEL/)
  assert.throws(() => live(holder).snapshot(), /FAILED_NO_SUCCESSOR/)
  assert.throws(() => live(holder).step(1), /FAILED_NO_SUCCESSOR/)
  assert.equal(hash(await loadSeed('beforeHardFailure')), seeds.beforeHardFailure.sha256,
    'Failed execution changed its accepted predecessor bytes')
  holder.machine = null
  collect()
  holder.machine = createMachine(hardConfiguration, await loadSeed('beforeHardFailure'))
  assert.equal(hash(live(holder).snapshot()), seeds.beforeHardFailure.sha256,
    'Fresh hard-failure retry changed its predecessor before executing')
  const retried = live(holder).step(spinnerAllowance)
  assert.equal(retried.status, 'paused')
  assert.equal(retried.taskId, hardStart.taskId)
  assert.equal(retried.pause?.name, 'user')
  assert.equal(retried.termination, null)
  const retrySuccessorSha256 = hash(live(holder).snapshot())
  const hardFailure = { policy: hardPolicy, largestSuccessfulTransitionFuel: largestObserved, reserve,
    acceptedSpinnerQuanta: hardRun.quanta, acceptedSpinnerQuantumFuel: spinnerAllowance,
    acceptedUserFuel: hardRun.userFuel, acceptedGuestSha256: beforeFailure.guestSha256,
    acceptedState: beforeFailure.state, predecessorSha256: seeds.beforeHardFailure.sha256,
    failedQuantumFuel: hardCap, error: failure.error, successor: null,
    captureAndFurtherAdvanceRejected: true, predecessorUnchanged: true,
    retryFromPredecessor: { status: retried.status, taskId: retried.taskId, quantumFuel: spinnerAllowance,
      userFuelUsed: retried.usage.byKind.user, successorSha256: retrySuccessorSha256 } }
  holder.machine = null
  collect()

  await assertLoadedRecipesUnchanged()
  assert.equal(hash(await readFile(meterPath)), execution.implementationSha256, 'Work meter changed during execution; rerun')
  const result = {
    format: 'chronolog-native-preemption-continuation-probe-result/v1', status: 'passed',
    programManifest: prepared.manifest, fixtureRecordSha256: hash(buildBytes),
    recipeSha256, hostAdapterSha256, admissionSha256, bootRecipeSha256,
    meterSha256: execution.implementationSha256, policy: execution.policy,
    preemptionExport: execution.preemptExport, userInterruptABI: execution.userInterruptABI,
    scheduling: 'Each persistent slice services a user interrupt; Linux switches tasks when its timer/scheduler requires it.',
    prefixSteps, bootAllowance,
    checkpoints: Object.fromEntries(Object.entries(seeds).map(([name, value]) => [name, { sha256: value.sha256 }])),
    reference, referenceFrames, targeted: targetedEvidence, cases, counterfactual, hardFailure,
    checks: { sourceBuiltPatchedLinux: true, cpuOnlyUserWaitLoops: true, kernelSelectedScheduling: true,
      noSyntheticYieldSyscall: true, boundedDisabledPreemptionStalls: true, sharedMemoryAliasAfterRestore: true,
      distinctPerContextContinuations: true, pendingSliceAtUserPoll: true, pauseInsidePreemption: true,
      waitNotifyInsidePreemption: true, preemptionPostludesOnce: true, exactColdSuccessors: true,
      scheduleIndependentGuestWork: true, persistentTaskSlice: true, missingHostFrameRejected: true,
      changedHostImageRejected: true, duplicateInterruptEventRejected: true, changedKernelExecCountRejected: null,
      changedUserContextRejected: null,
      sharedHardTransitionCap: true, hardFailureAfterRealProgress: true, hardFailureNoSuccessor: true,
      irqEntryRcuDebugQualified: false, userContextTrackingQualified: false, privateEndlessParentPrefixQualified: false,
      signalsQualified: false, userExecQualified: false, arbitraryThreadStacksQualified: false,
      acceptedDerivationProfile: false, untrustedSnapshotAdmission: false, fullHostStateCoverage: false,
      sharedStandardFuelInstrumentation: true, dirtyPageCheckpoints: false },
    unrunControls: ['saved-kernel-exec-count-memory-fault', 'saved-kernel-user-context-memory-fault'].map(name => ({ name,
      status: 'not-run', reason: 'Active qualification uses ordinary error paths and positive restore conformance; saved-memory fault alteration is omitted.' })),
  }
  await writeFile(resultFile, stringifyUserProbe(result, 2) + '\n')
  process.stdout.write(stringifyUserProbe(result, 2) + '\n')
} catch (error) {
  let summary
  try { summary = activeHolder?.machine?.summary() } catch { /* A failed meter cannot be inspected again. */ }
  const result = { format: 'chronolog-native-preemption-continuation-probe-result/v1', status: 'blocked', phase,
    error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined,
    summary }
  await writeFile(resultFile, stringifyUserProbe(result, 2) + '\n')
  process.stderr.write(stringifyUserProbe(result, 2) + '\n')
  process.exitCode = 1
}
