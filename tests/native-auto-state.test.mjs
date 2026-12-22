// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { admitAutomaticSnapshot } from '../experiments/linux-wasm/kernel-auto-state.mjs'
import { stringifyUserProbe } from '../experiments/linux-wasm/kernel-auto-host.mjs'

const page = 65_536
const encoded = bytes => bytes.toString('base64')
const digest = text => createHash('sha256').update(text).digest('hex')
const globals = ['poll', 'growth', 'state', 'data']
const program = hash => ({
  hash, stackPages: 1, maxMemoryBytes: 2 * page, globals,
  inventory: { tables: [{ initial: 16 }],
    controls: { pollEnabled: 'poll', growRefused: 'growth', asyncifyState: 'state', asyncifyData: 'data' } },
})
const context = {
  format: 'chronolog-native-automatic-machine-probe/v1', binding: digest('fixture'),
  programs: { kernel: program(digest('kernel')), user: program(digest('user')) },
  boot: { initialPages: 1, maximumPages: 2, bootTaskAddress: 64, guestSliceFuel: 64,
    clock: { epochNs: 1_000_000_000n, incrementPerReadNs: 1_000_000n } },
  maximumImageBytes: 6 * page, maximumControlBytes: 5 * page, maxTasks: 2, maxHostCalls: 40,
}
const instance = (paused = true) => {
  const stack = Buffer.alloc(page)
  if (paused) {
    stack.writeUInt32LE(16, 0)
    stack.writeUInt32LE(page, 4)
  }
  return { globals: globals.map((key, i) => [key, Number(i === 0)]), stack: encoded(stack) }
}

// A boot task has entered userspace, cloned a second task and suspended
// inside its syscall. The child is new and has no instantiated control state.
// Typed `any`: the tests rewrite its parts into every shape admission must refuse.
/** @returns {any} */
function fixture(mode = 2) {
  const kernel = Buffer.alloc(page)
  kernel.writeInt32LE(-1, 128 + 16)
  kernel.writeUInt32LE(1, 64 + 32)
  const task = {
    id: -1, entry: { kind: 'boot' }, taskAddress: 0, status: 'returned', depth: 0,
    pending: null, completion: null, frames: [], suspendedInstances: [], user: null,
    pendingImage: null, staging: null, kernelState: instance(false), userState: null,
  }
  const parent = { ...task, id: 0, taskAddress: 64, entry: { kind: 'table', fn: 10, arg: 0, name: 'parent' },
    status: 'suspended', depth: 7, suspendedInstances: ['kernel', 'user'],
    pending: { kind: 'automatic', module: 'kernel', active: ['kernel', 'user', 'kernel'], ownerIds: [0] },
    frames: [{ id: 1, descriptor: { kind: 'user-entry', imageId: 1, entry: { kind: 'start' } } },
      { id: 2, descriptor: { kind: 'syscall', imageId: 1, args: [220, 0, 0, 0, 0, 0, 0] } }],
    user: { imageId: 1, memoryId: 'user:1', entry: { kind: 'start' } },
    kernelState: instance(), userState: instance() }
  const child = { ...task, id: 1, taskAddress: 128, entry: { kind: 'table', fn: 11, arg: 256, name: 'child' },
    status: 'new', kernelState: null,
    user: { imageId: 2, memoryId: mode === 1 ? 'user:1' : 'user:2', entry: { kind: 'start' } } }
  const memory = id => ({ id, pages: 2, maximumPages: 2, bytes: encoded(Buffer.alloc(2 * page)) })
  const call = (taskId, name, args, /** @type {number | null} */ value = 0) => ({ kind: 'host-call', taskId, name, args, value })
  const trace = [
    call(-1, 'kernel.spawn_worker', [10, 0, 0, 6, 0]),
    { kind: 'dispatch', taskId: 0, sequence: 1 },
    call(0, 'user.compile_begin', [32]),
    call(0, 'user.compile_write', [64, 0, 32]),
    call(0, 'user.compile_end', [256]),
    call(0, 'user.instantiate', [1], null),
    ...parent.frames.map(frame => ({ kind: 'frame-enter', taskId: 0, frame: structuredClone(frame) })),
    call(0, 'kernel.spawn_worker', [11, 256, 0, 5, mode]),
  ].map((event, index) => ({ ...event, work: BigInt(index + 1) }))
  return { format: context.format, binding: context.binding,
    programs: { kernel: context.programs.kernel.hash, user: context.programs.user.hash },
    memories: [{ id: 'kernel', pages: 1, maximumPages: 2, bytes: encoded(kernel) },
      memory('user:1'), ...(mode === 1 ? [] : [memory('user:2')])],
    host: { clockReads: 0n, clockAdvanceNs: 0n, waitSerial: 0, frameSerial: 2, hostCalls: trace.length,
      dispatches: 1, nextMemory: mode === 1 ? 2 : 3, nextImage: 3, trace, console: [], termination: null,
      activeInvocation: { taskId: 0, kind: 'task' }, instructionFuel: 1000n, hostFuel: 500n,
      userWork: { 0: { fuel: 100n, slices: 1n, remainder: 36n } } },
    machineStats: { transitions: 1, automaticStops: 1, kernelStops: 1, userStops: 0, ownershipWindowStops: 0,
      lastTransition: { maxFuel: 2000, quantumFuel: 1400, fuelUsed: 1500 } },
    main: task, tasks: [parent, child] }
}

const admit = (value, config = context) => admitAutomaticSnapshot(stringifyUserProbe(value), config)
const refuses = (example, changes, config = context) => {
  for (const [description, mutate] of Object.entries(changes)) {
    const state = structuredClone(example)
    mutate(state)
    assert.throws(() => admit(state, config), /AUTOMATIC_MACHINE_SNAPSHOT_/u, description)
  }
}

test('snapshot admission: shared and copied clones retain separate image generations', () => {
  for (const mode of [1, 2]) {
    const snapshot = fixture(mode)
    const text = stringifyUserProbe(snapshot)
    assert.deepEqual(admitAutomaticSnapshot(text, context, digest(text)), snapshot)
    const alternate = structuredClone(snapshot)
    alternate.memories[1].bytes = 'B' + alternate.memories[1].bytes.slice(1)
    // An opaque memory difference can be structurally valid. Only the trusted
    // predecessor digest authorizes the expected bytes.
    assert.deepEqual(admit(alternate), alternate)
    assert.throws(() => admitAutomaticSnapshot(stringifyUserProbe(alternate), context, digest(text)), /SNAPSHOT_DIGEST/u)
  }
  refuses(fixture(), {
    'private clone turned shared': s => { s.tasks[1].user.memoryId = 'user:1'; s.memories.pop() },
    'shared clone turned private': s => { s.host.trace.at(-1).args[4] = 1 },
    'image generation stolen': s => { s.tasks[1].user.imageId = 1 },
    'image alias with kernel': s => { s.tasks[0].user.memoryId = 'kernel' },
    'staging without compilation': s => { s.tasks[1].staging = 'AA==' },
    'forged allocation cursor': s => { s.host.nextMemory++ },
    'unknown top-level field': s => { s.executable = {} },
    'new task with hidden control state': s => { s.tasks[1].userState = instance(false) },
    'live task address alias': s => { s.tasks[1].taskAddress = 64 },
    'entry outside prepared table': s => { s.tasks[1].entry.fn = 16; s.host.trace.at(-1).args[0] = 16 },
    'sparse task identity': s => { s.tasks[1].id = 73 },
    'unbound program hash': s => { s.programs.user = digest('other') },
  })
})

test('snapshot admission: reject ambiguous encodings and oversized capacities before guest allocation', () => {
  const snapshot = fixture()
  const text = stringifyUserProbe(snapshot)
  for (const malformed of ['null', '{', ' '.repeat(10), '['.repeat(40) + ']'.repeat(40),
    text.replace('{"format":', '{"format":null,"format":'),
    text.replace('"pages":1', '"pages":1.0'),
    text.replace('{"bigint":"0"}', '{"bigint":"-0"}'),
    text.replace('{"bigint":"0"}', '{"bigint":"1","shadow":1}'),
    text.replace('{"bigint":"0"}', '{"bigint":"' + '9'.repeat(256) + '"}')]) {
    assert.throws(() => admitAutomaticSnapshot(malformed, context), /AUTOMATIC_MACHINE_SNAPSHOT_/u)
  }
  for (const policy of [{ maximumImageBytes: 6 * page - 1 }, { maximumControlBytes: 3 * page - 1 },
    { maxTasks: 1 }, { maxHostCalls: 8 }]) {
    assert.throws(() => admit(snapshot, { ...context, ...policy }), /AUTOMATIC_MACHINE_SNAPSHOT_/u)
  }
  refuses(snapshot, {
    'reordered memory inventory': s => s.memories.reverse(),
    'duplicate memory ID': s => { s.memories[2].id = 'user:1' },
    'fractional pages': s => { s.memories[0].pages = 1.5 },
    'negative capacity offsets larger allocation': s => { s.memories[1].maximumPages = -200 },
    'memory below declared minimum': s => { s.memories[1].pages = 1 },
    'noncanonical tail bits': s => { s.memories[0].bytes = s.memories[0].bytes.slice(0, -3) + 'B==' },
    'ignored base64 whitespace': s => { s.memories[0].bytes += '    ' },
    'extra BigInt property': s => { s.host.nextImage = { bigint: '1', another: 0 } },
  })
})

test('snapshot admission: reconstruct the active invocation, deferred calls and control inventory', () => {
  refuses(fixture(), {
    'detached invocation': s => { s.host.activeInvocation = null },
    'different owner IDs': s => { s.tasks[0].pending.ownerIds = [1] },
    'lost pending entry': s => { s.tasks[0].frames.pop() },
    'duplicate frame serial': s => { s.host.trace[7].frame.id = 1; s.tasks[0].frames[1].id = 1 },
    'frame argument drift': s => { s.tasks[0].frames[1].descriptor.args[0] = 260 },
    'forged active chain': s => { s.tasks[0].pending.active.pop() },
    'second instance omission': s => { s.tasks[0].suspendedInstances.pop() },
    'unbounded depth': s => { s.tasks[0].depth = 1025 },
    'disabled metering polls': s => { s.tasks[0].userState.globals[0][1] = 0 },
    'entered asyncify state': s => { s.tasks[0].kernelState.globals[2][1] = 1 },
    'non-i32 saved values': s => { s.tasks[0].userState.globals[3][1] = 2 ** 32 },
    'changed global order': s => { s.tasks[0].kernelState.globals.reverse() },
    'absent asyncify header': s => { s.tasks[0].kernelState.stack = instance(false).stack },
    'forged host clock': s => { s.host.clockReads++ },
    'reordered work trace': s => { s.host.trace.at(-1).work = 0n },
    'stale slice ledger': s => { s.host.userWork[0].fuel++ },
  })
})

test('snapshot admission: bound a parked syscall, its wake token and notifier to the same trace', () => {
  const snapshot = fixture()
  const { host, tasks: [parent, child] } = snapshot
  const pending = { kind: 'atomic', token: 1, width: 4, address: 80, expected: -1, timeoutNs: -1n, deadlineNs: null }
  const active = parent.pending.active
  parent.status = 'waiting'
  parent.pending = pending
  parent.completion = { kind: 'notification', token: 1, notifierTaskId: 1 }
  child.status = 'suspended'
  child.pending = { kind: 'automatic', module: 'kernel', active: ['kernel'], ownerIds: [0] }
  child.suspendedInstances = ['kernel']
  child.kernelState = instance()
  child.userState = instance(false)
  host.activeInvocation.taskId = 1
  host.waitSerial = 1
  host.dispatches++
  host.trace.push({ ...pending, taskId: 0, work: 10n, active },
    { kind: 'dispatch', sequence: 2, taskId: 1, work: 11n },
    { kind: 'notify', address: 80, count: 1, woken: 1, taskId: 1, work: 12n })
  host.hostCalls = host.trace.length
  assert.deepEqual(admit(snapshot), snapshot)
  refuses(snapshot, {
    'completion from another queue': s => { s.tasks[0].completion.token++ },
    'phantom notifier': s => { s.tasks[0].completion.notifierTaskId = 55 },
    'wake without a matching queue': s => { s.host.trace.at(-1).address += 4 },
    'misaligned parked address': s => { s.tasks[0].pending.address++; s.host.trace.at(-3).address++ },
    'non-numeric parked address': s => { s.tasks[0].pending.address = s.host.trace.at(-3).address = 80n },
    'granting a timeout to an infinite wait': s => { s.tasks[0].pending.deadlineNs = 0n },
  })
})

test('snapshot admission: nested signal interruption preserves both task reservations and image generations', () => {
  const state = fixture()
  const [task] = state.tasks
  const frames = [
    { id: 2, descriptor: { kind: 'preemption', taskId: 0, eventId: 1n,
      imageId: 1, execCount: 1, userFuel: 65n, phase: 'kernel' } },
    { id: 3, descriptor: { kind: 'signal', imageId: 1, fn: 5, sig: 10 } },
    { id: 4, descriptor: { kind: 'preemption', taskId: 0, eventId: 2n,
      imageId: 1, execCount: 1, userFuel: 130n, phase: 'kernel' } },
  ]
  task.frames.splice(1, 1, ...frames)
  task.pending.active.push('user', 'kernel')
  task.preemption = [{ eventId: 1n, imageId: 1, execCount: 1, userFuel: 65n },
    { eventId: 2n, imageId: 1, execCount: 1, userFuel: 130n }]
  state.main.preemption = []
  state.tasks[1].preemption = []
  state.host.trace.splice(7, 1, ...frames.map(frame =>
    ({ kind: 'frame-enter', taskId: 0, frame: structuredClone(frame), work: 8n })))
  state.host.hostCalls = state.host.trace.length
  state.host.frameSerial = 4
  state.host.userWork[0] = { fuel: 130n, slices: 2n, remainder: 2n }
  const policy = { maxFuel: 2000, taskSliceFuel: 64 }
  state.work = {
    transitions: '1', cumulativeFuelUsed: '1500',
    byKind: { kernel: '870', user: '130', host: '500', restore: '0', snapshot: '0' },
    tasks: [{ id: 0, userFuelUsed: '130' }],
  }
  state.lastUsage = { transitionIndex: 1n, fuelUsed: 1500, quantumFuelUsed: 1500, cumulativeFuelUsed: 1500n,
    byKind: { kernel: 870, user: 130, host: 500, restore: 0, snapshot: 0 } }
  // The meter is a trusted dependency, independently exercised with the
  // real kernel. Keep its view fixed while mutating each host binding here.
  const config = { ...context, execution: { policy, signalCallbacks: true, preemptExport: 'interrupt_user',
    userWorkFrontiers: [99, 100, 130],
    userInterruptABI: { runningCpuOffset: 16, execCountOffset: 32, inUserContextOffset: 36 },
    createMeter: () => ({ snapshot: () => state.work, task: id => ({
      completedSlices: 0n, reservations: id === 0 ? [{ eventId: 1n, userFuel: 65n },
        { eventId: 2n, userFuel: 130n }] : [],
    }) }) } }
  state.host.frontiers = { next: 2, userFuel: 130n, lastPollFuel: 126n }
  assert.deepEqual(admit(state, config), state)
  const missingReservation = { ...config.execution, createMeter: () => {
    const meter = config.execution.createMeter()
    return { ...meter, task: id => ({ ...meter.task(id), reservations: meter.task(id).reservations.slice(0, 1) }) }
  } }
  assert.throws(() => admit(state, { ...config, execution: missingReservation }), /SNAPSHOT_PREEMPTION_RESERVATIONS/u)
  for (const mutate of [
    s => s.tasks[0].preemption.reverse(),
    s => { s.tasks[0].preemption[1] = null },
    s => {
      s.machineStats.lastTransition.fuelUsed = s.lastUsage.fuelUsed = s.lastUsage.quantumFuelUsed = 0
      for (const kind of Object.keys(s.lastUsage.byKind)) s.lastUsage.byKind[kind] = 0
    },
    s => {
      const bytes = Buffer.from(s.memories[0].bytes, 'base64')
      bytes.writeUInt32LE(2, s.tasks[0].taskAddress + 32)
      s.memories[0].bytes = encoded(bytes)
    },
    s => { s.tasks[0].preemption[1].execCount++ },
    s => { s.tasks[0].frames[2].descriptor.sig = 80; s.host.trace[8].frame.descriptor.sig = 80 },
    s => { s.tasks[0].frames[2].descriptor.imageId++; s.host.trace[8].frame.descriptor.imageId++ },
    s => { s.tasks[0].preemption.pop() },
    s => { s.lastUsage.byKind.user++ },
    s => { s.host.frontiers.next = 1 },
    s => { s.host.frontiers.next = 3 },
    s => { s.host.frontiers.lastPollFuel = 131n },
    s => { s.tasks[0].pending.module = 'user' },
  ]) {
    const altered = structuredClone(state)
    mutate(altered)
    assert.throws(() => admit(altered, config), /AUTOMATIC_MACHINE_SNAPSHOT_/u)
  }
})

test('snapshot admission: execve preserves the retiring syscall until an atomic change of generation', () => {
  const snapshot = fixture(1)
  const { host, tasks: [task, child] } = snapshot
  snapshot.main.preemption = task.preemption = child.preemption = null
  // Keep the second worker but give it no user context. The old image may
  // be retired only if there is no other owner of its address space.
  child.user = null
  host.trace.at(-1).args[4] = 0
  const entry = { baseDepth: 2, stackPointer: 4096, execCount: 1 }
  Object.assign(task.frames[0].descriptor, entry)
  Object.assign(host.trace[6].frame.descriptor, entry)
  task.frames[1].descriptor.args[0] = host.trace[7].frame.descriptor.args[0] = 221
  const replacement = { imageId: 2, memoryId: 'user:2', entry: { kind: 'start' } }
  task.pendingImage = { ...replacement, installed: true }
  snapshot.memories.push({ ...snapshot.memories[1], id: replacement.memoryId })
  host.nextMemory = 3
  host.trace.push(...host.trace.slice(2, 6).map(call => ({ ...call, work: 10n })))
  host.hostCalls = host.trace.length
  host.userWork[0] = { fuel: 60n, slices: 0n, remainder: 60n }
  snapshot.work = { transitions: '1', cumulativeFuelUsed: '1500',
    byKind: { kernel: '940', user: '60', host: '500', restore: '0', snapshot: '0' },
    tasks: [{ id: 0, userFuelUsed: '60' }] }
  snapshot.lastUsage = { transitionIndex: 1n, fuelUsed: 1500, quantumFuelUsed: 1500, cumulativeFuelUsed: 1500n,
    byKind: { kernel: 940, user: 60, host: 500, restore: 0, snapshot: 0 } }
  const config = { ...context, execution: {
    replacementExec: true, preemptExport: 'interrupt_user', policy: { maxFuel: 2000, taskSliceFuel: 64 },
    userInterruptABI: { runningCpuOffset: 16, execCountOffset: 32, inUserContextOffset: 36 },
    createMeter: () => ({ snapshot: () => snapshot.work,
      task: () => ({ completedSlices: 0n, preemptionRequested: false }) }),
  } }
  const setExec = (s, value) => {
    const kernel = Buffer.from(s.memories[0].bytes, 'base64')
    kernel.writeUInt32LE(value, task.taskAddress + 32)
    s.memories[0].bytes = encoded(kernel)
  }
  assert.deepEqual(admit(snapshot, config), snapshot, 'right before the Linux generation increment')
  setExec(snapshot, 2)
  assert.deepEqual(admit(snapshot, config), snapshot, 'right after the increment with the old frames still live')
  refuses(snapshot, {
    'generation skipped': s => setExec(s, 3),
    'not an execve': s => { s.tasks[0].frames[1].descriptor.args[0] = s.host.trace[7].frame.descriptor.args[0] = 220 },
    'missing install marker': s => { delete s.tasks[0].pendingImage.installed },
    'staged memory alias': s => { s.tasks[0].pendingImage.memoryId = 'user:1' },
    'staged memory already initialized': s => { s.memories[2].bytes = 'B' + s.memories[2].bytes.slice(1) },
    'old image still shared': s => {
      s.host.trace[8].args[4] = 1
      s.tasks[1].user = { ...s.tasks[0].user, imageId: 2 }
      s.tasks[0].pendingImage.imageId = 3
      s.host.nextImage = 4
    },
    'read of retired memory': s => {
      s.host.trace.push({ kind: 'host-call', taskId: 0, name: 'user.read', args: [0, 0, 4], value: 0, work: 11n })
      s.host.hostCalls++
    },
    'execve returned into retired code': s => {
      s.host.trace.push({ kind: 'syscall-return', taskId: 0, frameId: 2, work: 11n,
        args: s.tasks[0].frames.pop().descriptor.args, result: 0 })
      s.host.hostCalls++
      s.tasks[0].pending.active.pop()
      s.tasks[0].pending.module = 'user'
    },
  }, config)

  const old = snapshot.memories.splice(1, 1)[0]
  const frame = { id: 3, descriptor: { ...task.frames[0].descriptor, imageId: 2, execCount: 2 } }
  task.user = replacement
  task.pendingImage = null
  task.frames = [frame]
  task.pending.active.pop()
  task.pending.module = 'user'
  host.trace.push({ kind: 'exec-replace', taskId: 0, oldImageId: 1, imageId: 2,
    oldMemoryId: old.id, memoryId: replacement.memoryId, execCount: 2, work: 11n },
  { kind: 'frame-enter', taskId: 0, frame: structuredClone(frame), work: 12n })
  host.frameSerial++
  host.hostCalls = host.trace.length
  assert.deepEqual(admit(snapshot, config), snapshot)
  // A fresh scheduling entry is due at this user poll. Check a synthetic
  // USER-context word independently of the executable generation.
  const due = { ...config, execution: { ...config.execution, createMeter: () => ({
    snapshot: () => snapshot.work, task: id => ({ completedSlices: 0n, preemptionRequested: id === task.id }),
  }) } }
  assert.throws(() => admit(snapshot, due), /SNAPSHOT_USER_CONTEXT/u)
  const ready = structuredClone(snapshot)
  const kernel = Buffer.from(ready.memories[0].bytes, 'base64')
  kernel[task.taskAddress + 36] = 1
  ready.memories[0].bytes = encoded(kernel)
  assert.deepEqual(admit(ready, due), ready)
  refuses(snapshot, {
    'wrong retired image': s => { s.host.trace.at(-2).oldImageId++ },
    'wrong staged memory': s => { s.host.trace.at(-2).memoryId = old.id },
    'superseded memory still resident': s => { s.memories.splice(1, 0, old) },
    'stale kernel generation': s => setExec(s, 1),
    'replacement on different stack': s => {
      s.tasks[0].frames[0].descriptor.stackPointer = s.host.trace.at(-1).frame.descriptor.stackPointer = 8192
    },
    'replacement with different call depth': s => {
      s.tasks[0].frames[0].descriptor.baseDepth = s.host.trace.at(-1).frame.descriptor.baseDepth = 3
    },
    'missing new entry': s => {
      s.host.trace.pop()
      s.host.hostCalls--
      s.host.frameSerial--
      s.tasks[0].frames = []
      s.tasks[0].pending.active = ['kernel']
      s.tasks[0].pending.module = 'kernel'
      s.tasks[0].suspendedInstances = ['kernel']
    },
  }, config)
})
