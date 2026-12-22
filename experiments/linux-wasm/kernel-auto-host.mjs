// SPDX-License-Identifier: MIT
// Automatic interruption adapter for the exact real-kernel/raw-C fixture.
// One transition ledger spans all modules, tasks, and semantic host work.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { admitAutomaticSnapshot } from './kernel-auto-state.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
export const stringifyUserProbe = (value, space) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { bigint: String(item) } : item, space)
export const parseUserProbe = value => JSON.parse(value, (_key, item) => item?.bigint !== undefined ? BigInt(item.bigint) : item)
const clone = value => parseUserProbe(stringifyUserProbe(value))
const page = 65_536
const HALT = Symbol('intentional kernel task termination')
const REPLACE = Symbol('Linux committed a new user image')
const maximumControlBytes = 160 * 1024 * 1024
const maxHostCalls = 200_000
const maxTasks = 128
const automaticFormat = 'chronolog-native-automatic-machine-probe/v1'
const adapterSha256 = hash(readFileSync(new URL(import.meta.url)))
const admissionSha256 = hash(readFileSync(new URL('./kernel-auto-state.mjs', import.meta.url)))

/** @param {{ programs?: any, boot?: any, execution?: any }} config @param {string} [snapshotText] @param {string} [expectedSnapshotSha256] */
export function createAutomaticUserMachine({ programs, boot, execution }, snapshotText, expectedSnapshotSha256) {
  const format = execution ? 'chronolog-native-scheduled-machine-probe/v1' : automaticFormat
  const workPolicy = execution ? clone(execution.policy) : null
  const preemptExport = execution?.preemptExport ?? null
  const userInterruptABI = execution?.userInterruptABI ? clone(execution.userInterruptABI) : null
  const signalCallbacks = execution?.signalCallbacks === true
  const replacementExec = execution?.replacementExec === true
  // Exec must retain the old rewind target and the fresh memory until the
  // nonreturning syscall commits. Charge the entire extra reserved capacity.
  const maximumImageBytes = (replacementExec ? 80 : 64) * 1024 * 1024
  assert.ok(execution?.replacementExec === undefined || replacementExec, 'Unsupported exec ABI')
  if (replacementExec) {
    assert.equal(preemptExport, 'interrupt_user', 'Replacement needs the audited task layout')
    assert.ok(!signalCallbacks, 'Exec from a signal requires retiring the interrupted kernel stack')
  }
  assert.ok(execution?.signalCallbacks === undefined || signalCallbacks, 'Unsupported signal ABI')
  if (signalCallbacks) assert.equal(preemptExport, 'interrupt_user', 'Signal callbacks require the audited user boundary')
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
    pollImport: code.pollImport, pollEnabledExport: code.pollEnabledExport,
    ...(code.inventory ? { inventory: code.inventory } : {}) })
  const binding = hash(stringifyUserProbe({
    format, adapterSha256, admissionSha256, kernel: programs.kernel.hash, user: programs.user.hash,
    programSpecs: { kernel: programSpec(programs.kernel), user: programSpec(programs.user) },
    deviceTree: hash(boot.deviceTree), initcpio: hash(boot.initcpio), initramfs: hash(boot.initramfs),
    initialPages: boot.initialPages, initcpioAddress: boot.initcpioAddress,
    maximumPages: boot.maximumPages, bootTaskAddress: boot.bootTaskAddress,
    clock: boot.clock, userMinimumPages: 2, userMaximumPages: 256,
    maximumImageBytes, maximumControlBytes, maxHostCalls, maxTasks, guestSliceFuel: boot.guestSliceFuel,
    userInitializerAddress,
    execution: execution ? { implementationSha256: execution.implementationSha256,
      policy: workPolicy, preemptExport, userInterruptABI, signalCallbacks, replacementExec,
      ...(userWorkFrontiers === null ? {} : { userWorkFrontiers }),
      overheadSchedule: 'chronolog-native-image-work/v1' } : null,
  }))
  assert.ok(snapshotText !== undefined || expectedSnapshotSha256 === undefined, 'Missing expected predecessor')
  const snapshot = snapshotText === undefined ? undefined : admitAutomaticSnapshot(snapshotText,
    { format, binding, programs, boot, execution, maximumImageBytes, maximumControlBytes, maxTasks, maxHostCalls },
    expectedSnapshotSha256)
  const host = snapshot ? snapshot.host : {
    clockReads: 0n, clockAdvanceNs: 0n, waitSerial: 0, frameSerial: 0,
    hostCalls: 0, dispatches: 0, nextMemory: 1, nextImage: 1,
    trace: [], console: [], termination: null,
    activeInvocation: { taskId: -1, kind: 'boot' },
    instructionFuel: 0n, hostFuel: 0n, userWork: {},
    ...(userWorkFrontiers === null ? {} : { frontiers: { next: 0, userFuel: 0n, lastPollFuel: 0n } }),
    ...(boot.bootTaskAddress == null ? { bootstrapTaskAddress: null } : {}),
  }
  const meter = execution ? execution.createMeter(workPolicy, snapshot?.work) : null
  if (signalCallbacks) assert.equal(typeof meter.reserveTaskSlice, 'function', 'Signal callbacks require reentrant slices')
  let lastUsage = snapshot?.lastUsage ?? null
  const fuel = new WebAssembly.Global({ value: 'i64', mutable: true }, 0n)
  /** @type {{ threshold: bigint, maxFuel: any, quantumFuel: any, initialFuel: bigint, frontiers?: any[] } | null} */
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
    (task.kernel ? programs.kernel.stackPages * page : 0) + (task.userInstance ? programs.user.stackPages * page : 0), 0)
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
  const instanceFor = (task, name) => name === 'kernel' ? task.kernel : task.userInstance
  const codeFor = name => programs[name]
  const readInstance = (instance, name) => ({
    globals: codeFor(name).globals.map(key => [key, instance.exports[key].value]),
    stack: Buffer.from(new Uint8Array(instance.exports[codeFor(name).stackExport].buffer)).toString('base64'),
  })
  const restoreInstance = (instance, name, saved) => {
    assert.deepEqual(saved.globals.map(([key]) => key), codeFor(name).globals)
    for (const [key, value] of saved.globals) instance.exports[key].value = value
    const stack = Buffer.from(saved.stack, 'base64')
    assert.equal(stack.length, codeFor(name).stackPages * page)
    new Uint8Array(instance.exports[codeFor(name).stackExport].buffer).set(stack)
  }

  function newTask(id, entry, taskAddress, user) {
    return { id, entry, taskAddress, status: 'new', pending: null, completion: null, frames: [], suspendedInstances: [],
      user, staging: null, pendingImage: null, kernelState: null, userState: null,
      ...(execution ? { preemption: signalCallbacks ? [] : null } : {}),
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
      const stack = instance.exports[codeFor(name).stackExport]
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
      if (name === 'user' && userWorkFrontiers !== null) host.frontiers.lastPollFuel = host.frontiers.userFuel
      while (name === 'user' && userWorkFrontiers !== null && host.frontiers.next < userWorkFrontiers.length &&
          host.frontiers.userFuel >= BigInt(userWorkFrontiers[host.frontiers.next])) {
        const index = host.frontiers.next++
        frontier = { index, targetUserFuel: userWorkFrontiers[index], userFuel: host.frontiers.userFuel }
        // All targets crossed by the same paid poll observe the same state.
        ;(/** @type {{ frontiers?: unknown[] }} */ (transition).frontiers ??= []).push(frontier)
      }
      const shouldYield = frontier !== null || (meter ? meter.shouldYield() : fuel.value <= /** @type {{ threshold: bigint }} a poll runs inside a transition */ (transition).threshold)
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
    if (!resumePreemption) {
      const execCount = userInterruptBoundary(task)
      if (signalCallbacks) {
        const reserved = meter.reserveTaskSlice(task.id)
        event = { eventId: reserved.eventId, imageId: task.user.imageId, execCount, userFuel: reserved.userFuel }
        task.preemption.push(event)
      } else {
        assert.equal(task.preemption, null, 'Nested user interruption is not qualified by this fixture')
        event = task.preemption = { eventId: taskWork.completedSlices + 1n,
          imageId: task.user.imageId, execCount, userFuel: taskWork.userFuelUsed }
      }
    } else if (signalCallbacks) {
      // Reconstruct outermost first, but acknowledge innermost first.
      const index = task.frames.slice(0, task.frameCursor).filter(frame => frame.descriptor.kind === 'preemption').length
      event = task.preemption[index]
      assert.ok(event, 'Missing suspended interruption')
      assert.deepEqual(taskWork.reservations[index], { eventId: event.eventId, userFuel: event.userFuel })
    } else event = task.preemption
    if (!signalCallbacks) {
      assert.ok(event && taskWork.preemptionRequested, 'Missing pending scheduling event')
      assert.equal(event.eventId, taskWork.completedSlices + 1n, 'Scheduling event was already acknowledged')
      assert.equal(event.userFuel, taskWork.userFuelUsed, 'User work advanced while its scheduling entry was suspended')
    }
    assert.equal(event.imageId, task.user.imageId, 'Scheduling event changed executable generation')
    assert.equal(event.execCount, word(task.taskAddress + userInterruptABI.execCountOffset) >>> 0,
      'Scheduling event changed kernel executable generation')
    const entry = task.kernel.exports[preemptExport]
    assert.equal(typeof entry, 'function', 'Pinned user scheduling entry is missing')
    const descriptor = { kind: 'preemption', taskId: task.id, ...event, phase: 'kernel' }
    withFrame(task, descriptor, () => enter(task, 'kernel', () => entry()), (_result, frame) => {
      assert.equal(userInterruptBoundary(task), event.execCount, 'User-interrupt return changed executable generation')
      if (signalCallbacks) {
        assert.equal(task.preemption.at(-1), event, 'Out-of-order scheduling return')
        meter.acknowledgeTaskSlice(task.id, event.eventId)
        task.preemption.pop()
      } else {
        meter.acknowledgeTaskSlice(task.id)
        task.preemption = null
      }
      trace({ kind: 'preemption-return', taskId: task.id, frameId: frame.id, eventId: event.eventId })
    })
  }
  function ledgerImports(task, name) {
    const code = codeFor(name)
    /** @type {Record<string, Record<string, any>>} */
    const imports = { [code.fuelImport.module]: { [code.fuelImport.name]: fuel } }
    imports[code.depthImport.module] ??= {}
    imports[code.depthImport.module][code.depthImport.name] = task.depthGlobal
    imports[code.pollImport.module] ??= {}
    imports[code.pollImport.module][code.pollImport.name] = () => poll(task, name)
    return imports
  }
  function makeInstance(task, name, imports) {
    const code = codeFor(name)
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
    chargeHost(programs.user.stackPages * page, 'user-control-state-allocation')
    const memory = memories.get(task.user.memoryId).memory
    task.userInstance = makeInstance(task, 'user', {
      env: { memory },
      chronolog_user_initializer: {
        wait32: (offset, pointer, expected, timeout) => {
          assert.ok(normalizing && !task.userInstance, 'User initializer wait escaped construction')
          const at = (offset >>> 0) + (pointer >>> 0)
          assert.equal(at, userInitializerAddress); assert.equal(expected, 1); assert.equal(timeout, -1n)
          settleInstructions(task, 'user'); chargeHost(16, 'user-constructor-wait')
          assert.notEqual(Atomics.load(new Int32Array(memory.buffer, at, 1), 0), expected,
            'AUTOMATIC_USER_CONSTRUCTOR_WOULD_BLOCK')
          return 1
        },
        notify: (offset, pointer, count) => {
          assert.ok(normalizing && !task.userInstance, 'User initializer notify escaped construction')
          const at = (offset >>> 0) + (pointer >>> 0)
          assert.equal(at, userInitializerAddress); assert.equal(count >>> 0, 0xffffffff)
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
    const stackExport = programs.kernel.mutable.find(item => item.internal === '__stack_pointer')?.exported
    const stackPointer = () => task.kernel.exports[stackExport].value >>> 0
    function callUser() {
      for (;;) {
        assert.ok(task.user && task.userInstance)
        const descriptor = { kind: 'user-entry', imageId: task.user.imageId, entry: clone(task.user.entry) }
        if (replacementExec) {
          // During rewind the live globals still describe the interrupted leaf.
          // Recover the outer call's baseline from the checked entry frame.
          const saved = task.kernel.exports.asyncify_get_state() === 2 ? task.frames[task.frameCursor].descriptor : null
          descriptor.baseDepth = saved ? saved.baseDepth : task.depthGlobal.value
          descriptor.stackPointer = saved ? saved.stackPointer : stackPointer()
          descriptor.execCount = saved ? saved.execCount : userInterruptBoundary(task)
        }
        try {
          return withFrame(task, descriptor, () => enter(task, 'user', () => task.user.entry.kind === 'start'
            ? task.userInstance.exports._start()
            : task.userInstance.exports.__indirect_function_table.get(task.user.entry.fn >>> 0)(task.user.entry.arg)), () => {
            throw new Error('The pinned raw C entry returned without a kernel exit')
          })
        } catch (error) {
          if (error !== REPLACE) throw error
          // The kernel export has already left wasm_do_syscall. Neither the
          // old user frames nor the execve import may receive a return value.
          assert.deepEqual(task.active, ['kernel'])
          assert.equal(stackPointer(), descriptor.stackPointer, 'Exec left live kernel shadow frames')
          const execCount = userInterruptBoundary(task)
          assert.equal(execCount, descriptor.execCount + 1, 'Exec must advance the Linux image generation once')
          const { imageId: oldImageId, memoryId: oldMemoryId } = task.user
          const { imageId, memoryId, entry } = task.pendingImage
          task.frames = []; task.frameCursor = 0; task.depthGlobal.value = descriptor.baseDepth
          task.userInstance = undefined; task.userState = null
          assert.ok(memories.delete(oldMemoryId))
          task.user = { imageId, memoryId, entry }; task.pendingImage = null
          instantiateUser(task)
          trace({ kind: 'exec-replace', taskId: task.id, oldImageId, imageId, oldMemoryId, memoryId, execCount })
        }
      }
    }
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
      if (!task.user) return size
      const userMemory = memories.get(task.user.memoryId).memory
      const source = bytesIn(toUser ? kernelMemory : userMemory, from, size)
      const destination = bytesIn(toUser ? userMemory : kernelMemory, to, size)
      if (!source || !destination) return size
      chargeHost(size, 'user-memory-copy')
      destination.set(source)
      return 0
    }
    const perform = (name, args) => {
      const [a, b, c, d, e] = args
      const replayEntry = name === 'user.call' && task.kernel.exports.asyncify_get_state() === 2 &&
        task.frameCursor === 0 && task.frames[0]?.descriptor.kind === 'user-entry'
      if (task.pendingImage?.installed && !replayEntry) {
        // The original instance is only a rewind target until the nonreturning
        // syscall leaves. Never route memory access through the retired image.
        assert.ok(name !== 'kernel.spawn_worker' && (!name.startsWith('user.') || name === 'user.unwind'),
          'User access while replacing the current image: ' + name)
      }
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
            assert.ok(task.user && (e === 1 || e === 2), 'Unsupported user context for clone')
            user = { imageId: host.nextImage++, memoryId: e === 1 ? task.user.memoryId : allocateUser(task.user.memoryId), entry: { kind: 'start' } }
          }
          const id = tasks.length
          const taskAddress = task.id === -1 ? (boot.bootTaskAddress ?? host.bootstrapTaskAddress) : word(b) >>> 0
          assert.ok(Number.isInteger(taskAddress) && taskAddress > 0)
          const entry = { kind: 'table', fn: a, arg: b, name: new TextDecoder().decode(bytes) }
          tasks.push(newTask(id, entry, taskAddress, user))
          return 0
        }
        case 'kernel.halt_worker': task.status = 'halted'; trace({ kind: 'task-halted', taskId: task.id }); throw HALT
        case 'kernel.terminate_machine':
          host.termination = { reason: a, taskId: task.id }; trace({ kind: 'machine-terminated', ...host.termination }); throw HALT
        case 'user.compile_begin':
          assert.ok((a >>> 0) <= 4 * 1024 * 1024, 'Executable fixture limit')
          chargeHost(a >>> 0, 'executable-staging-allocation')
          task.staging = new Uint8Array(a >>> 0); task.pendingImage = null; return 0
        case 'user.compile_write': {
          assert.ok(task.staging)
          const source = bytesIn(kernelMemory, a, c)
          if (!source || (b >>> 0) > task.staging.length - (c >>> 0)) return -22
          chargeHost(c >>> 0, 'executable-staging-copy')
          task.staging.set(source, b >>> 0); return 0
        }
        case 'user.compile_end':
          assert.ok(task.staging)
          chargeHost(task.staging.length, 'executable-hash')
          assert.equal(hash(task.staging), programs.user.sourceHash, 'Only the pinned raw C image is admitted by this experiment')
          assert.ok((a >>> 0) >= 256, 'Unexpected guest memory ceiling')
          task.pendingImage = { imageId: host.nextImage++, memoryId: allocateUser(), entry: { kind: 'start' } }
          task.staging = null; return 0
        case 'user.compile_abort':
          if (task.pendingImage) memories.delete(task.pendingImage.memoryId)
          task.pendingImage = null; task.staging = null; return undefined
        case 'user.instantiate':
          assert.equal(a, 1, 'Executable installation requires new memory')
          assert.ok(task.pendingImage)
          if (task.user) {
            assert.ok(replacementExec && task.preemption === null && task.frames.length === 2 &&
              task.frames[0].descriptor.kind === 'user-entry' && task.frames[1].descriptor.kind === 'syscall' &&
              task.frames[1].descriptor.args[0] === 221, 'Expected a direct execve syscall')
            assert.ok(tasks.every(other => other === task || other.user?.memoryId !== task.user.memoryId),
              'Replacing a shared address space is outside this fixture')
            task.pendingImage.installed = true
            return undefined
          }
          task.user = task.pendingImage; task.pendingImage = null; instantiateUser(task); return undefined
        case 'user.unwind':
          assert.ok(replacementExec && task.pendingImage?.installed && !task.yielding && task.pending === null,
            'Unwind without a committed execve')
          throw REPLACE
        case 'user.switch_entry':
          assert.ok(task.user); task.user.entry = { kind: 'callback', fn: a, arg: b }; return undefined
        case 'user.call_signal_handler': {
          assert.ok(signalCallbacks && task.user && task.userInstance, 'Signal dispatch is outside this profile')
          assert.ok(Number.isInteger(b) && b >= 1 && b <= 64, 'Invalid Linux signal number')
          const imageId = task.user.imageId
          const descriptor = { kind: 'signal', imageId, fn: a, sig: b }
          const handler = task.userInstance.exports.__indirect_function_table.get(a >>> 0)
          assert.equal(typeof handler, 'function', 'Missing user signal callback')
          assert.equal(handler.length, 1, 'Expected a one-argument signal handler')
          if (task.kernel.exports.asyncify_get_state() !== 2) userInterruptBoundary(task)
          return withFrame(task, descriptor, () => enter(task, 'user', () => handler(b)), (_result, frame) => {
            assert.equal(task.user.imageId, imageId, 'Signal handler returned to another image')
            userInterruptBoundary(task)
            trace({ kind: 'signal-return', taskId: task.id, frameId: frame.id, imageId, fn: a, sig: b })
          })
        }
        case 'user.call': return callUser()
        case 'user.read': return copyUser(false, a, b, c)
        case 'user.write': return copyUser(true, a, b, c)
        case 'user.write_zeroes': {
          const size = b >>> 0
          if (!task.user) return size
          const destination = bytesIn(memories.get(task.user.memoryId).memory, a, size)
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
        trace({ kind: 'host-call', taskId: task.id, name, args, value: value ?? null })
        return value
      }
    }
    task.kernel = makeInstance(task, 'kernel', hostImports)
  }

  if (snapshot) {
    // Initialize every instance before restoring shared images; both pinned
    // constructors normalize their passive segments, without external services.
    if (main.status !== 'new') instantiateKernel(main)
    for (const task of tasks) {
      if (task.status === 'new' || task.status === 'halted') continue
      instantiateKernel(task)
      if (task.user) instantiateUser(task)
    }
    for (const record of memoryRecords) {
      const bytes = Buffer.from(record.bytes, 'base64')
      assert.equal(bytes.length, memories.get(record.id).memory.buffer.byteLength)
      new Uint8Array(memories.get(record.id).memory.buffer).set(bytes)
    }
    if (main.kernel) restoreInstance(main.kernel, 'kernel', main.kernelState)
    for (const task of tasks) {
      if (task.kernel) restoreInstance(task.kernel, 'kernel', task.kernelState)
      if (task.userInstance) restoreInstance(task.userInstance, 'user', task.userState)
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
        bytes += codeFor(name).stackPages * page
        normalization += codeFor(name).constructorFuelLimit
      }
      bytes += task.staging?.length ?? 0
    }
    bytes += Buffer.byteLength(stringifyUserProbe({ host,
      tasks: [main, ...tasks].map(task => ({ frames: task.frames, pending: task.pending, preemption: task.preemption })) }))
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
    staging: task.staging === null ? null : Buffer.from(task.staging).toString('base64'),
    kernelState: task.kernel && task.status !== 'halted' ? readInstance(task.kernel, 'kernel') : null,
    userState: task.userInstance && task.status !== 'halted' ? readInstance(task.userInstance, 'user') : null,
  })
  const capture = () => {
    assert.equal(poison, null, 'AUTOMATIC_MACHINE_FAILED_NO_SUCCESSOR')
    assert.equal(transition, null, 'Cannot publish a running transition')
    const totalBytes = [...memories.values()].reduce((sum, item) => sum + item.memory.buffer.byteLength, 0)
    let controlBytes = 0
    for (const task of [main, ...tasks]) {
      if (task.kernel && task.status !== 'halted') controlBytes += programs.kernel.stackPages * page
      if (task.userInstance && task.status !== 'halted') controlBytes += programs.user.stackPages * page
    }
    assert.ok(totalBytes <= maximumImageBytes && controlBytes <= maximumControlBytes, 'Snapshot memory limit exceeded')
    const images = [...memories].map(([id, record]) => {
      return { id, pages: record.memory.buffer.byteLength / page, maximumPages: record.maximumPages,
        bytes: Buffer.from(new Uint8Array(record.memory.buffer)).toString('base64') }
    })
    return stringifyUserProbe({ format, binding, programs: { kernel: programs.kernel.hash, user: programs.user.hash },
      memories: images, host, machineStats, main: taskRecord(main), tasks: tasks.map(taskRecord),
      ...(meter ? { work: meter.snapshot(), lastUsage } : {}) })
  }
  const summary = () => clone({
    dispatches: host.dispatches, hostCalls: host.hostCalls, termination: host.termination, clockReads: host.clockReads,
    instructionFuel: host.instructionFuel, hostFuel: host.hostFuel, userWork: host.userWork,
    activeInvocation: host.activeInvocation, machineStats,
    ...(meter ? { work: meter.snapshot(), lastUsage } : {}),
    liveControlBytes: liveControlBytes(),
    memories: [...memories].map(([id, record]) => ({ id, bytes: record.memory.buffer.byteLength, maximumPages: record.maximumPages,
      hash: hash(new Uint8Array(record.memory.buffer)) })),
    tasks: tasks.map(task => ({ id: task.id, entry: task.entry, taskAddress: task.taskAddress, status: task.status,
      currentTask: task.kernel ? task.kernel.exports[currentTaskExport].value : null, runningCpu: word(task.taskAddress + 16),
      depth: task.depthGlobal.value,
      user: task.user, pending: task.pending, completion: task.completion, frames: task.frames,
      ...(execution ? { preemption: task.preemption } : {}),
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
        kernelGlobals: task.kernel && task.status !== 'halted' ? programs.kernel.mutable.map(item =>
          [item.internal, task.kernel.exports[item.exported].value]) : null,
        userGlobals: task.userInstance && task.status !== 'halted' ? programs.user.mutable.map(item =>
          [item.internal, task.userInstance.exports[item.exported].value]) : null })
      return clone({ memories: [...memories].map(([id, record]) => ({ id, maximumPages: record.maximumPages,
        bytes: record.memory.buffer.byteLength, hash: hash(new Uint8Array(record.memory.buffer)) })),
        host, main: state(main), tasks: tasks.map(state) })
    },
    /**
     * One transition: `suspended` or `terminated` with the fuel it used, or `failed` with the error (and no successor).
     * @returns {{ status: string, fuelUsed?: number, stopped?: any, termination?: any, usage?: any, frontier?: any, frontiers?: any, error?: string, successor?: null }}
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
              main.status = 'returned'; main.suspendedInstances = []; host.activeInvocation = null
            }
          } catch (error) {
            if (error !== HALT) throw error
            task.status = 'halted'; task.frames = []; task.suspendedInstances = []; task.pending = null; task.completion = null
            task.kernel = undefined; task.userInstance = undefined
            task.depthGlobal.value = 0
            if (signalCallbacks) assert.equal(task.preemption.length, 0, 'Cannot discard outstanding interrupts on exit')
            else if (execution) task.preemption = null
            host.activeInvocation = null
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
        const frontiers = transition.frontiers
        transition = null
        return { status: host.termination === null ? 'suspended' : 'terminated', fuelUsed, stopped,
          termination: clone(host.termination), ...(meter ? { usage: lastUsage } : {}),
          ...(frontiers ? { frontiers: clone(frontiers), ...(frontiers.length === 1 ? { frontier: clone(frontiers[0]) } : {}) } : {}) }
      } catch (error) {
        poison = error instanceof Error ? error.message : String(error)
        if (fuel.value < 0n) poison = `AUTOMATIC_MACHINE_FUEL_EXHAUSTED:${poison}`
        transition = null
        return { status: 'failed', error: poison, successor: null }
      }
    },
  }
}
