// SPDX-License-Identifier: MIT
// Automatic interruption adapter for the exact real-kernel/raw-C fixture.
// One transition ledger spans all modules, tasks, and semantic host work.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { admitAutomaticMachineSnapshot, NATIVE_SNAPSHOT_ADMISSION_FORMAT, NATIVE_SNAPSHOT_LIMITS } from './kernel-snapshot-admission.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
export const stringifyUserProbe = (value, space) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { bigint: String(item) } : item, space)
export const parseUserProbe = value => JSON.parse(value, (_key, item) => item?.bigint !== undefined ? BigInt(item.bigint) : item)
const clone = value => parseUserProbe(stringifyUserProbe(value))
const page = 65_536
const HALT = Symbol('intentional kernel task termination')
const REPLACED = Symbol('successful native executable replacement')
const defaultMaximumImageBytes = 64 * 1024 * 1024
const maximumControlBytes = 160 * 1024 * 1024
const maxHostCalls = 200_000
const maxTasks = 128
const automaticFormat = 'chronolog-native-automatic-machine-probe/v1'
const adapterSha256 = hash(readFileSync(new URL(import.meta.url)))
const admissionSha256 = hash(readFileSync(new URL('./kernel-snapshot-admission.mjs', import.meta.url)))

// Every target crossed by one paid poll observes that same complete state.
// Returning a group prevents adjacent targets from drifting to later polls.
export function reachedUserWorkFrontier(targets, next, userFuel) {
  const reached = []
  while (next < targets.length && userFuel >= BigInt(targets[next])) {
    reached.push({ index: next, targetUserFuel: targets[next] })
    next++
  }
  return reached.length === 0 ? null : { ...reached[0], userFuel, reached }
}

/** @param {{ programs?: any, boot?: any, execution?: any }} config @param {string} [snapshotText] */
export function createAutomaticUserMachine({ programs, boot, execution }, snapshotText) {
  const format = execution ? 'chronolog-native-scheduled-machine-probe/v1' : automaticFormat
  const workPolicy = execution ? clone(execution.policy) : null
  const preemptExport = execution?.preemptExport ?? null
  const userInterruptABI = execution?.userInterruptABI ? clone(execution.userInterruptABI) : null
  // A signal callback crosses the real kernel/user boundary before its outer
  // interrupt call returns. Keep that event live, but acknowledge its serviced
  // slice at this user resumption so handler work can request another slice.
  const userReentry = execution?.userReentry ?? null
  assert.ok(userReentry === null || userReentry === 'signals/v1' || userReentry === 'signals-exec/v1',
    'Unknown native user-reentry profile')
  const execReentry = userReentry === 'signals-exec/v1'
  // The original qualification reads a halted child's last memory as evidence.
  // Reclamation changes observable state and the work charged to the machine.
  const releaseOnHalt = execution?.releaseOnHalt ?? false
  assert.ok(releaseOnHalt === false || (releaseOnHalt === true && execReentry),
    'Image release requires the executable-reentry profile')
  // Private parent + old child + replacement child coexist until exec unwinds.
  const maximumImageBytes = execReentry ? 80 * 1024 * 1024 : defaultMaximumImageBytes
  if (userReentry !== null) assert.ok(execution && userInterruptABI, 'Signal reentry requires the reviewed user-entry ABI')
  // An audited finite-prefix fixture may name semantic user-work frontiers.
  // These are part of the machine identity, independent of the executor's
  // checkpoint allowance. They observe the first paid user poll at or beyond
  // each frontier without delivering a guest event or advancing guest time.
  const userWorkFrontiers = execution?.userWorkFrontiers === undefined ? null : clone(execution.userWorkFrontiers)
  if (userWorkFrontiers !== null) {
    assert.ok(Array.isArray(userWorkFrontiers) && userWorkFrontiers.length > 0 && userWorkFrontiers.length <= 64)
    assert.ok(userWorkFrontiers.every((value, index) => Number.isSafeInteger(value) && value > 0 &&
      (index === 0 || value > userWorkFrontiers[index - 1])), 'User-work frontiers must increase within the bounded inventory')
  }
  const userInitializerAddress = boot.userInitializerAddress ?? 1412
  assert.equal(programs.kernel.maxMemoryBytes, boot.maximumPages * page)
  assert.equal(programs.user.maxMemoryBytes, 256 * page)
  if (execReentry) {
    assert.ok(programs.replacement, 'The exec profile requires a distinct pinned replacement module')
    assert.notEqual(programs.replacement.sourceHash, programs.user.sourceHash)
    assert.equal(programs.replacement.maxMemoryBytes, programs.user.maxMemoryBytes)
    assert.equal(programs.replacement.stackPages, programs.user.stackPages)
    assert.equal(programs.replacement.constructorFuelLimit, programs.user.constructorFuelLimit)
    assert.ok(Number.isSafeInteger(boot.replacementInitializerAddress) && boot.replacementInitializerAddress >= 0)
  }
  assert.ok(Number.isSafeInteger(boot.guestSliceFuel) && boot.guestSliceFuel > 0)
  assert.ok(Number.isSafeInteger(userInitializerAddress) && userInitializerAddress >= 0 && userInitializerAddress % 4 === 0)
  if (execution) {
    assert.match(execution.implementationSha256, /^[0-9a-f]{64}$/)
    assert.equal(workPolicy.taskSliceFuel, boot.guestSliceFuel)
    assert.ok(preemptExport === null || typeof preemptExport === 'string')
    if (preemptExport !== null) {
      assert.equal(preemptExport, 'interrupt_user', 'Only the audited user-interrupt entry is supported')
      assert.deepEqual(userInterruptABI, { runningCpuOffset: 16, execCountOffset: 32, inUserContextOffset: 36 },
        'The user-interrupt task layout must match the pinned kernel static assertions')
    }
  }
  const programSpec = code => ({ hash: code.hash, sourceHash: code.sourceHash,
    transform: code.transform, maxMemoryBytes: code.maxMemoryBytes, maxFuelDebit: code.maxFuelDebit,
    constructorFuelLimit: code.constructorFuelLimit, stackPages: code.stackPages, stackExport: code.stackExport,
    globals: code.globals, mutable: code.mutable, fuelImport: code.fuelImport, depthImport: code.depthImport,
    pollImport: code.pollImport, pollEnabledExport: code.pollEnabledExport })
  const binding = hash(stringifyUserProbe({
    format, adapterSha256, snapshotAdmission: NATIVE_SNAPSHOT_ADMISSION_FORMAT, admissionSha256,
    kernel: programs.kernel.hash, user: programs.user.hash,
    programSpecs: { kernel: programSpec(programs.kernel), user: programSpec(programs.user),
      ...(execReentry ? { replacement: programSpec(programs.replacement) } : {}) },
    deviceTree: hash(boot.deviceTree), initcpio: hash(boot.initcpio), initramfs: hash(boot.initramfs),
    initialPages: boot.initialPages, initcpioAddress: boot.initcpioAddress,
    maximumPages: boot.maximumPages, bootTaskAddress: boot.bootTaskAddress,
    clock: boot.clock, userMinimumPages: 2, userMaximumPages: 256,
    maximumImageBytes, maximumControlBytes, maxHostCalls, maxTasks, guestSliceFuel: boot.guestSliceFuel,
    userInitializerAddress,
    ...(execReentry ? { replacementInitializerAddress: boot.replacementInitializerAddress } : {}),
    execution: execution ? { implementationSha256: execution.implementationSha256,
      policy: workPolicy, preemptExport, userInterruptABI,
      ...(userReentry === null ? {} : { userReentry }),
      ...(releaseOnHalt ? { releaseOnHalt } : {}),
      ...(userWorkFrontiers === null ? {} : { userWorkFrontiers }),
      overheadSchedule: 'chronolog-native-image-work/v1' } : null,
  }))
  const snapshot = snapshotText === undefined ? undefined : admitAutomaticMachineSnapshot(snapshotText, {
    format, binding, programs, boot, execution, limits: { maximumImageBytes, maximumControlBytes, maxHostCalls, maxTasks },
  })
  if (snapshot) { assert.equal(snapshot.format, format); assert.equal(snapshot.binding, binding, 'AUTOMATIC_MACHINE_SNAPSHOT_BINDING') }
  const host = snapshot ? snapshot.host : {
    clockReads: 0n, clockAdvanceNs: 0n, waitSerial: 0, frameSerial: 0,
    hostCalls: 0, dispatches: 0, nextMemory: 1, nextImage: 1,
    trace: [], console: [], termination: null,
    activeInvocation: { taskId: -1, kind: 'boot' },
    instructionFuel: 0n, hostFuel: 0n, userWork: {},
    ...(userWorkFrontiers === null ? {} : { frontiers: { next: 0, userFuel: 0n } }),
    ...(boot.bootTaskAddress == null ? { bootstrapTaskAddress: null } : {}),
  }
  const meter = execution ? execution.createMeter(workPolicy, snapshot?.work) : null
  let lastUsage = snapshot?.lastUsage ?? null
  const fuel = new WebAssembly.Global({ value: 'i64', mutable: true }, 0n)
  let transition = null
  let poison = null
  let restoring = snapshot !== undefined
  let normalizing = false
  let lastRemaining = 0n
  const machineStats = snapshot?.machineStats ?? {
    transitions: 0, automaticStops: 0, kernelStops: 0, userStops: 0, ownershipWindowStops: 0, lastTransition: null,
  }
  const memories = new Map()
  const memoryRecords = snapshot?.memories ?? [{ id: 'kernel', pages: boot.initialPages, maximumPages: boot.maximumPages, bytes: null }]
  assert.ok(memoryRecords.reduce((sum, item) => sum + item.maximumPages * page, 0) <= maximumImageBytes,
    'Aggregate guest-memory capacity exceeds the fixture bound')
  for (const record of memoryRecords) {
    assert.ok(record.pages * page <= maximumImageBytes)
    memories.set(record.id, { maximumPages: record.maximumPages,
      memory: new WebAssembly.Memory({ initial: record.pages, maximum: record.maximumPages, shared: true }) })
  }
  const kernelMemory = memories.get('kernel').memory
  const tasks = snapshot ? snapshot.tasks.map(task => ({ ...task, kernel: undefined, userInstance: undefined,
    depthGlobal: new WebAssembly.Global({ value: 'i32', mutable: true }, task.depth),
    active: [], frameCursor: 0, yielding: false })) : []
  const main = snapshot ? { ...snapshot.main, kernel: undefined, userInstance: undefined,
    depthGlobal: new WebAssembly.Global({ value: 'i32', mutable: true }, snapshot.main.depth), active: [], frameCursor: 0, yielding: false }
    : newTask(-1, { kind: 'boot' }, 0, null)
  const liveControlBytes = () => [main, ...tasks].reduce((sum, task) => sum +
    (task.kernel ? programs.kernel.stackPages * page : 0) + (task.userInstance ? programs.user.stackPages * page : 0) +
    (task.replacementInstance ? programs.user.stackPages * page : 0), 0)
  const trace = event => {
    assert.ok(++host.hostCalls <= maxHostCalls, 'Fixture host-operation limit exceeded')
    host.trace.push({ ...event, work: host.instructionFuel + host.hostFuel })
  }
  const clockNow = () => boot.clock.epochNs + host.clockReads * boot.clock.incrementPerReadNs + host.clockAdvanceNs
  const chargeHost = (amount, label) => {
    assert.ok(Number.isSafeInteger(amount) && amount >= 0)
    if (restoring && !normalizing) return
    assert.ok(transition || restoring, `Semantic host operation outside a transition: ${label}`)
    assert.equal(fuel.value, lastRemaining, 'An instruction charge bypassed its automatic poll')
    const cost = BigInt(amount)
    fuel.value -= cost
    lastRemaining = fuel.value
    if (!restoring) {
      host.hostFuel += cost
      meter?.debit({ kind: 'host', units: amount })
    }
    if (fuel.value < 0n) throw new Error(`AUTOMATIC_MACHINE_FUEL_EXHAUSTED:host:${label}`)
  }
  const settleInstructions = (task, name) => {
    if (restoring) { lastRemaining = fuel.value; return }
    const debit = lastRemaining - fuel.value
    assert.ok(debit >= 0n, 'Guest execution replenished the shared ledger')
    lastRemaining = fuel.value
    host.instructionFuel += debit
    if (meter) {
      assert.ok(debit <= BigInt(Number.MAX_SAFE_INTEGER))
      meter.debit({ kind: name, units: Number(debit), taskId: task.id })
    }
    if (name === 'user') {
      const state = host.userWork[task.id] ??= { fuel: 0n, slices: 0n, remainder: 0n }
      state.fuel += debit
      state.slices = state.fuel / BigInt(boot.guestSliceFuel)
      state.remainder = state.fuel % BigInt(boot.guestSliceFuel)
      if (userWorkFrontiers !== null) host.frontiers.userFuel += debit
    }
  }
  const bytesIn = (memory, pointer, length) => {
    const at = pointer >>> 0, size = length >>> 0
    return at <= memory.buffer.byteLength - size ? new Uint8Array(memory.buffer, at, size) : null
  }
  const word = pointer => {
    const bytes = bytesIn(kernelMemory, pointer, 4)
    assert.ok(bytes && bytes.byteOffset % 4 === 0, 'Invalid kernel word')
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0, true)
  }
  const currentTaskExport = programs.kernel.mutable.find(item => item.internal === 'current_task').exported
  const kernelStackPointerExport = execReentry
    ? programs.kernel.mutable.find(item => item.internal === '__stack_pointer').exported : null
  const instanceFor = (task, name) => name === 'kernel' ? task.kernel : task.userInstance
  const codeFor = (name, image) => name === 'user' && execReentry ? programs[image.program] : programs[name]
  const readInstance = (instance, name, image) => ({
    globals: codeFor(name, image).globals.map(key => [key, instance.exports[key].value]),
    stack: Buffer.from(new Uint8Array(instance.exports[codeFor(name, image).stackExport].buffer)).toString('base64'),
  })
  const restoreInstance = (instance, name, saved, image) => {
    assert.deepEqual(saved.globals.map(([key]) => key), codeFor(name, image).globals)
    for (const [key, value] of saved.globals) instance.exports[key].value = value
    const stack = Buffer.from(saved.stack, 'base64')
    assert.equal(stack.length, codeFor(name, image).stackPages * page)
    new Uint8Array(instance.exports[codeFor(name, image).stackExport].buffer).set(stack)
  }

  function newTask(id, entry, taskAddress, user) {
    return { id, entry, taskAddress, status: 'new', pending: null, completion: null, frames: [], suspendedInstances: [],
      user, staging: null, pendingImage: null, kernelState: null, userState: null,
      ...(execution ? { preemption: null } : {}),
      ...(userReentry === null ? {} : { interrupts: [] }),
      ...(execReentry ? { replacement: null, userBoundary: null, replacementInstance: undefined } : {}),
      kernel: undefined, userInstance: undefined, depthGlobal: new WebAssembly.Global({ value: 'i32', mutable: true }, 0),
      active: [], frameCursor: 0, yielding: false }
  }
  function allocateUser(copyFrom) {
    const maximumPages = copyFrom === undefined ? 256 : memories.get(copyFrom).maximumPages
    const pages = copyFrom === undefined ? 2 : memories.get(copyFrom).memory.buffer.byteLength / page
    assert.ok([...memories.values()].reduce((sum, item) => sum + item.maximumPages * page, 0) + maximumPages * page <= maximumImageBytes,
      'Aggregate guest-memory capacity exceeds the fixture bound')
    chargeHost(pages * page * (copyFrom === undefined ? 1 : 2), 'user-memory-allocation')
    const id = `user:${host.nextMemory++}`
    const memory = new WebAssembly.Memory({ initial: pages, maximum: maximumPages, shared: true })
    if (copyFrom !== undefined) new Uint8Array(memory.buffer).set(new Uint8Array(memories.get(copyFrom).memory.buffer))
    memories.set(id, { memory, maximumPages })
    return id
  }
  function releaseIfUnused(id) {
    const referenced = [main, ...tasks].some(task =>
      [task.user, task.pendingImage, task.replacement?.user].some(image => image?.memoryId === id))
    if (!referenced) assert.ok(memories.delete(id), 'Missing retired user memory')
  }
  function enter(task, name, fn) {
    task.active.push(name)
    try { return fn() } finally { assert.equal(task.active.pop(), name) }
  }
  function beginUnwind(task, pending) {
    assert.equal(task.pending, null)
    task.pending = pending
    task.yielding = true
    task.suspendedInstances = [...new Set(task.active)]
    assert.ok(task.suspendedInstances.length > 0)
    for (const name of task.suspendedInstances) {
      const instance = instanceFor(task, name)
      const stack = instance.exports[codeFor(name, task.user).stackExport]
      new Uint8Array(stack.buffer).fill(0)
      const view = new DataView(stack.buffer)
      view.setUint32(0, 8, true); view.setUint32(4, stack.buffer.byteLength, true)
      instance.exports.asyncify_start_unwind(0)
    }
  }
  function stopRewind(task) {
    for (const name of new Set(task.active)) instanceFor(task, name).exports.asyncify_stop_rewind()
  }
  function userInterruptBoundary(task) {
    assert.ok(task.user, 'Only a live user context can request scheduling')
    assert.equal(word(task.taskAddress + userInterruptABI.runningCpuOffset), 0,
      'User scheduling entry requires Linux CPU ownership')
    assert.equal(task.kernel.exports[currentTaskExport].value >>> 0, task.taskAddress)
    const context = bytesIn(kernelMemory, task.taskAddress + userInterruptABI.inUserContextOffset, 1)
    assert.ok(context && context[0] === 1, 'User scheduling entry requires the kernel USER context')
    return word(task.taskAddress + userInterruptABI.execCountOffset) >>> 0
  }
  function poll(task, name) {
    const rewinding = !normalizing && instanceFor(task, name)?.exports.asyncify_get_state() === 2
    const resumePreemption = rewinding && name === 'user' &&
      task.frames[task.frameCursor]?.descriptor.kind === 'preemption'
    // A user poll can itself own a suspended kernel invocation. Recreate that
    // frame first; only the actual saved automatic leaf completes rewind.
    if (rewinding && !resumePreemption) {
      assert.equal(task.pending?.kind, 'automatic')
      assert.equal(task.pending.module, name, 'Missing resumable host frame or changed automatic leaf module')
      assert.deepEqual(task.pending.active, task.active, 'Automatic leaf changed its active module chain')
      task.pending = null
      stopRewind(task)
      // Asyncify already skipped this leaf's original, previously paid debit.
    } else if (!resumePreemption) {
      settleInstructions(task, name)
      if (restoring || normalizing) return
      let frontier = null
      if (name === 'user' && userWorkFrontiers !== null && host.frontiers.next < userWorkFrontiers.length &&
          host.frontiers.userFuel >= BigInt(userWorkFrontiers[host.frontiers.next])) {
        frontier = reachedUserWorkFrontier(userWorkFrontiers, host.frontiers.next, host.frontiers.userFuel)
        host.frontiers.next += /** @type {{ reached: unknown[] }} the condition above reached one */ (frontier).reached.length
      }
      const shouldYield = frontier !== null || (meter ? meter.shouldYield() : fuel.value <= transition.threshold)
      if (shouldYield) {
        const ownerIds = tasks.filter(other => other.status !== 'halted' && word(other.taskAddress + 16) === 0).map(other => other.id)
        beginUnwind(task, { kind: 'automatic', module: name, active: [...task.active], ownerIds,
          ...(frontier === null ? {} : { frontier }) })
        return
      }
    }
    if (name !== 'user' || preemptExport === null) return
    const taskWork = meter.task(task.id)
    if (!resumePreemption && !taskWork.preemptionRequested) return
    assert.ok(task.user, 'Only a live user context can request scheduling')
    let event
    if (userReentry !== null) {
      if (resumePreemption) {
        const descriptor = task.frames[task.frameCursor].descriptor
        event = task.interrupts.find(item => item.eventId === descriptor.eventId)
        assert.ok(event, 'Missing live user interruption during signal rewind')
      } else {
        assert.ok(task.interrupts.length < 32, 'Native user interruption nesting limit exceeded')
        assert.ok(task.interrupts.length === 0 || task.interrupts.at(-1).acknowledged,
          'User code ran before a pending interrupt returned to a user boundary')
        event = { eventId: taskWork.completedSlices + 1n,
          imageId: task.user.imageId, execCount: userInterruptBoundary(task),
          userFuel: taskWork.userFuelUsed, acknowledged: false }
        task.interrupts.push(event)
      }
    } else if (!resumePreemption) {
      assert.equal(task.preemption, null, 'Nested user interruption is not qualified by this fixture')
      const execCount = userInterruptBoundary(task)
      task.preemption = { eventId: taskWork.completedSlices + 1n,
        imageId: task.user.imageId, execCount, userFuel: taskWork.userFuelUsed }
    }
    event ??= task.preemption
    assert.ok(event, 'Missing pending scheduling event')
    if (event.acknowledged) assert.ok(event.eventId <= taskWork.completedSlices,
      'Signal resumption lost its completed scheduling event')
    else {
      assert.ok(taskWork.preemptionRequested, 'Scheduling event lost its task slice')
      assert.equal(event.eventId, taskWork.completedSlices + 1n, 'Scheduling event was already acknowledged')
    }
    assert.equal(event.imageId, task.user.imageId, 'Scheduling event changed executable generation')
    const kernelExecCount = word(task.taskAddress + userInterruptABI.execCountOffset) >>> 0
    // Linux installs the new image and advances exec_count before user.unwind.
    // A cold resume in that interval must reconstruct the acknowledged old
    // interruption so the saved kernel call can reach the retirement boundary.
    // Returning that old call to user code remains forbidden by its postlude.
    const awaitingImageRetirement = resumePreemption && execReentry && event.acknowledged &&
      task.replacement !== null && task.userBoundary?.execCount === event.execCount &&
      kernelExecCount === event.execCount + 1
    assert.ok(kernelExecCount === event.execCount || awaitingImageRetirement,
      'Scheduling event changed kernel executable generation')
    if (event.acknowledged) assert.ok(event.userFuel <= taskWork.userFuelUsed)
    else assert.equal(event.userFuel, taskWork.userFuelUsed, 'User work advanced while its scheduling entry was suspended')
    const entry = task.kernel.exports[preemptExport]
    assert.equal(typeof entry, 'function', 'Pinned user scheduling entry is missing')
    const descriptor = { kind: 'preemption', taskId: task.id, eventId: event.eventId,
      imageId: event.imageId, execCount: event.execCount, userFuel: event.userFuel, phase: 'kernel' }
    withFrame(task, descriptor, () => enter(task, 'kernel', () => entry()), (_result, frame) => {
      assert.equal(userInterruptBoundary(task), event.execCount, 'User-interrupt return changed executable generation')
      if (!event.acknowledged) meter.acknowledgeTaskSlice(task.id)
      if (userReentry !== null) {
        assert.equal(task.interrupts.at(-1), event, 'Interrupt returned past a live nested event')
        task.interrupts.pop()
      } else task.preemption = null
      trace({ kind: 'preemption-return', taskId: task.id, frameId: frame.id, eventId: event.eventId })
    })
  }
  function ledgerImports(task, name) {
    const code = codeFor(name, task.user)
    /** @type {Record<string, Record<string, any>>} */
    const imports = { [code.fuelImport.module]: { [code.fuelImport.name]: fuel } }
    imports[code.depthImport.module] ??= {}
    imports[code.depthImport.module][code.depthImport.name] = task.depthGlobal
    imports[code.pollImport.module] ??= {}
    imports[code.pollImport.module][code.pollImport.name] = () => poll(task, name)
    return imports
  }
  function makeInstance(task, name, imports) {
    const code = codeFor(name, task.user)
    const controlBytes = code.stackPages * page + liveControlBytes()
    assert.ok(controlBytes <= maximumControlBytes, 'Aggregate control-stack capacity exceeds the fixture bound')
    // Restoration performs the pinned constructor only to normalize hidden
    // segment state. Its semantic execution was charged in the original run.
    const savedFuel = fuel.value, savedRemaining = lastRemaining, savedDepth = task.depthGlobal.value
    const constructorLimit = BigInt(code.constructorFuelLimit)
    // Restrict existing credit during construction, then return its unused
    // part. This never renews the transition budget for a new instance.
    const constructorBudget = restoring || savedFuel > constructorLimit ? constructorLimit : savedFuel
    fuel.value = constructorBudget; lastRemaining = constructorBudget
    if (restoring) task.depthGlobal.value = 0
    normalizing = true
    try {
      const merged = { ...imports }
      for (const [module, values] of Object.entries(ledgerImports(task, name))) merged[module] = { ...merged[module], ...values }
      const instance = new WebAssembly.Instance(code.module, merged)
      assert.equal(instance.exports.__chronolog_fuel, fuel, 'A module did not share the machine fuel ledger')
      assert.equal(instance.exports.__chronolog_depth, task.depthGlobal, 'A module did not share its task depth ledger')
      assert.equal(task.depthGlobal.value, restoring ? 0 : savedDepth, 'Constructor leaked call depth')
      assert.ok(fuel.value >= 0n, 'Constructor exceeded its bounded ledger')
      const pollEnabled = /** @type {WebAssembly.Global} */ (instance.exports[code.pollEnabledExport])
      pollEnabled.value = 1
      return instance
    } finally {
      settleInstructions(task, name)
      const used = constructorBudget - fuel.value
      normalizing = false
      if (restoring) {
        fuel.value = savedFuel; lastRemaining = savedRemaining; task.depthGlobal.value = savedDepth
      } else {
        fuel.value = savedFuel - used
        lastRemaining = fuel.value
      }
    }
  }
  function withFrame(task, descriptor, fn, postlude) {
    const rewinding = task.active.some(name => instanceFor(task, name).exports.asyncify_get_state() === 2)
    let frame
    if (rewinding) {
      frame = task.frames[task.frameCursor++]
      assert.ok(frame, 'Missing resumable host frame')
      assert.deepEqual(frame.descriptor, descriptor, 'Host-frame binding changed during rewind')
    } else {
      assert.ok(task.frames.length < NATIVE_SNAPSHOT_LIMITS.maxFramesPerTask, 'Native host frame limit exceeded')
      chargeHost(16, descriptor.kind)
      frame = { id: ++host.frameSerial, descriptor }
      task.frames.push(frame)
      trace({ kind: 'frame-enter', taskId: task.id, frame: clone(frame) })
    }
    const result = fn()
    if (task.yielding) return result // Deferred postlude; this is not a real return.
    assert.equal(task.frames.at(-1), frame)
    if (postlude) postlude(result, frame)
    task.frames.pop()
    return result
  }
  function instantiateUser(task) {
    assert.ok(task.user)
    const initializerAddress = execReentry && task.user.program === 'replacement'
      ? boot.replacementInitializerAddress : userInitializerAddress
    chargeHost(programs.user.stackPages * page, 'user-control-state-allocation')
    const memory = memories.get(task.user.memoryId).memory
    task.userInstance = makeInstance(task, 'user', {
      env: { memory },
      chronolog_user_initializer: {
        wait32: (offset, pointer, expected, timeout) => {
          assert.ok(normalizing && !task.userInstance, 'User initializer wait escaped construction')
          const at = (offset >>> 0) + (pointer >>> 0)
          assert.equal(at, initializerAddress); assert.equal(expected, 1); assert.equal(timeout, -1n)
          settleInstructions(task, 'user'); chargeHost(16, 'user-constructor-wait')
          assert.notEqual(Atomics.load(new Int32Array(memory.buffer, at, 1), 0), expected,
            'AUTOMATIC_USER_CONSTRUCTOR_WOULD_BLOCK')
          return 1
        },
        notify: (offset, pointer, count) => {
          assert.ok(normalizing && !task.userInstance, 'User initializer notify escaped construction')
          const at = (offset >>> 0) + (pointer >>> 0)
          assert.equal(at, initializerAddress); assert.equal(count >>> 0, 0xffffffff)
          assert.equal(Atomics.load(new Int32Array(memory.buffer, at, 1), 0), 2)
          settleInstructions(task, 'user'); chargeHost(16, 'user-constructor-notify')
          return 0
        },
      },
      linux: { syscall: (...args) => {
        assert.ok(!normalizing, 'The pinned user initializer cannot enter a syscall')
        return withFrame(task, { kind: 'syscall', imageId: task.user.imageId, args }, () =>
        enter(task, 'kernel', () => task.kernel.exports.syscall(...args)), (result, frame) => {
        trace({ kind: 'syscall-return', taskId: task.id, frameId: frame.id, args, result })
      }) } },
    })
  }
  function instantiateReplacement(task) {
    assert.ok(execReentry && task.replacement && !task.replacementInstance)
    // The old instance is still live while temporarily detached below.
    assert.ok(liveControlBytes() + programs.user.stackPages * page <= maximumControlBytes,
      'Aggregate control-stack capacity exceeds the fixture bound')
    const user = task.user, instance = task.userInstance
    task.user = task.replacement.user
    task.userInstance = undefined
    try {
      instantiateUser(task)
      task.replacementInstance = task.userInstance
    } finally {
      task.user = user
      task.userInstance = instance
    }
  }
  function retireUserImage(task) {
    assert.ok(execReentry && task.userBoundary && task.replacement && task.replacementInstance)
    assert.equal(task.pending, null)
    assert.equal(task.yielding, false)
    assert.deepEqual(task.active, ['kernel'], 'Image retirement escaped its root user-call boundary')
    assert.ok(task.frames.length > 0 && task.frames[0].descriptor.kind === 'user-entry')
    assert.ok(task.frames.every(frame => frame.descriptor.imageId === task.user.imageId), 'An old image retained a foreign frame')
    assert.ok(task.interrupts.every(event => event.acknowledged), 'Image retirement lost an unserviced task slice')
    const execCount = word(task.taskAddress + userInterruptABI.execCountOffset) >>> 0
    assert.equal(execCount, task.userBoundary.execCount + 1, 'Kernel executable generation did not advance exactly once')
    assert.equal(userInterruptBoundary(task), execCount)
    const old = task.user
    const frameIds = task.frames.map(frame => frame.id), interruptEventIds = task.interrupts.map(event => event.eventId)
    chargeHost(task.frames.length * 16 + programs.user.stackPages * page, 'image-retirement')
    task.kernel.exports[kernelStackPointerExport].value = task.userBoundary.kernelStackPointer
    task.depthGlobal.value = task.userBoundary.depth
    task.userBoundary.execCount = execCount
    task.user = task.replacement.user
    task.userInstance = task.replacementInstance
    task.replacement = null; task.replacementInstance = undefined
    task.userState = null
    task.frames = []; task.frameCursor = 0; task.interrupts = []; task.suspendedInstances = []
    releaseIfUnused(old.memoryId)
    trace({ kind: 'image-retired', taskId: task.id, oldImageId: old.imageId, imageId: task.user.imageId,
      frameIds, interruptEventIds, kernelStackPointer: task.userBoundary.kernelStackPointer, depth: task.userBoundary.depth })
  }
  function halt(task) {
    const discarded = [task.pendingImage, task.replacement?.user]
    const event = host.termination === null ? { kind: 'task-halted', taskId: task.id }
      : { kind: 'machine-terminated', ...host.termination }
    if (releaseOnHalt) {
      const stacks = programs.kernel.stackPages + programs.user.stackPages *
        (Number(!!task.userInstance) + Number(!!task.replacementInstance))
      chargeHost(task.frames.length * 16 + stacks * page, 'task-retirement')
      event.frameIds = task.frames.map(frame => frame.id)
      event.interruptEventIds = task.interrupts.map(interrupt => interrupt.eventId)
      discarded.push(task.user)
      task.user = null
    }
    trace(event)
    task.status = 'halted'; task.frames = []; task.suspendedInstances = []; task.pending = null; task.completion = null
    task.staging = null; task.pendingImage = null
    task.kernel = undefined; task.userInstance = undefined
    task.depthGlobal.value = 0
    if (execution) task.preemption = null
    if (userReentry !== null) task.interrupts = []
    if (execReentry) {
      task.replacement = null; task.replacementInstance = undefined; task.userBoundary = null
    }
    for (const image of discarded) if (image) releaseIfUnused(image.memoryId)
    host.activeInvocation = null
  }
  function wait(task, width, offset, pointer, expected, timeoutNs) {
    const address = (offset >>> 0) + (pointer >>> 0)
    if (address % width !== 0 || address > kernelMemory.buffer.byteLength - width) throw new WebAssembly.RuntimeError('Invalid atomic wait address')
    if (task.kernel?.exports.asyncify_get_state() === 2) {
      assert.ok(task.pending && task.completion, 'Wait continuation requires a completion')
      assert.equal(task.pending.kind, 'atomic')
      assert.deepEqual([width, address, expected, timeoutNs], [task.pending.width, task.pending.address, task.pending.expected, task.pending.timeoutNs])
      assert.equal(task.pending.token, task.completion.token)
      const result = task.completion.kind === 'timeout' ? 2 : 0
      trace({ kind: 'wait-completed', taskId: task.id, pending: clone(task.pending), completion: clone(task.completion), result })
      task.pending = null; task.completion = null
      stopRewind(task)
      return result
    }
    if (normalizing) settleInstructions(task, 'kernel')
    chargeHost(16, 'atomic-wait')
    const actual = width === 4 ? Atomics.load(new Int32Array(kernelMemory.buffer, address, 1), 0)
      : Atomics.load(new BigInt64Array(kernelMemory.buffer, address, 1), 0)
    if (actual !== expected) return 1
    if (timeoutNs === 0n) return 2
    assert.ok(task.kernel && task.active.length > 0, 'The audited initializer cannot block')
    const pending = { kind: 'atomic', token: ++host.waitSerial, width, address, expected, timeoutNs,
      deadlineNs: timeoutNs < 0n ? null : clockNow() + timeoutNs }
    // The record's serialized kind is the pending wait's (`atomic`), which admission reads; the
    // first field only fixes the key order.
    trace({ ...{ kind: 'wait-entered' }, taskId: task.id, ...pending, active: [...task.active] })
    beginUnwind(task, pending)
    return 0
  }
  function instantiateKernel(task) {
    chargeHost(programs.kernel.stackPages * page, 'kernel-control-state-allocation')
    const copy = (data, address, capacity) => {
      assert.ok((capacity >>> 0) >= data.length)
      const destination = bytesIn(kernelMemory, address, data.length)
      assert.ok(destination)
      chargeHost(data.length, 'boot-copy')
      destination.set(data)
      return data.length
    }
    const copyUser = (toUser, to, from, length) => {
      const size = length >>> 0
      const currentImage = task.replacement?.user ?? task.user
      if (!currentImage) return size
      const userMemory = memories.get(currentImage.memoryId).memory
      const source = bytesIn(toUser ? kernelMemory : userMemory, from, size)
      const destination = bytesIn(toUser ? userMemory : kernelMemory, to, size)
      if (!source || !destination) return size
      chargeHost(size, 'user-memory-copy')
      destination.set(source)
      return 0
    }
    const perform = (name, args) => {
      const [a, b, c, d, e] = args
      switch (name) {
        case 'boot.get_devicetree': assert.equal(task.id, -1); return a === 0 && b === 0 ? boot.deviceTree.length : copy(boot.deviceTree, a, b)
        case 'boot.get_initramfs': {
          assert.equal(task.id, -1)
          if (boot.bootTaskAddress == null) {
            // The pinned boot entry installs init_task here and later clears
            // current_task before spawn_worker. Preserve this address across
            // that interval instead of guessing a variant's linker layout.
            const address = task.kernel.exports[currentTaskExport].value >>> 0
            assert.ok(address > 0 && address % 4 === 0 && bytesIn(kernelMemory, address, 20))
            if (host.bootstrapTaskAddress !== null) assert.equal(address, host.bootstrapTaskAddress)
            host.bootstrapTaskAddress = address
          }
          return copy(boot.initramfs, a, b)
        }
        case 'kernel.get_now_nsec': host.clockReads++; return clockNow()
        case 'kernel.return_address': return 0
        case 'kernel.boot_console_write': {
          const bytes = bytesIn(kernelMemory, a, b); assert.ok(bytes)
          chargeHost(bytes.length, 'console-copy')
          host.console.push(Buffer.from(bytes).toString('base64')); return undefined
        }
        case 'kernel.boot_console_close': host.console.push('closed'); return undefined
        case 'kernel.spawn_worker': {
          assert.ok(tasks.length < maxTasks)
          const bytes = bytesIn(kernelMemory, c, d); assert.ok(bytes)
          chargeHost(bytes.length, 'task-name-copy')
          let user = null
          if (e !== 0) {
            assert.ok(!task.replacement, 'Cannot clone a retiring image')
            assert.ok(task.user && (e === 1 || e === 2), 'Unsupported user context for clone')
            user = { imageId: host.nextImage++, memoryId: e === 1 ? task.user.memoryId : allocateUser(task.user.memoryId),
              entry: { kind: 'start' }, ...(execReentry ? { program: task.user.program } : {}) }
          }
          const id = tasks.length
          const taskAddress = task.id === -1 ? (boot.bootTaskAddress ?? host.bootstrapTaskAddress) : word(b) >>> 0
          assert.ok(Number.isInteger(taskAddress) && taskAddress > 0)
          const entry = { kind: 'table', fn: a, arg: b, name: new TextDecoder().decode(bytes) }
          tasks.push(newTask(id, entry, taskAddress, user))
          return 0
        }
        case 'kernel.halt_worker': throw HALT
        case 'kernel.terminate_machine':
          host.termination = { reason: a, taskId: task.id }; throw HALT
        case 'user.compile_begin':
          if (execReentry) assert.equal(task.replacement, null, 'A replacement image is already installed')
          assert.ok(task.staging === null && task.pendingImage === null, 'An unfinished executable must be aborted first')
          assert.ok((a >>> 0) <= 4 * 1024 * 1024, 'Executable fixture limit')
          assert.ok([main, ...tasks].reduce((sum, other) => sum + (other.staging?.length ?? 0), a >>> 0) <=
            NATIVE_SNAPSHOT_LIMITS.maximumStagingBytes, 'Aggregate executable staging limit exceeded')
          chargeHost(a >>> 0, 'executable-staging-allocation')
          task.staging = new Uint8Array(a >>> 0); task.pendingImage = null; return 0
        case 'user.compile_write': {
          assert.ok(task.staging)
          const source = bytesIn(kernelMemory, a, c)
          if (!source || (b >>> 0) > task.staging.length - (c >>> 0)) return -22
          chargeHost(c >>> 0, 'executable-staging-copy')
          task.staging.set(source, b >>> 0); return 0
        }
        case 'user.compile_end': {
          assert.ok(task.staging)
          chargeHost(task.staging.length, 'executable-hash')
          const sourceHash = hash(task.staging)
          const program = sourceHash === programs.user.sourceHash ? 'user'
            : execReentry && sourceHash === programs.replacement.sourceHash ? 'replacement' : null
          assert.ok(program, 'Only the pinned raw C images are admitted by this experiment')
          assert.ok((a >>> 0) >= 256, 'Unexpected guest memory ceiling')
          task.pendingImage = { imageId: host.nextImage++, memoryId: allocateUser(), entry: { kind: 'start' },
            ...(execReentry ? { program } : {}) }
          task.staging = null; return 0
        }
        case 'user.compile_abort':
          if (task.pendingImage) memories.delete(task.pendingImage.memoryId)
          task.pendingImage = null; task.staging = null; return undefined
        case 'user.instantiate':
          assert.equal(a, 1, 'Executable installation requires fresh memory')
          assert.ok(task.pendingImage)
          if (task.user !== null) {
            assert.ok(execReentry && task.userBoundary, 'User-originated exec replacement requires its bound retirement profile')
            assert.equal(task.replacement, null)
            task.replacement = { user: task.pendingImage, state: null }
            task.pendingImage = null
            instantiateReplacement(task)
            trace({ kind: 'image-installed', taskId: task.id, oldImageId: task.user.imageId,
              imageId: task.replacement.user.imageId, memoryId: task.replacement.user.memoryId })
            return undefined
          }
          task.user = task.pendingImage; task.pendingImage = null; instantiateUser(task); return undefined
        case 'user.switch_entry':
          assert.ok(task.user && !task.replacement)
          task.user.entry = { kind: 'callback', fn: a, arg: b }; return undefined
        case 'user.call': {
          assert.ok(task.user && task.userInstance)
          if (execReentry && task.userBoundary === null) task.userBoundary = {
            kernelStackPointer: task.kernel.exports[kernelStackPointerExport].value,
            depth: task.depthGlobal.value, execCount: userInterruptBoundary(task),
          }
          for (;;) {
            const descriptor = { kind: 'user-entry', imageId: task.user.imageId, entry: clone(task.user.entry) }
            try {
              return withFrame(task, descriptor, () => enter(task, 'user', () => task.user.entry.kind === 'start'
                ? task.userInstance.exports._start()
                : task.userInstance.exports.__indirect_function_table.get(task.user.entry.fn >>> 0)(task.user.entry.arg)), () => {
                throw new Error('The pinned raw C entry returned without a kernel exit')
              })
            } catch (error) {
              if (error !== REPLACED) throw error
              retireUserImage(task)
            }
          }
        }
        case 'user.unwind':
          assert.ok(execReentry && task.replacement && task.userBoundary, 'Unexpected executable-generation unwind')
          throw REPLACED
        case 'user.call_signal_handler': {
          assert.ok(userReentry !== null, 'Signal callbacks require an explicitly bound reentry profile')
          assert.ok(task.user && task.userInstance)
          const rewinding = task.active.some(name => instanceFor(task, name).exports.asyncify_get_state() === 2)
          // Recreating an outer callback may start from a checkpoint deep in
          // a nested syscall or interruption, where Linux is in kernel mode.
          // Only a new callback crosses a boundary or acknowledges a slice.
          const execCount = rewinding ? word(task.taskAddress + userInterruptABI.execCountOffset) >>> 0
            : userInterruptBoundary(task)
          const event = task.interrupts.at(-1)
          if (!rewinding && event && !event.acknowledged) {
            assert.equal(event.execCount, execCount)
            assert.equal(event.eventId, meter.task(task.id).completedSlices + 1n)
            meter.acknowledgeTaskSlice(task.id)
            event.acknowledged = true
            trace({ kind: 'preemption-acknowledge', taskId: task.id, eventId: event.eventId, boundary: 'signal' })
          }
          const descriptor = { kind: 'signal-handler', imageId: task.user.imageId, fn: a, signal: b }
          return withFrame(task, descriptor, () => enter(task, 'user', () => {
            const handler = task.userInstance.exports.__indirect_function_table.get(a >>> 0)
            assert.equal(typeof handler, 'function', 'Missing native signal handler')
            assert.equal(handler.length, 1, 'Native signal handler signature changed')
            return handler(b)
          }), (_result, frame) => {
            assert.equal(userInterruptBoundary(task), execCount, 'Signal return changed executable generation')
            trace({ kind: 'signal-return', taskId: task.id, frameId: frame.id, signal: b })
          })
        }
        case 'user.read': return copyUser(false, a, b, c)
        case 'user.write': return copyUser(true, a, b, c)
        case 'user.write_zeroes': {
          const size = b >>> 0
          const currentImage = task.replacement?.user ?? task.user
          if (!currentImage) return size
          const destination = bytesIn(memories.get(currentImage.memoryId).memory, a, size)
          if (!destination) return size
          chargeHost(size, 'user-memory-zero')
          destination.fill(0); return 0
        }
        default: throw new Error(`Unsupported native-user fixture import: ${name}`)
      }
    }
    const hostImports = {
      env: { memory: kernelMemory },
      chronolog_wait_probe: {
        wait32: (offset, pointer, expected, timeout) => wait(task, 4, offset, pointer, expected, timeout),
        wait64: (offset, pointer, expected, timeout) => wait(task, 8, offset, pointer, expected, timeout),
        notify: (offset, pointer, count) => {
          const at = (offset >>> 0) + (pointer >>> 0)
          if (at % 4 !== 0 || at > kernelMemory.buffer.byteLength - 4) throw new WebAssembly.RuntimeError('Invalid atomic notify address')
          if (!task.kernel) {
            assert.ok(normalizing, 'Kernel initializer notify escaped construction')
            settleInstructions(task, 'kernel'); chargeHost(16, 'kernel-constructor-notify')
            return 0
          }
          chargeHost(16 + tasks.length, 'atomic-notify')
          const waiting = tasks.filter(other => other.pending?.kind === 'atomic' && other.pending.address === at && other.completion === null)
            .sort((a, b) => a.pending.token - b.pending.token).slice(0, count >>> 0)
          for (const other of waiting) other.completion = { kind: 'notification', token: other.pending.token, notifierTaskId: task.id }
          trace({ kind: 'notify', taskId: task.id, address: at, count: count >>> 0, woken: waiting.length })
          return waiting.length
        },
      },
    }
    for (const item of WebAssembly.Module.imports(programs.kernel.module)) {
      if (item.kind !== 'function' || item.module === 'chronolog_wait_probe' ||
          (item.module === programs.kernel.pollImport.module && item.name === programs.kernel.pollImport.name)) continue
      hostImports[item.module] ??= {}
      const name = `${item.module}.${item.name}`
      hostImports[item.module][item.name] = (...args) => {
        assert.ok(task.kernel, 'The audited initializer has no host-service calls')
        // user.call carries a resumable host frame; its return logging would be
        // a postlude and must not run while the call chain is softly unwinding.
        if (name === 'user.call' || name === 'user.call_signal_handler') return perform(name, args)
        chargeHost(16, name)
        const value = perform(name, args)
        trace({ kind: 'host-call', taskId: task.id, name, args, value: value ?? null,
          ...(releaseOnHalt && name === 'user.compile_end' ? { program: task.pendingImage.program } : {}) })
        return value
      }
    }
    task.kernel = makeInstance(task, 'kernel', hostImports)
  }

  if (snapshot) {
    // Initialize every instance before restoring shared images; both pinned
    // constructors normalize their passive segments, without external services.
    if (main.status !== 'new' && main.status !== 'halted') instantiateKernel(main)
    for (const task of tasks) {
      if (task.status === 'new' || task.status === 'halted') continue
      instantiateKernel(task)
      if (task.user) instantiateUser(task)
      if (execReentry && task.replacement) instantiateReplacement(task)
    }
    for (const record of memoryRecords) {
      const bytes = Buffer.from(record.bytes, 'base64')
      assert.equal(bytes.length, memories.get(record.id).memory.buffer.byteLength)
      new Uint8Array(memories.get(record.id).memory.buffer).set(bytes)
    }
    if (main.kernel) restoreInstance(main.kernel, 'kernel', main.kernelState)
    for (const task of tasks) {
      if (task.kernel) restoreInstance(task.kernel, 'kernel', task.kernelState)
      if (task.userInstance) restoreInstance(task.userInstance, 'user', task.userState, task.user)
      if (task.replacementInstance) restoreInstance(task.replacementInstance, 'user', task.replacement.state, task.replacement.user)
      // Future checkpoints read the live instances. Do not retain a second
      // immutable copy of these stacks for the remaining life of the task.
      task.kernelState = null; task.userState = null
      if (task.replacement) task.replacement.state = null
      if (task.staging !== null) task.staging = new Uint8Array(Buffer.from(task.staging, 'base64'))
    }
  } else {
    new Uint8Array(kernelMemory.buffer).set(boot.initcpio, boot.initcpioAddress)
  }
  restoring = false

  if (userWorkFrontiers !== null) {
    assert.ok(host.frontiers && Number.isSafeInteger(host.frontiers.next) && host.frontiers.next >= 0 &&
      host.frontiers.next <= userWorkFrontiers.length, 'Invalid semantic frontier inventory')
    assert.equal(host.frontiers.userFuel, Object.values(host.userWork).reduce((sum, state) => sum + state.fuel, 0n),
      'Semantic frontier accounting changed during restoration')
    if (host.frontiers.next > 0) assert.ok(host.frontiers.userFuel >= BigInt(userWorkFrontiers[host.frontiers.next - 1]))
  }

  if (meter && snapshot) {
    const work = meter.snapshot()
    assert.equal(BigInt(work.transitions), BigInt(machineStats.transitions), 'Transition accounting changed during restoration')
    assert.equal(BigInt(work.byKind.kernel) + BigInt(work.byKind.user), host.instructionFuel)
    assert.equal(BigInt(work.byKind.host), host.hostFuel)
    for (const [id, state] of Object.entries(host.userWork)) assert.equal(meter.task(Number(id)).userFuelUsed, state.fuel)
  }

  function imageWork() {
    let bytes = 0, normalization = 0
    for (const { memory } of memories.values()) bytes += memory.buffer.byteLength
    for (const task of [main, ...tasks]) {
      for (const name of ['kernel', 'user']) {
        if (!instanceFor(task, name)) continue
        bytes += codeFor(name, task.user).stackPages * page
        normalization += codeFor(name, task.user).constructorFuelLimit
      }
      if (task.replacementInstance) {
        bytes += programs.user.stackPages * page
        normalization += programs.user.constructorFuelLimit
      }
      bytes += task.staging?.length ?? 0
    }
    bytes += Buffer.byteLength(stringifyUserProbe({ host,
      tasks: [main, ...tasks].map(task => ({ frames: task.frames, pending: task.pending, preemption: task.preemption,
        ...(userReentry === null ? {} : { interrupts: task.interrupts }),
        ...(execReentry ? { replacement: task.replacement?.user ?? null, userBoundary: task.userBoundary } : {}) })) }))
    assert.ok(bytes <= 256 * 1024 * 1024, 'Declared machine image work bound exceeded')
    return { image: Math.ceil(bytes / 64), normalization }
  }
  function chargeOverhead(kind, units) {
    assert.equal(fuel.value, lastRemaining, 'Unsettled guest work before image accounting')
    meter.debit({ kind, units })
    fuel.value -= BigInt(units)
    lastRemaining = fuel.value
    assert.ok(fuel.value >= 0n, 'Image work exhausted the shared hard cap')
  }

  const taskRecord = task => ({
    id: task.id, entry: task.entry, taskAddress: task.taskAddress, status: task.status,
    depth: task.depthGlobal.value,
    pending: task.pending, completion: task.completion, frames: task.frames, suspendedInstances: task.suspendedInstances,
    user: task.user, pendingImage: task.pendingImage,
    ...(execution ? { preemption: task.preemption } : {}),
    ...(userReentry === null ? {} : { interrupts: task.interrupts }),
    ...(execReentry ? { replacement: task.replacement === null ? null : {
      user: task.replacement.user, state: readInstance(task.replacementInstance, 'user', task.replacement.user),
    }, userBoundary: task.userBoundary } : {}),
    staging: task.staging === null ? null : Buffer.from(task.staging).toString('base64'),
    kernelState: task.kernel && task.status !== 'halted' ? readInstance(task.kernel, 'kernel') : null,
    userState: task.userInstance && task.status !== 'halted' ? readInstance(task.userInstance, 'user', task.user) : null,
  })
  const capture = () => {
    assert.equal(poison, null, 'AUTOMATIC_MACHINE_FAILED_NO_SUCCESSOR')
    assert.equal(transition, null, 'Cannot publish a running transition')
    const totalBytes = [...memories.values()].reduce((sum, item) => sum + item.memory.buffer.byteLength, 0)
    let controlBytes = 0
    for (const task of [main, ...tasks]) {
      if (task.kernel && task.status !== 'halted') controlBytes += programs.kernel.stackPages * page
      if (task.userInstance && task.status !== 'halted') controlBytes += programs.user.stackPages * page
      if (task.replacementInstance && task.status !== 'halted') controlBytes += programs.user.stackPages * page
    }
    assert.ok(totalBytes <= maximumImageBytes && controlBytes <= maximumControlBytes, 'Snapshot memory limit exceeded')
    const images = [...memories].map(([id, record]) => {
      return { id, pages: record.memory.buffer.byteLength / page, maximumPages: record.maximumPages,
        bytes: Buffer.from(new Uint8Array(record.memory.buffer)).toString('base64') }
    })
    return stringifyUserProbe({ format, binding, programs: { kernel: programs.kernel.hash, user: programs.user.hash,
      ...(execReentry ? { replacement: programs.replacement.hash } : {}) },
      memories: images, host, machineStats, main: taskRecord(main), tasks: tasks.map(taskRecord),
      ...(meter ? { work: meter.snapshot(), lastUsage } : {}) })
  }
  const summary = () => clone({
    dispatches: host.dispatches, hostCalls: host.hostCalls, termination: host.termination, clockReads: host.clockReads,
    instructionFuel: host.instructionFuel, hostFuel: host.hostFuel, userWork: host.userWork,
    activeInvocation: host.activeInvocation, machineStats,
    ...(meter && poison === null ? { work: meter.snapshot(), lastUsage } : {}),
    ...(poison === null ? {} : { failed: poison }),
    liveControlBytes: liveControlBytes(),
    memories: [...memories].map(([id, record]) => ({ id, bytes: record.memory.buffer.byteLength, maximumPages: record.maximumPages,
      hash: hash(new Uint8Array(record.memory.buffer)) })),
    tasks: tasks.map(task => ({ id: task.id, entry: task.entry, taskAddress: task.taskAddress, status: task.status,
      currentTask: task.kernel ? task.kernel.exports[currentTaskExport].value : null, runningCpu: word(task.taskAddress + 16),
      depth: task.depthGlobal.value,
      user: task.user, pending: task.pending, completion: task.completion, frames: task.frames,
      ...(execution ? { preemption: task.preemption } : {}),
      ...(userReentry === null ? {} : { interrupts: task.interrupts }),
      ...(execReentry ? { replacement: task.replacement?.user ?? null, pendingImage: task.pendingImage,
        userBoundary: task.userBoundary } : {}),
      suspendedInstances: task.suspendedInstances })),
    traceTail: host.trace.slice(-30), consoleTail: host.console.filter(text => text !== 'closed')
      .map(text => Buffer.from(text, 'base64').toString('utf8')).join('').slice(-6000),
  })
  const target = () => tasks.find(task => task.pending?.kind === 'atomic' && task.suspendedInstances.includes('user') &&
    task.frames.some(frame => frame.descriptor.kind === 'syscall' && frame.descriptor.args[0] === 260))

  return {
    snapshot() {
      try { return capture() } catch (error) {
        poison = error instanceof Error ? error.message : String(error)
        throw error
      }
    },
    summary,
    target: () => target()?.id,
    trace: () => clone(host.trace),
    guestProjection() {
      assert.equal(poison, null, 'AUTOMATIC_MACHINE_FAILED_NO_SUCCESSOR')
      const state = task => ({ id: task.id, entry: task.entry, taskAddress: task.taskAddress, status: task.status,
        user: task.user, pending: task.pending, completion: task.completion, frames: task.frames,
        ...(userReentry === null ? {} : { interrupts: task.interrupts }),
        ...(execReentry ? { replacement: task.replacement?.user ?? null, userBoundary: task.userBoundary } : {}),
        kernelGlobals: task.kernel && task.status !== 'halted' ? programs.kernel.mutable.map(item =>
          [item.internal, task.kernel.exports[item.exported].value]) : null,
        userGlobals: task.userInstance && task.status !== 'halted' ? codeFor('user', task.user).mutable.map(item =>
          [item.internal, task.userInstance.exports[item.exported].value]) : null })
      return clone({ memories: [...memories].map(([id, record]) => ({ id, maximumPages: record.maximumPages,
        bytes: record.memory.buffer.byteLength, hash: hash(new Uint8Array(record.memory.buffer)) })),
        host, main: state(main), tasks: tasks.map(state) })
    },
    /**
     * One transition: `suspended` or `terminated` with the fuel it used, or `failed` with the error (and no successor).
     * @returns {{ status: string, fuelUsed?: number, stopped?: any, termination?: any, usage?: any, frontier?: any, error?: string, successor?: null }}
     */
    advance(/** @type {{ maxFuel?: any, quantumFuel?: any }} */ { maxFuel, quantumFuel }) {
      assert.equal(poison, null, 'AUTOMATIC_MACHINE_FAILED_NO_SUCCESSOR')
      assert.equal(host.termination, null, 'Machine already terminated')
      assert.ok(Number.isSafeInteger(maxFuel) && maxFuel > 0 && maxFuel <= Number.MAX_SAFE_INTEGER)
      assert.ok(Number.isSafeInteger(quantumFuel) && quantumFuel > 0 && quantumFuel <= maxFuel)
      assert.ok(machineStats.transitions < 10_000, 'Automatic transition limit exceeded')
      if (meter) assert.equal(maxFuel, workPolicy.maxFuel, 'Transition hard cap changed from its pinned policy')
      fuel.value = meter && workPolicy.fuelPolicy === 'lifetime'
        ? BigInt(maxFuel) - BigInt(meter.snapshot().cumulativeFuelUsed) : BigInt(maxFuel)
      lastRemaining = fuel.value
      transition = { threshold: fuel.value - BigInt(quantumFuel), maxFuel, quantumFuel, initialFuel: fuel.value }
      machineStats.transitions++
      let stopped = null
      try {
        if (meter) {
          meter.beginTransition({ quantumFuel })
          const work = imageWork()
          // Warm and cold executors pay the same declared image and bounded
          // constructor-normalization allowance. This overhead cannot create
          // an empty soft quantum or alter a process's scheduling slice.
          chargeOverhead('restore', work.image + work.normalization)
        }
        while (host.termination === null && stopped === null) {
          let task
          const continuing = host.activeInvocation !== null
          const automatic = [main, ...tasks].filter(candidate => candidate.pending?.kind === 'automatic')
          assert.ok(automatic.length <= 1, 'Multiple active automatic continuations')
          if (automatic.length > 0) assert.equal(host.activeInvocation?.taskId, automatic[0].id,
            'Automatic continuation lost its active invocation')
          if (continuing) {
            task = host.activeInvocation.taskId === -1 ? main : tasks[host.activeInvocation.taskId]
          } else {
            const owners = tasks.filter(candidate => candidate.status !== 'halted' && word(candidate.taskAddress + 16) === 0)
            assert.equal(owners.length, 1, 'Expected one kernel-selected CPU owner')
            task = owners[0]
            host.activeInvocation = { taskId: task.id, kind: 'task' }
          }
          if (task.status === 'new') {
            instantiateKernel(task)
            if (task.user) instantiateUser(task)
            task.status = 'running'
          } else {
            assert.ok(task.pending, 'A resumed invocation must be suspended')
            if (task.pending.kind === 'atomic' && !task.completion) {
              assert.ok(task.pending.deadlineNs !== null, 'Owned task has no notification or virtual deadline')
              const nowNs = task.pending.deadlineNs > clockNow() ? task.pending.deadlineNs : clockNow()
              host.clockAdvanceNs += nowNs - clockNow()
              task.completion = { kind: 'timeout', token: task.pending.token, nowNs }
            }
            for (const name of task.suspendedInstances) instanceFor(task, name).exports.asyncify_start_rewind(0)
          }
          task.yielding = false; task.frameCursor = 0
          if (!continuing) trace({ kind: 'dispatch', taskId: task.id, sequence: ++host.dispatches })
          try {
            enter(task, 'kernel', () => task.id === -1 ? task.kernel.exports.boot()
              : task.kernel.exports.__indirect_function_table.get(task.entry.fn >>> 0)(task.entry.arg))
            if (task.yielding) {
              for (const name of task.suspendedInstances) instanceFor(task, name).exports.asyncify_stop_unwind()
              task.status = task.pending.kind === 'automatic' ? 'suspended' : 'waiting'
              if (task.pending.kind === 'automatic') {
                stopped = { taskId: task.id, ...clone(task.pending), frames: clone(task.frames) }
                machineStats.automaticStops++
                machineStats[task.pending.module === 'user' ? 'userStops' : 'kernelStops']++
                if (task.pending.ownerIds.length > 0 && !task.pending.ownerIds.includes(task.id)) machineStats.ownershipWindowStops++
              } else host.activeInvocation = null
            } else {
              assert.equal(task.id, -1, 'Kernel task returned without yielding or exiting')
              assert.equal(tasks.length, 1)
              // An earlier automatic stop may have suspended boot. Once its
              // root returns there is no live control chain left to rewind.
              main.status = 'returned'; main.suspendedInstances = []; host.activeInvocation = null
            }
          } catch (error) {
            if (error !== HALT) throw error
            halt(task)
          }
          assert.deepEqual(task.active, [])
        }
        if (meter) {
          chargeOverhead('snapshot', imageWork().image)
          lastUsage = meter.finishTransition()
          const accounted = meter.snapshot()
          assert.equal(BigInt(accounted.byKind.kernel) + BigInt(accounted.byKind.user), host.instructionFuel)
          assert.equal(BigInt(accounted.byKind.host), host.hostFuel)
        }
        assert.ok(fuel.value >= 0n, 'Successful transition exhausted its hard cap')
        const fuelUsed = Number(transition.initialFuel - fuel.value)
        if (meter) assert.equal(fuelUsed, lastUsage.fuelUsed, 'Shared Wasm and persisted work ledgers diverged')
        machineStats.lastTransition = { maxFuel, quantumFuel, fuelUsed }
        transition = null
        return { status: host.termination === null ? 'suspended' : 'terminated', fuelUsed, stopped,
          termination: clone(host.termination), ...(meter ? { usage: lastUsage } : {}),
          ...(stopped?.frontier ? { frontier: clone(stopped.frontier) } : {}) }
      } catch (error) {
        poison = error instanceof Error ? error.message : String(error)
        if (fuel.value < 0n) poison = `AUTOMATIC_MACHINE_FUEL_EXHAUSTED:${poison}`
        transition = null
        return { status: 'failed', error: poison, successor: null }
      }
    },
  }
}
