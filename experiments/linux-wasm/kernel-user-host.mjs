// SPDX-License-Identifier: MIT
// One-executor adapter for the exact raw-C userspace fixture. Unsupported
// signals, user exec replacement, devices and remote-copy protocols fail closed.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
export const stringifyUserProbe = (value, space) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? { bigint: String(item) } : item, space)
export const parseUserProbe = value => JSON.parse(value, (_key, item) => item?.bigint !== undefined ? BigInt(item.bigint) : item)
const clone = value => parseUserProbe(stringifyUserProbe(value))
const page = 65_536
const HALT = Symbol('intentional kernel task termination')
const maximumImageBytes = 64 * 1024 * 1024
const maxHostCalls = 200_000
const maxTasks = 128
const format = 'chronolog-native-user-machine-probe/v1'
const adapterSha256 = hash(readFileSync(new URL(import.meta.url)))

/** @param {{ programs?: any, boot?: any }} config @param {string} [snapshotText] */
export function createNativeUserMachine({ programs, boot }, snapshotText) {
  const binding = hash(stringifyUserProbe({
    format, adapterSha256, kernel: programs.kernel.hash, user: programs.user.hash,
    deviceTree: hash(boot.deviceTree), initcpio: hash(boot.initcpio), initramfs: hash(boot.initramfs),
    initialPages: boot.initialPages, initcpioAddress: boot.initcpioAddress,
    maximumPages: boot.maximumPages, bootTaskAddress: boot.bootTaskAddress,
    clock: boot.clock, userMinimumPages: 2, userMaximumPages: 256,
    maximumImageBytes, maxHostCalls, maxTasks,
  }))
  const snapshot = snapshotText === undefined ? undefined : parseUserProbe(snapshotText)
  if (snapshot) { assert.equal(snapshot.format, format); assert.equal(snapshot.binding, binding) }
  const host = snapshot ? snapshot.host : {
    clockReads: 0n, clockAdvanceNs: 0n, waitSerial: 0, frameSerial: 0,
    hostCalls: 0, dispatches: 0, nextMemory: 1, nextImage: 1,
    trace: [], console: [], termination: null,
  }
  const memories = new Map()
  const memoryRecords = snapshot?.memories ?? [{ id: 'kernel', pages: boot.initialPages, maximumPages: boot.maximumPages, bytes: null }]
  for (const record of memoryRecords) {
    assert.ok(record.pages * page <= maximumImageBytes)
    memories.set(record.id, { maximumPages: record.maximumPages,
      memory: new WebAssembly.Memory({ initial: record.pages, maximum: record.maximumPages, shared: true }) })
  }
  const kernelMemory = memories.get('kernel').memory
  const tasks = snapshot ? snapshot.tasks.map(task => ({ ...task, kernel: undefined, userInstance: undefined,
    active: [], frameCursor: 0, yielding: false })) : []
  const main = snapshot ? { ...snapshot.main, kernel: undefined, userInstance: undefined, active: [], frameCursor: 0, yielding: false }
    : newTask(-1, { kind: 'boot' }, 0, null)
  const trace = event => {
    assert.ok(++host.hostCalls <= maxHostCalls, 'Fixture host-operation limit exceeded')
    host.trace.push(event)
  }
  const clockNow = () => boot.clock.epochNs + host.clockReads * boot.clock.incrementPerReadNs + host.clockAdvanceNs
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
    stack: Buffer.from(new Uint8Array(instance.exports.chronolog_probe_stack.buffer)).toString('base64'),
  })
  const restoreInstance = (instance, name, saved) => {
    assert.deepEqual(saved.globals.map(([key]) => key), codeFor(name).globals)
    for (const [key, value] of saved.globals) instance.exports[key].value = value
    const stack = Buffer.from(saved.stack, 'base64')
    assert.equal(stack.length, codeFor(name).stackPages * page)
    new Uint8Array(instance.exports.chronolog_probe_stack.buffer).set(stack)
  }

  function newTask(id, entry, taskAddress, user) {
    return { id, entry, taskAddress, status: 'new', pending: null, completion: null, frames: [], suspendedInstances: [],
      user, staging: null, pendingImage: null, kernelState: null, userState: null,
      kernel: undefined, userInstance: undefined, active: [], frameCursor: 0, yielding: false }
  }
  function allocateUser(copyFrom) {
    const maximumPages = copyFrom === undefined ? 256 : memories.get(copyFrom).maximumPages
    const pages = copyFrom === undefined ? 2 : memories.get(copyFrom).memory.buffer.byteLength / page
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
  function withFrame(task, descriptor, fn, postlude) {
    const rewinding = task.active.some(name => instanceFor(task, name).exports.asyncify_get_state() === 2)
    let frame
    if (rewinding) {
      frame = task.frames[task.frameCursor++]
      assert.ok(frame, 'Missing resumable host frame')
      assert.deepEqual(frame.descriptor, descriptor, 'Host-frame binding changed during rewind')
    } else {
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
    const memory = memories.get(task.user.memoryId).memory
    task.userInstance = new WebAssembly.Instance(programs.user.module, {
      env: { memory },
      linux: { syscall: (...args) => withFrame(task, { kind: 'syscall', imageId: task.user.imageId, args }, () =>
        enter(task, 'kernel', () => task.kernel.exports.syscall(...args)), (result, frame) => {
        trace({ kind: 'syscall-return', taskId: task.id, frameId: frame.id, args, result })
      }) },
    })
  }
  function wait(task, width, offset, pointer, expected, timeoutNs) {
    const address = (offset >>> 0) + (pointer >>> 0)
    if (address % width !== 0 || address > kernelMemory.buffer.byteLength - width) throw new WebAssembly.RuntimeError('Invalid atomic wait address')
    if (task.kernel?.exports.asyncify_get_state() === 2) {
      assert.ok(task.pending && task.completion, 'Wait continuation requires a completion')
      assert.deepEqual([width, address, expected, timeoutNs], [task.pending.width, task.pending.address, task.pending.expected, task.pending.timeoutNs])
      assert.equal(task.pending.token, task.completion.token)
      const result = task.completion.kind === 'timeout' ? 2 : 0
      trace({ kind: 'wait-completed', taskId: task.id, pending: clone(task.pending), completion: clone(task.completion), result })
      task.pending = null; task.completion = null
      for (const name of new Set(task.active)) instanceFor(task, name).exports.asyncify_stop_rewind()
      return result
    }
    const actual = width === 4 ? Atomics.load(new Int32Array(kernelMemory.buffer, address, 1), 0)
      : Atomics.load(new BigInt64Array(kernelMemory.buffer, address, 1), 0)
    if (actual !== expected) return 1
    if (timeoutNs === 0n) return 2
    assert.ok(task.kernel && task.active.length > 0, 'The audited initializer cannot block')
    assert.equal(task.pending, null)
    task.pending = { token: ++host.waitSerial, width, address, expected, timeoutNs,
      deadlineNs: timeoutNs < 0n ? null : clockNow() + timeoutNs }
    trace({ kind: 'wait-entered', taskId: task.id, ...task.pending, active: [...task.active] })
    task.yielding = true
    task.suspendedInstances = [...new Set(task.active)]
    for (const name of task.suspendedInstances) {
      const instance = instanceFor(task, name)
      const stack = instance.exports.chronolog_probe_stack
      new Uint8Array(stack.buffer).fill(0)
      const view = new DataView(stack.buffer)
      view.setUint32(0, 8, true); view.setUint32(4, stack.buffer.byteLength, true)
      instance.exports.asyncify_start_unwind(0)
    }
    return 0
  }
  function instantiateKernel(task) {
    const copy = (data, address, capacity) => {
      assert.ok((capacity >>> 0) >= data.length)
      const destination = bytesIn(kernelMemory, address, data.length)
      assert.ok(destination)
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
      destination.set(source)
      return 0
    }
    const perform = (name, args) => {
      const [a, b, c, d, e] = args
      switch (name) {
        case 'boot.get_devicetree': assert.equal(task.id, -1); return a === 0 && b === 0 ? boot.deviceTree.length : copy(boot.deviceTree, a, b)
        case 'boot.get_initramfs': assert.equal(task.id, -1); return copy(boot.initramfs, a, b)
        case 'kernel.get_now_nsec': host.clockReads++; return clockNow()
        case 'kernel.return_address': return 0
        case 'kernel.boot_console_write': {
          const bytes = bytesIn(kernelMemory, a, b); assert.ok(bytes)
          host.console.push(Buffer.from(bytes).toString('base64')); return undefined
        }
        case 'kernel.boot_console_close': host.console.push('closed'); return undefined
        case 'kernel.spawn_worker': {
          assert.ok(tasks.length < maxTasks)
          const bytes = bytesIn(kernelMemory, c, d); assert.ok(bytes)
          let user = null
          if (e !== 0) {
            assert.ok(task.user && (e === 1 || e === 2), 'Unsupported user context for clone')
            user = { imageId: host.nextImage++, memoryId: e === 1 ? task.user.memoryId : allocateUser(task.user.memoryId), entry: { kind: 'start' } }
          }
          const id = tasks.length
          const taskAddress = task.id === -1 ? boot.bootTaskAddress : word(b) >>> 0
          const entry = { kind: 'table', fn: a, arg: b, name: new TextDecoder().decode(bytes) }
          tasks.push(newTask(id, entry, taskAddress, user))
          return 0
        }
        case 'kernel.halt_worker': task.status = 'halted'; trace({ kind: 'task-halted', taskId: task.id }); throw HALT
        case 'kernel.terminate_machine':
          host.termination = { reason: a, taskId: task.id }; trace({ kind: 'machine-terminated', ...host.termination }); throw HALT
        case 'user.compile_begin':
          assert.ok((a >>> 0) <= 4 * 1024 * 1024, 'Executable fixture limit')
          task.staging = new Uint8Array(a >>> 0); task.pendingImage = null; return 0
        case 'user.compile_write': {
          assert.ok(task.staging)
          const source = bytesIn(kernelMemory, a, c)
          if (!source || (b >>> 0) > task.staging.length - (c >>> 0)) return -22
          task.staging.set(source, b >>> 0); return 0
        }
        case 'user.compile_end':
          assert.ok(task.staging)
          assert.equal(hash(task.staging), programs.user.sourceHash, 'Only the pinned raw C image is admitted by this experiment')
          assert.ok((a >>> 0) >= 256, 'Unexpected guest memory ceiling')
          task.pendingImage = { imageId: host.nextImage++, memoryId: allocateUser(), entry: { kind: 'start' } }
          task.staging = null; return 0
        case 'user.compile_abort':
          if (task.pendingImage) memories.delete(task.pendingImage.memoryId)
          task.pendingImage = null; task.staging = null; return undefined
        case 'user.instantiate':
          assert.equal(a, 1, 'Only initial executable installation is supported')
          assert.ok(task.pendingImage && task.user === null, 'User-originated exec replacement is outside this fixture')
          task.user = task.pendingImage; task.pendingImage = null; instantiateUser(task); return undefined
        case 'user.switch_entry':
          assert.ok(task.user); task.user.entry = { kind: 'callback', fn: a, arg: b }; return undefined
        case 'user.call': {
          assert.ok(task.user && task.userInstance)
          const descriptor = { kind: 'user-entry', imageId: task.user.imageId, entry: clone(task.user.entry) }
          return withFrame(task, descriptor, () => enter(task, 'user', () => task.user.entry.kind === 'start'
            ? task.userInstance.exports._start()
            : task.userInstance.exports.__indirect_function_table.get(task.user.entry.fn >>> 0)(task.user.entry.arg)), () => {
            throw new Error('The pinned raw C entry returned without a kernel exit')
          })
        }
        case 'user.read': return copyUser(false, a, b, c)
        case 'user.write': return copyUser(true, a, b, c)
        case 'user.write_zeroes': {
          const size = b >>> 0
          if (!task.user) return size
          const destination = bytesIn(memories.get(task.user.memoryId).memory, a, size)
          if (!destination) return size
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
          if (!task.kernel) return 0
          const waiting = tasks.filter(other => other.pending?.address === at && other.completion === null)
            .sort((a, b) => a.pending.token - b.pending.token).slice(0, count >>> 0)
          for (const other of waiting) other.completion = { kind: 'notification', token: other.pending.token, notifierTaskId: task.id }
          trace({ kind: 'notify', taskId: task.id, address: at, count: count >>> 0, woken: waiting.length })
          return waiting.length
        },
      },
    }
    for (const item of WebAssembly.Module.imports(programs.kernel.module)) {
      if (item.kind !== 'function' || item.module === 'chronolog_wait_probe') continue
      hostImports[item.module] ??= {}
      const name = `${item.module}.${item.name}`
      hostImports[item.module][item.name] = (...args) => {
        assert.ok(task.kernel, 'The audited initializer has no host-service calls')
        // user.call carries a resumable host frame; its return logging would be
        // a postlude and must not run while the call chain is softly unwinding.
        if (name === 'user.call') return perform(name, args)
        const value = perform(name, args)
        trace({ kind: 'host-call', taskId: task.id, name, args, value: value ?? null })
        return value
      }
    }
    task.kernel = new WebAssembly.Instance(programs.kernel.module, hostImports)
  }

  if (snapshot) {
    // Initialize every instance before restoring shared images; both pinned
    // constructors normalize their passive segments, without external services.
    instantiateKernel(main)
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
    restoreInstance(main.kernel, 'kernel', main.kernelState)
    for (const task of tasks) {
      if (task.kernel) restoreInstance(task.kernel, 'kernel', task.kernelState)
      if (task.userInstance) restoreInstance(task.userInstance, 'user', task.userState)
      if (task.staging !== null) task.staging = new Uint8Array(Buffer.from(task.staging, 'base64'))
    }
  } else {
    new Uint8Array(kernelMemory.buffer).set(boot.initcpio, boot.initcpioAddress)
    instantiateKernel(main)
    enter(main, 'kernel', () => main.kernel.exports.boot())
    assert.equal(tasks.length, 1)
    main.status = 'returned'
  }

  const taskRecord = task => ({
    id: task.id, entry: task.entry, taskAddress: task.taskAddress, status: task.status,
    pending: task.pending, completion: task.completion, frames: task.frames, suspendedInstances: task.suspendedInstances,
    user: task.user, pendingImage: task.pendingImage,
    staging: task.staging === null ? null : Buffer.from(task.staging).toString('base64'),
    kernelState: task.kernel && task.status !== 'halted' ? readInstance(task.kernel, 'kernel') : null,
    userState: task.userInstance && task.status !== 'halted' ? readInstance(task.userInstance, 'user') : null,
  })
  const capture = () => {
    let totalBytes = 0
    const images = [...memories].map(([id, record]) => {
      totalBytes += record.memory.buffer.byteLength
      return { id, pages: record.memory.buffer.byteLength / page, maximumPages: record.maximumPages,
        bytes: Buffer.from(new Uint8Array(record.memory.buffer)).toString('base64') }
    })
    assert.ok(totalBytes <= maximumImageBytes, 'Snapshot memory limit exceeded')
    return stringifyUserProbe({ format, binding, programs: { kernel: programs.kernel.hash, user: programs.user.hash },
      memories: images, host, main: taskRecord(main), tasks: tasks.map(taskRecord) })
  }
  const summary = () => clone({
    dispatches: host.dispatches, hostCalls: host.hostCalls, termination: host.termination, clockReads: host.clockReads,
    memories: [...memories].map(([id, record]) => ({ id, bytes: record.memory.buffer.byteLength, maximumPages: record.maximumPages,
      hash: hash(new Uint8Array(record.memory.buffer)) })),
    tasks: tasks.map(task => ({ id: task.id, entry: task.entry, taskAddress: task.taskAddress, status: task.status,
      currentTask: task.kernel ? task.kernel.exports[currentTaskExport].value : null, runningCpu: word(task.taskAddress + 16),
      user: task.user, pending: task.pending, completion: task.completion, frames: task.frames,
      suspendedInstances: task.suspendedInstances })),
    traceTail: host.trace.slice(-30), consoleTail: host.console.filter(text => text !== 'closed')
      .map(text => Buffer.from(text, 'base64').toString('utf8')).join('').slice(-6000),
  })
  const target = () => tasks.find(task => task.pending && task.suspendedInstances.includes('user') &&
    task.frames.some(frame => frame.descriptor.kind === 'syscall' && frame.descriptor.args[0] === 260))

  return {
    snapshot: capture,
    summary,
    target: () => target()?.id,
    trace: () => clone(host.trace),
    step() {
      assert.equal(host.termination, null, 'Machine already terminated')
      const owners = tasks.filter(task => task.status !== 'halted' && word(task.taskAddress + 16) === 0)
      assert.equal(owners.length, 1, 'Expected one kernel-selected CPU owner')
      const task = owners[0]
      if (task.status === 'new') {
        instantiateKernel(task)
        if (task.user) instantiateUser(task)
        task.status = 'running'
      } else {
        assert.ok(task.pending, 'A resumed task must be waiting')
        if (!task.completion) {
          assert.ok(task.pending.deadlineNs !== null, 'Owned task has no notification or virtual deadline')
          const nowNs = task.pending.deadlineNs > clockNow() ? task.pending.deadlineNs : clockNow()
          host.clockAdvanceNs += nowNs - clockNow()
          task.completion = { kind: 'timeout', token: task.pending.token, nowNs }
        }
        for (const name of task.suspendedInstances) instanceFor(task, name).exports.asyncify_start_rewind(0)
      }
      task.yielding = false; task.frameCursor = 0
      trace({ kind: 'dispatch', taskId: task.id, sequence: ++host.dispatches })
      try {
        enter(task, 'kernel', () => task.kernel.exports.__indirect_function_table.get(task.entry.fn >>> 0)(task.entry.arg))
        assert.ok(task.yielding, 'Kernel task returned without yielding or exiting')
        for (const name of task.suspendedInstances) instanceFor(task, name).exports.asyncify_stop_unwind()
        task.status = 'waiting'
      } catch (error) {
        if (error !== HALT) throw error
        task.status = 'halted'; task.frames = []; task.suspendedInstances = []; task.pending = null; task.completion = null
      }
      assert.deepEqual(task.active, [])
      return { taskId: task.id, targetTaskId: target()?.id, termination: host.termination }
    },
  }
}
