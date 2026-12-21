import assert from 'node:assert/strict'
import test from 'node:test'
import { nativeSnapshotFixture as fixture } from './native-snapshot-fixture.mjs'
import { createAutomaticUserMachine, parseUserProbe, stringifyUserProbe } from '../experiments/linux-reentry/kernel-auto-host.mjs'
import { admitAutomaticMachineSnapshot, parseBoundedNativeSnapshot } from '../experiments/linux-reentry/kernel-snapshot-admission.mjs'

const PAGE = 65_536

const config = fixture()
function checkpoint() {
  const machine = createAutomaticUserMachine(config)
  machine.advance({ maxFuel: 1_000_000, quantumFuel: PAGE + 9 })
  return { machine, text: machine.snapshot() }
}
function admissionOptions(text, limits) {
  const saved = parseUserProbe(text)
  return { ...config, format: saved.format, binding: saved.binding, ...(limits ? { limits } : {}) }
}
const parse = text => parseBoundedNativeSnapshot(text, { maxBytes: 100_000, maxNodes: 10_000, maxDepth: 32, maxCounterBytes: 32 })

test('the real adapter restores a received control stack into fresh memories and exact successors', () => {
  const { machine, text } = checkpoint()
  const admitted = admitAutomaticMachineSnapshot(text, admissionOptions(text))
  assert.equal(admitted.main.status, 'suspended')
  assert.deepEqual(admitted.main.pending.active, ['kernel'])
  const cold = createAutomaticUserMachine(config, text)
  assert.deepEqual(cold.guestProjection(), machine.guestProjection())
  for (const quantumFuel of [1, 7, 19, 3]) {
    const expected = machine.advance({ maxFuel: 1_000_000, quantumFuel })
    assert.deepEqual(cold.advance({ maxFuel: 1_000_000, quantumFuel }), expected)
    assert.equal(cold.snapshot(), machine.snapshot())
  }
  // The parsed state belongs exclusively to this candidate; callers retain the
  // exact immutable predecessor bytes and can always reconstruct another one.
  admitted.main.kernelState.globals[0][1] = 123
  assert.equal(createAutomaticUserMachine(config, text).snapshot(), text)
})

test('raw admission bounds precede JSON/BigInt materialization and reject ambiguous encodings', () => {
  for (const text of [
    '{"x":1,"x":2}', '{"x":1,"\\u0078":2}', '{"__proto__":{}}', '{"constructor":1}',
    '{"bigint":"01"}', '{"bigint":"-0"}', '{"bigint":"2","extra":0}',
    '{"bigint":"' + '9'.repeat(1000) + '"}', '1e9999', '[1,]', '{"x":true,}',
    '['.repeat(40) + '0' + ']'.repeat(40),
  ]) assert.throws(() => parse(text), /NATIVE_SNAPSHOT_INVALID:/u)
  assert.equal(parse('{"bigint":"-1"}'), -1n)
  assert.deepEqual(parse('{"key":[true,null,"\\\"x",123]}'), { key: [true, null, '"x', 123] })
  assert.throws(() => parseBoundedNativeSnapshot('[]', { maxBytes: 1, maxNodes: 1, maxDepth: 1 }), /encoded-size/u)
  assert.throws(() => parseBoundedNativeSnapshot('[0,1]', { maxBytes: 100, maxNodes: 2, maxDepth: 4 }), /structure-limit/u)
})

test('generated malformed inventories fail before any Wasm construction and leave the predecessor retryable', () => {
  const { text } = checkpoint()
  const mutations = [
    state => { state.extraMemory = {} },
    state => { state.binding = 'f'.repeat(64) },
    state => { state.programs.user = '0'.repeat(64) },
    state => { state.memories.push({ ...state.memories[0] }) },
    state => { state.memories[0].pages = -1 },
    state => { state.memories[0].maximumPages++ },
    state => { state.memories[0].bytes = state.memories[0].bytes.slice(4) },
    state => { state.memories[0].bytes = ' ' + state.memories[0].bytes.slice(1) },
    state => { state.main.kernelState.globals.pop() },
    state => { state.main.kernelState.globals[0][1] = 0.5 },
    state => { state.main.kernelState.globals[0][0] = 'unlisted' },
    state => { state.main.kernelState.stack = 'AAAAAAAAAAAA' + state.main.kernelState.stack.slice(12) },
    state => { state.main.pending.module = 'user' },
    state => { state.main.suspendedInstances = ['kernel', 'kernel'] },
    state => { state.main.depth = 1025 },
    state => { state.host.activeInvocation.taskId = 0 },
    state => { state.host.nextImage = 2 ** 53 },
    state => { state.main.frames = [{ id: 1, descriptor: { kind: 'unknown-host-state' } }]; state.host.frameSerial = 1 },
    state => { state.main.tables = [] },
    state => { state.machineStats.automaticStops++ },
    state => { state.host.userWork = null },
    state => { state.host.console = ['AA==AA=='] },
    state => { state.main.kernelState.globals.find(([name]) => name === config.programs.kernel.inventory.asyncifyStateGlobal)[1] = 2 },
    state => { state.main.kernelState.globals.find(([name]) => name === config.programs.kernel.inventory.pollEnabledGlobal)[1] = 0 },
  ]
  let seed = 0x4e415449
  const next = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0 }
  const originals = Object.fromEntries(['Memory', 'Global', 'Instance'].map(name => [name, WebAssembly[name]]))
  let allocations = 0
  try {
    for (const [name, Constructor] of Object.entries(originals)) {
      WebAssembly[name] = new Proxy(Constructor, { construct(target, args, receiver) { allocations++; return Reflect.construct(target, args, receiver) } })
    }
    for (let index = 0; index < 96; index++) {
      const changed = parseUserProbe(text)
      mutations[index < mutations.length ? index : next() % mutations.length](changed)
      const candidate = stringifyUserProbe(changed)
      assert.throws(() => createAutomaticUserMachine(config, candidate), /NATIVE_SNAPSHOT_INVALID:/u, `mutation ${index}`)
      assert.equal(allocations, 0, 'admission must precede Wasm allocation, instantiation and constructor imports')
    }
  } finally {
    for (const [name, Constructor] of Object.entries(originals)) WebAssembly[name] = Constructor
  }
  const restored = createAutomaticUserMachine(config, text)
  const independentlyRestored = createAutomaticUserMachine(config, text)
  restored.advance({ maxFuel: 1_000_000, quantumFuel: 11 })
  independentlyRestored.advance({ maxFuel: 1_000_000, quantumFuel: 11 })
  assert.equal(restored.snapshot(), independentlyRestored.snapshot())
})

test('resource limits are external policy and refused candidates leave the predecessor retryable', () => {
  const { text } = checkpoint()
  assert.throws(() => admitAutomaticMachineSnapshot(text, admissionOptions(text, { maximumImageBytes: PAGE })), /memory-capacity/u)
  assert.throws(() => admitAutomaticMachineSnapshot(text, admissionOptions(text, { maximumControlBytes: PAGE - 1 })), /control-stack/u)
  const candidate = createAutomaticUserMachine(config, text)
  assert.equal(candidate.snapshot(), text)
  candidate.advance({ maxFuel: 1_000_000, quantumFuel: 5 })
  const cold = createAutomaticUserMachine(config, text)
  cold.advance({ maxFuel: 1_000_000, quantumFuel: 5 })
  assert.equal(candidate.snapshot(), cold.snapshot())
})

test('ordinary declared guest traps publish no successor and leave a cold-retryable predecessor', () => {
  const trappingConfig = fixture({ trapAt: 12 })
  const machine = createAutomaticUserMachine(trappingConfig)
  machine.advance({ maxFuel: 1_000_000, quantumFuel: PAGE + 9 })
  const predecessor = machine.snapshot()
  const retained = machine.advance({ maxFuel: 1_000_000, quantumFuel: 10 })
  assert.deepEqual(retained, { status: 'failed', error: 'unreachable', successor: null })
  assert.throws(() => machine.snapshot(), /FAILED_NO_SUCCESSOR/u)
  const cold = createAutomaticUserMachine(trappingConfig, predecessor)
  assert.deepEqual(cold.advance({ maxFuel: 1_000_000, quantumFuel: 10 }), retained)
  assert.throws(() => cold.snapshot(), /FAILED_NO_SUCCESSOR/u)
  // The program's normal path traps at its twelfth iteration. A shorter finite
  // prefix remains runnable from the exact unmodified ninth-iteration image.
  const retry = createAutomaticUserMachine(trappingConfig, predecessor)
  assert.equal(retry.advance({ maxFuel: 1_000_000, quantumFuel: 1 }).status, 'suspended')
  assert.equal(createAutomaticUserMachine(trappingConfig, predecessor).snapshot(), predecessor)
})

test('task, image, memory, frame and wait inventories form one closed conditional state', () => {
  const { text } = checkpoint()
  const state = parseUserProbe(text)
  // A structural fixture exercises the cross-module host state contract. Its
  // ancestry is deliberately not asserted; execution equivalence is above.
  const current = state.main
  const task = { ...parseUserProbe(stringifyUserProbe(current)), id: 0,
    entry: { kind: 'table', fn: 0, arg: 0, name: 'child' }, taskAddress: 256,
    user: { imageId: 1, memoryId: 'user:1', entry: { kind: 'start' } },
    userState: parseUserProbe(stringifyUserProbe(current.kernelState)),
    frames: [
      { id: 1, descriptor: { kind: 'user-entry', imageId: 1, entry: { kind: 'start' } } },
      { id: 2, descriptor: { kind: 'syscall', imageId: 1, args: [260, 0, 0, 0, 0, 0, 0] } },
    ], suspendedInstances: ['kernel', 'user'],
    pending: { kind: 'automatic', module: 'kernel', active: ['kernel', 'user', 'kernel'], ownerIds: [0] } }
  state.tasks = [task]
  state.main.status = 'returned'; state.main.pending = null; state.main.suspendedInstances = []
  state.memories.push({ id: 'user:1', pages: 2, maximumPages: 256, bytes: Buffer.alloc(2 * PAGE).toString('base64') })
  Object.assign(state.host, { nextMemory: 2, nextImage: 2, frameSerial: 2, hostCalls: 2,
    activeInvocation: { taskId: 0, kind: 'task' }, userWork: { 0: { fuel: 5n, slices: 0n, remainder: 5n } },
    trace: task.frames.map(frame => ({ kind: 'frame-enter', taskId: 0, frame, work: state.host.instructionFuel + state.host.hostFuel })) })
  const options = admissionOptions(text)
  const admit = candidate => admitAutomaticMachineSnapshot(stringifyUserProbe(candidate), options)
  assert.equal(admit(state).tasks[0].frames.length, 2)
  const mutations = [
    value => { value.tasks[0].id = 1 },
    value => { value.tasks[0].user.memoryId = 'absent' },
    value => { value.tasks[0].user.imageId = 0 },
    value => { value.tasks[0].frames[0].descriptor.imageId++ },
    value => { value.tasks[0].frames[0].descriptor.entry = { kind: 'callback', fn: 0, arg: 0 } },
    value => { value.tasks[0].frames[1].id = 1 },
    value => { value.tasks[0].frames[1].descriptor.args.pop() },
    value => { value.tasks[0].frames[1].descriptor.kind = 'signal-handler' },
    value => { value.tasks[0].pending.active = ['kernel', 'user'] },
    value => { value.tasks[0].pending.ownerIds = [] },
    value => { value.host.trace[1].frame.descriptor.args[0] = 220 },
    value => { value.host.trace[1].frame.id = 1 },
    value => {
      value.host.trace.push({ kind: 'syscall-return', taskId: 0, frameId: 2,
        args: value.tasks[0].frames[1].descriptor.args, result: 0, work: value.host.trace[1].work })
      value.host.hostCalls++
    },
    value => { value.tasks[0].suspendedInstances = ['kernel'] },
    value => { value.tasks[0].pendingImage = { ...value.tasks[0].user } },
    value => { value.tasks[0].userState = null },
    value => { value.host.activeInvocation = null },
    value => { value.host.userWork[0].remainder = 4n },
    value => { value.host.userWork[7] = { fuel: 0n, slices: 0n, remainder: 0n } },
    value => { value.memories.push({ id: 'user:2', pages: 2, maximumPages: 256, bytes: Buffer.alloc(2 * PAGE).toString('base64') }); value.host.nextMemory++ },
  ]
  for (const [index, mutate] of mutations.entries()) {
    const changed = parseUserProbe(stringifyUserProbe(state)); mutate(changed)
    assert.throws(() => admit(changed), /NATIVE_SNAPSHOT_INVALID:/u, `inventory mutation ${index}`)
  }
  task.status = 'waiting'
  task.pending = { kind: 'atomic', token: 1, width: 4, address: 128, expected: 0, timeoutNs: 10n, deadlineNs: 100n }
  task.completion = { kind: 'notification', token: 1, notifierTaskId: 0 }
  state.host.activeInvocation = null; state.host.waitSerial = 1; state.host.hostCalls++
  state.host.trace.push({ ...task.pending, taskId: 0, active: ['kernel', 'user', 'kernel'], work: state.host.instructionFuel + state.host.hostFuel })
  assert.equal(admit(state).tasks[0].completion.token, 1)
  for (const mutate of [
    value => { value.tasks[0].pending.address++ },
    value => { value.tasks[0].pending.width = 8 },
    value => { value.tasks[0].pending.timeoutNs = 0n },
    value => { value.tasks[0].completion.token++ },
    value => { value.tasks[0].completion.notifierTaskId++ },
    value => { value.tasks[0].pending.deadlineNs = null },
  ]) {
    const changed = parseUserProbe(stringifyUserProbe(state)); mutate(changed)
    assert.throws(() => admit(changed), /NATIVE_SNAPSHOT_INVALID:/u)
  }
})

test('an installed executable can retire only its own nested calls and acknowledged interruptions', () => {
  const { text } = checkpoint(), state = parseUserProbe(text)
  // Small structural inventory for the interval between image installation and
  // retiring the old user entry. The Linux gate checks real execution and replay.
  const { main, host } = state
  const memory = id => ({ id, pages: 2, maximumPages: 256, bytes: Buffer.alloc(2 * PAGE).toString('base64') })
  const user = id => ({ program: id === 1 ? 'user' : 'replacement', imageId: id, memoryId: 'user:' + id,
    entry: { kind: 'start' } })
  const event = { imageId: 1, execCount: 0, eventId: 1n, userFuel: 5n }
  const frames = [
    { id: 1, descriptor: { kind: 'user-entry', imageId: 1, entry: { kind: 'start' } } },
    { id: 2, descriptor: { kind: 'preemption', taskId: 0, ...event, phase: 'kernel' } },
    { id: 3, descriptor: { kind: 'signal-handler', imageId: 1, fn: 0, signal: 14 } },
    { id: 4, descriptor: { kind: 'syscall', imageId: 1, args: [221, 0, 0, 0, 0, 0, 0] } },
  ]
  const task = { ...structuredClone(main), id: 0, taskAddress: 256, entry: { kind: 'table', fn: 0, arg: 0, name: 'exec' },
    user: user(1), userState: main.kernelState, userBoundary: { kernelStackPointer: 4096, depth: 1, execCount: 0 },
    replacement: { user: user(2), state: main.kernelState }, frames, preemption: null,
    interrupts: [{ ...event, acknowledged: true }], suspendedInstances: ['kernel', 'user'],
    pending: { kind: 'automatic', module: 'kernel', active: ['kernel', 'user', 'kernel', 'user', 'kernel'], ownerIds: [0] } }
  state.tasks = [task]
  Object.assign(main, { status: 'returned', pending: null, suspendedInstances: [], preemption: null, interrupts: [],
    replacement: null, userBoundary: null })
  state.memories.push(memory('user:1'), memory('user:2'))
  // events of every kind are appended below
  /** @type {any[]} */
  const trace = frames.map(frame => ({ kind: 'frame-enter', frame: structuredClone(frame), taskId: 0, work: 5n }))
  trace.splice(2, 0, { kind: 'preemption-acknowledge', taskId: 0, eventId: 1n, boundary: 'signal', work: 5n })
  trace.push({ kind: 'image-installed', taskId: 0, oldImageId: 1, imageId: 2, memoryId: 'user:2', work: 5n })
  Object.assign(host, { nextMemory: 3, nextImage: 3, frameSerial: 4, trace, hostCalls: trace.length,
    activeInvocation: { taskId: 0, kind: 'task' }, userWork: { 0: { fuel: 5n, slices: 0n, remainder: 5n } } })
  state.programs.replacement = 'a'.repeat(64)
  state.work = { transitions: '1', cumulativeFuelUsed: '65545',
    byKind: { kernel: '4', user: '5', host: '65536', restore: '0', snapshot: '0' },
    tasks: [{ id: 0, userFuelUsed: '5' }] }
  state.lastUsage = { transitionIndex: 1n, cumulativeFuelUsed: 65545n, fuelUsed: 65545, quantumFuelUsed: 65545,
    byKind: { kernel: 4, user: 5, host: 65536, restore: 0, snapshot: 0 } }
  const options = { ...admissionOptions(text),
    programs: { ...config.programs, replacement: { ...config.programs.user, hash: state.programs.replacement } },
    execution: { policy: { maxFuel: 1_000_000, taskSliceFuel: 5 }, userReentry: 'signals-exec/v1',
      preemptExport: 'interrupt_user', userInterruptABI: { execCountOffset: 32 },
      createMeter: () => ({ snapshot: () => state.work, task: () => ({ userFuelUsed: 5n, completedSlices: 1n }) }) } }
  const admit = value => admitAutomaticMachineSnapshot(stringifyUserProbe(value), options)
  const refuse = (mutate, pattern) => {
    const copy = parseUserProbe(stringifyUserProbe(state))
    mutate(copy)
    assert.throws(() => admit(copy), pattern)
  }
  assert.deepEqual(admit(state), state)
  refuse(s => { s.tasks[0].interrupts[0].acknowledged = false }, /trace-live-interrupts/u)
  refuse(s => { s.host.trace.at(-1).memoryId = 'user:1' }, /trace-installed-image/u)
  refuse(s => { s.lastUsage.quantumFuelUsed-- }, /last-usage-sum/u)
  refuse(s => { s.lastUsage.byKind.kernel++; s.lastUsage.byKind.user-- }, /last-usage-total/u)
  refuse(s => {
    s.lastUsage.byKind.kernel--
    s.lastUsage.quantumFuelUsed--
    s.lastUsage.fuelUsed--
    s.machineStats.lastTransition.fuelUsed--
  }, /last-usage-sum/u)

  const kernel = Buffer.from(state.memories[0].bytes, 'base64')
  kernel.writeUInt32LE(1, task.taskAddress + 32)
  state.memories[0].bytes = kernel.toString('base64')
  assert.deepEqual(admit(state), state, 'a committed generation can still be unwinding the prior handler')
  task.user = task.replacement.user
  task.replacement = null
  task.userBoundary.execCount++
  task.interrupts = []
  task.frames = [{ id: 5, descriptor: { kind: 'user-entry', imageId: 2, entry: { kind: 'start' } } }]
  task.pending = { ...task.pending, active: ['kernel', 'user'], module: 'user' }
  state.memories.splice(1, 1)
  trace.push({ kind: 'image-retired', taskId: 0, oldImageId: 1, imageId: 2, frameIds: [1, 2, 3, 4],
    interruptEventIds: [1n], kernelStackPointer: 4096, depth: 1, work: 5n },
  { kind: 'frame-enter', taskId: 0, frame: task.frames[0], work: 5n })
  host.frameSerial++
  host.hostCalls = trace.length
  assert.deepEqual(admit(state), state)
  refuse(s => { s.host.trace.at(-2).frameIds.pop() }, /trace-retirement/u)
  refuse(s => { s.host.trace.at(-2).interruptEventIds.pop() }, /trace-retirement/u)
  refuse(s => { s.host.trace.at(-1).frame.descriptor.imageId = 1 }, /trace-replacement-entry/u)
})
