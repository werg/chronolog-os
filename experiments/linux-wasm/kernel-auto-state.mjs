// SPDX-License-Identifier: MIT
// Admission for the audited native Linux fixtures. This is deliberately pure:
// never run a guest constructor or allocate WebAssembly resources to validate
// a checkpoint. A structural check is not proof of a transition's ancestry.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'

const page = 65_536
const maxStateBytes = 256 * 1024 * 1024
const maxWireBytes = 384 * 1024 * 1024
const maxStaging = 4 * 1024 * 1024
const maxDepth = 1024 // WASM_MAX_CALL_DEPTH in the pinned metering transform
/** @type {(ok: unknown, reason: string) => asserts ok} */
const check = (ok, reason) => {
  if (!ok) throw new Error(`AUTOMATIC_MACHINE_SNAPSHOT_${reason}`)
}
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const shape = (value, fields, reason = 'SHAPE') => {
  check(record(value) && Object.keys(value).length === fields.length &&
    fields.every(key => Object.hasOwn(value, key)), reason)
}
const integer = (value, min, max, reason = 'INTEGER') =>
  check(Number.isSafeInteger(value) && value >= min && value <= max && !Object.is(value, -0), reason)
const i32 = value => integer(value, -0x8000_0000, 0x7fff_ffff, 'I32')
const counter = value => check(typeof value === 'bigint' && value >= 0n, 'COUNTER')
const array = (value, max, reason) => check(Array.isArray(value) && value.length <= max, reason)
const functions = new Set(['boot.get_devicetree', 'boot.get_initramfs', 'kernel.get_now_nsec',
  'kernel.return_address', 'kernel.boot_console_write', 'kernel.boot_console_close', 'kernel.spawn_worker',
  'user.compile_begin', 'user.compile_write', 'user.compile_end', 'user.compile_abort', 'user.instantiate',
  'user.switch_entry', 'user.read', 'user.write', 'user.write_zeroes'])

// Bound nesting and container/element count before JSON.parse's recursive
// reviver. Compact JSON is the adapter's sole wire format; reject duplicate
// fields rather than letting the second spelling erase the first.
function parseWire(text, expectedHash) {
  check(typeof text === 'string' && text.length > 0 && text.length <= maxWireBytes &&
    Buffer.byteLength(text) <= maxWireBytes, 'SIZE')
  if (expectedHash !== undefined) {
    check(typeof expectedHash === 'string' && /^[a-f0-9]{64}$/u.test(expectedHash) &&
      createHash('sha256').update(text).digest('hex') === expectedHash, 'DIGEST')
  }
  const tokens = /["{}\[\],:\s]/gu
  const nesting = []
  let token, count = 0
  while ((token = tokens.exec(text))) {
    check(++count <= 12_000_000, 'TOKENS')
    const c = token[0]
    if (c === '"') {
      let end = token.index
      for (;;) {
        end = text.indexOf('"', end + 1)
        check(end !== -1, 'JSON')
        let slash = end
        while (text[slash - 1] === '\\') slash--
        if ((end - slash) % 2 === 0) break
      }
      tokens.lastIndex = end + 1
      if (text[end + 1] === ':') {
        const names = nesting.at(-1)
        check(names && end - token.index <= 128, 'KEY')
        const key = text.slice(token.index + 1, end)
        check(!key.includes('\\') && !names.has(key), 'KEY')
        names.add(key)
      }
    } else if (c === '{' || c === '[') {
      check(nesting.length < 32, 'DEPTH')
      nesting.push(c === '{' ? new Set() : null)
    } else if (c === '}' || c === ']') {
      check(nesting.length > 0, 'JSON')
      nesting.pop()
    } else check(c === ':' || c === ',', 'JSON')
  }
  try {
    return JSON.parse(text, (_key, value, source) => {
      if (typeof value === 'number') {
        check(Number.isSafeInteger(value) && source.source === String(value), 'NUMBER')
      }
      if (record(value) && Object.hasOwn(value, 'bigint')) {
        shape(value, ['bigint'], 'BIGINT')
        const n = value.bigint
        check(typeof n === 'string' && n.length <= 79 && /^(?:0|-?[1-9][0-9]*)$/u.test(n), 'BIGINT')
        return BigInt(n)
      }
      return value
    })
  } catch (error) {
    if (error instanceof SyntaxError) check(false, 'JSON')
    throw error
  }
}

// Node's base64 decoder accepts whitespace, URL-safe spellings and non-zero
// padding bits. Check the exact alphabet and tail before decoding any image.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
function encodedSize(text, maximum) {
  check(typeof text === 'string' && text.length % 4 === 0 &&
    text.length <= Math.ceil(maximum / 3) * 4 && !/[^A-Za-z0-9+/=]/u.test(text), 'BASE64')
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
  const count = text.length * 3 / 4 - pad
  const first = text.indexOf('=')
  check(count <= maximum && (pad === 0 ? first === -1 : first === text.length - pad &&
    (alphabet.indexOf(text[first - 1]) & (pad === 2 ? 15 : 3)) === 0), 'BASE64')
  return count
}

// A small range read never decodes an entire guest memory just to inspect
// one thread-info word or an Asyncify header.
function readAt(text, at, size) {
  const group = Math.floor(at / 3)
  const end = Math.ceil((at + size) / 3)
  const word = Buffer.from(text.slice(group * 4, end * 4), 'base64')
  check(word.length >= at % 3 + size, 'WORD')
  return word.readUIntLE(at % 3, size)
}

function validateInstance(state, code, suspended) {
  shape(state, ['globals', 'stack'], 'INSTANCE')
  array(state.globals, code.globals.length, 'GLOBALS')
  check(state.globals.length === code.globals.length, 'GLOBALS')
  for (const [index, pair] of state.globals.entries()) {
    check(Array.isArray(pair) && pair.length === 2 && pair[0] === code.globals[index], 'GLOBALS')
    i32(pair[1])
  }
  if (code.inventory) {
    const { controls } = code.inventory
    const globals = new Map(state.globals)
    check(globals.get(controls.pollEnabled) === 1 && globals.get(controls.growRefused) === 0 &&
      globals.get(controls.asyncifyState) === 0 && globals.get(controls.asyncifyData) === 0, 'CONTROLS')
  }
  const size = code.stackPages * page
  check(encodedSize(state.stack, size) === size, 'STACK')
  if (suspended) {
    const top = readAt(state.stack, 0, 4)
    check(top > 8 && top <= size && top % 4 === 0 && readAt(state.stack, 4, 4) === size, 'STACK_HEADER')
  }
  return size
}

function validateAtomic(wait, kernelBytes, serial) {
  shape(wait, ['kind', 'token', 'width', 'address', 'expected', 'timeoutNs', 'deadlineNs'], 'WAIT')
  check(wait.kind === 'atomic' && [4, 8].includes(wait.width), 'WAIT')
  integer(wait.token, 1, serial, 'WAIT_TOKEN')
  integer(wait.address, 0, kernelBytes - wait.width, 'WAIT_ADDRESS')
  check(wait.address % wait.width === 0, 'WAIT_ADDRESS')
  const signed = n => check(typeof n === 'bigint' && BigInt.asIntN(64, n) === n, 'WAIT_I64')
  if (wait.width === 4) i32(wait.expected)
  else signed(wait.expected)
  signed(wait.timeoutNs)
  check(wait.timeoutNs !== 0n, 'WAIT_TIMEOUT')
  if (wait.timeoutNs < 0n) check(wait.deadlineNs === null, 'WAIT_TIMEOUT')
  else counter(wait.deadlineNs)
}

function checkEvent(event, user, id) {
  shape(event, ['eventId', 'imageId', 'execCount', 'userFuel'], 'EVENT')
  counter(event.eventId)
  counter(event.userFuel)
  integer(event.execCount, 0, 0xffff_ffff, 'EXEC_COUNT')
  check(id >= 0 && event.eventId > 0n && user && event.imageId === user.imageId, 'GENERATION')
}

function validateTableEntry(program, pointer) {
  const length = program.inventory?.tables?.[0]?.initial
  integer(pointer, 0, length === undefined ? 0x7fff_ffff : length - 1, 'TABLE_ENTRY')
}

function validateFrame(frame, taskId, user, active, execution, programs, kernelBytes) {
  shape(frame, ['id', 'descriptor'], 'FRAME')
  const d = frame.descriptor
  check(record(d) && user && d.imageId === user.imageId, 'FRAME_GENERATION')
  switch (d.kind) {
    case 'user-entry':
      shape(d, ['kind', 'imageId', 'entry', ...(execution?.replacementExec ?
        ['baseDepth', 'stackPointer', 'execCount'] : [])], 'FRAME')
      check(active.length === 1 && same(d.entry, user.entry), 'FRAME_ENTRY')
      if (execution?.replacementExec) {
        integer(d.baseDepth, 0, maxDepth, 'ENTRY_DEPTH')
        integer(d.stackPointer, 1, kernelBytes, 'ENTRY_STACK')
        integer(d.execCount, 0, 0xffff_ffff, 'EXEC_COUNT')
      }
      active.push('user')
      break
    case 'syscall':
      shape(d, ['kind', 'imageId', 'args'], 'FRAME')
      check(active.at(-1) === 'user' && Array.isArray(d.args) && d.args.length === 7, 'FRAME_SYSCALL')
      d.args.forEach(i32)
      active.push('kernel')
      break
    case 'preemption': {
      const { kind, taskId: owner, phase, ...event } = d
      check(execution?.preemptExport === 'interrupt_user' && owner === taskId &&
        active.at(-1) === 'user' && phase === 'kernel', 'FRAME_PREEMPTION')
      checkEvent(event, user, taskId)
      active.push('kernel')
      break
    }
    case 'signal':
      shape(d, ['kind', 'imageId', 'fn', 'sig'], 'FRAME')
      check(execution?.signalCallbacks === true && active.at(-1) === 'kernel', 'FRAME_SIGNAL')
      validateTableEntry(programs.user, d.fn)
      integer(d.sig, 1, 64, 'FRAME_SIGNAL')
      active.push('user')
      break
    default: check(false, 'FRAME_KIND')
  }
}

/**
 * @typedef {{ imageId: number, memoryId: string, entry: { kind: string, fn?: number, arg?: number }, installed?: boolean }} Image
 * @typedef {{ kind: string, token: number, address: number, timeoutNs: bigint, deadlineNs: bigint | null }} Wait
 * @typedef {{ kind: 'notification', token: number, notifierTaskId: number } | { kind: 'timeout', token: number, nowNs: bigint }} Completion
 * @typedef {{ id: number, descriptor: Record<string, any> }} Frame a parsed frame record; validateFrame checks its descriptor by kind
 * @typedef {{ frames: Frame[], active: string[], user: Image | null, pendingImage: Image | null,
 *   stagingBytes: number | null, halted: boolean, wait: Wait | null, completion: Completion | null,
 *   slices: bigint, dispatched: boolean }} History what the trace says one task holds
 */

// Reconstruct the references from host operations instead of accepting the
// final aliases as self-authenticating. Clone modes 1 and 2 share and copy
// respectively; neither can reuse another instance's executable generation.
function verifyHistory(snapshot, /** @type {{ execution?: any, boot?: any, maxTasks?: any, programs?: any }} */ { execution, boot, maxTasks, programs }, kernelBytes) {
  const { host, tasks } = snapshot
  const replacementExec = execution?.replacementExec === true
  let nextEntry = /** @type {{ taskId: number, descriptor: Record<string, unknown> } | null} */ (null)
  let images = 1, memories = 1, spawned = 0, entered = 0, waits = 0, dispatches = 0
  let clockReads = 0n, advanceNs = 0n, previousWork = 0n, consoleIndex = 0
  let termination = /** @type {{ reason: number, taskId: number } | null} */ (null)
  const live = new Set(['kernel'])
  const known = () => /** @type {History} */ ({ frames: [], active: ['kernel'], user: null, pendingImage: null,
    stagingBytes: null, halted: false, wait: null, completion: null, slices: 0n, dispatched: false })
  const states = new Map([[-1, known()]])
  /** @param {string | null} [shared] */
  const nextImage = shared => {
    const memoryId = shared ?? `user:${memories++}`
    live.add(memoryId)
    return { imageId: images++, memoryId, entry: { kind: 'start' } }
  }
  /** @returns {bigint} */
  const time = () => boot.clock.epochNs + clockReads * boot.clock.incrementPerReadNs + advanceNs
  const hostCall = (item, /** @type {History} */ state) => {
    const { args: a, name, value } = item
    check(functions.has(name), 'TRACE_CALL')
    // While Linux leaves execve the old instance still owns its suspended
    // syscall, but the old address space may no longer be read or cloned.
    if (state.pendingImage?.installed) {
      check(!name.startsWith('user.') && name !== 'kernel.spawn_worker', 'REPLACED_ACCESS')
    }
    array(a, 8, 'TRACE_ARGS')
    a.forEach(i32)
    if (name !== 'kernel.get_now_nsec' && value !== null) i32(value)
    switch (name) {
      case 'kernel.get_now_nsec':
        clockReads++
        check(value === time(), 'TRACE_CLOCK')
        break
      case 'kernel.boot_console_close':
        check(host.console[consoleIndex++] === 'closed', 'CONSOLE')
        break
      case 'kernel.boot_console_write':
        check(encodedSize(host.console[consoleIndex++], kernelBytes) === (a[1] >>> 0), 'CONSOLE')
        break
      case 'kernel.spawn_worker': {
        const child = tasks[spawned]
        check(child && a.length === 5 && a[0] === child.entry.fn && a[1] === child.entry.arg &&
          [0, 1, 2].includes(a[4]), 'SPAWN')
        const created = known()
        if (a[4] !== 0) {
          check(state.user, 'CLONE')
          created.user = nextImage(a[4] === 1 ? state.user.memoryId : null)
        }
        states.set(spawned++, created)
        break
      }
      case 'user.compile_begin':
        check(state.pendingImage === null && a.length === 1 && (a[0] >>> 0) <= maxStaging, 'STAGING')
        state.stagingBytes = a[0] >>> 0
        break
      case 'user.compile_write':
        check(state.stagingBytes !== null, 'STAGING')
        break
      case 'user.compile_end':
        check(state.stagingBytes !== null && state.pendingImage === null, 'COMPILE')
        state.pendingImage = nextImage()
        state.stagingBytes = null
        break
      case 'user.compile_abort':
        if (state.pendingImage) live.delete(state.pendingImage.memoryId)
        state.pendingImage = null
        state.stagingBytes = null
        break
      case 'user.instantiate':
        check(state.pendingImage && same(a, [1]), 'INSTALL')
        if (state.user) {
          const [entry, call] = state.frames
          check(replacementExec && state.frames.length === 2 && entry.descriptor.kind === 'user-entry' &&
            call.descriptor.kind === 'syscall' && call.descriptor.args[0] === 221, 'EXEC_CALL')
          check(![...states.values()].some(other => other !== state &&
            other.user?.memoryId === state.user?.memoryId), 'EXEC_SHARED')
          state.pendingImage.installed = true
          break
        }
        state.user = state.pendingImage
        state.pendingImage = null
        break
      case 'user.switch_entry':
        check(state.user && a.length === 2, 'SWITCH')
        validateTableEntry(programs.user, a[0])
        state.user.entry = { kind: 'callback', fn: a[0], arg: a[1] }
        break
    }
  }
  for (const item of host.trace) {
    check(record(item) && termination === null, 'TRACE')
    const { taskId, work, kind } = item
    const state = states.get(taskId)
    check(state && !state.halted, 'TRACE_TASK')
    if (nextEntry) {
      check(kind === 'frame-enter' && taskId === nextEntry.taskId &&
        same(item.frame?.descriptor, nextEntry.descriptor), 'EXEC_ENTRY')
      nextEntry = null
    }
    if (state.pendingImage?.installed) {
      check(['host-call', 'atomic', 'notify', 'dispatch', 'wait-completed', 'exec-replace'].includes(kind),
        'EXEC_UNWIND')
    }
    counter(work)
    check(work >= previousWork && work <= host.instructionFuel + host.hostFuel, 'TRACE_WORK')
    previousWork = work
    const fields = (...extra) => shape(item, ['kind', 'taskId', 'work', ...extra], 'TRACE_SHAPE')
    switch (kind) {
      case 'host-call':
        fields('name', 'args', 'value')
        hostCall(item, state)
        break
      case 'dispatch':
        fields('sequence')
        check(taskId >= 0 && item.sequence === ++dispatches, 'DISPATCH')
        state.dispatched = true
        break
      case 'frame-enter':
        fields('frame')
        check(item.frame?.id === ++entered && state.frames.length < maxDepth, 'FRAME_SERIAL')
        validateFrame(item.frame, taskId, state.user, state.active, execution, programs, kernelBytes)
        state.frames.push(item.frame)
        break
      case 'exec-replace': {
        fields('oldImageId', 'imageId', 'oldMemoryId', 'memoryId', 'execCount')
        const pending = state.pendingImage
        check(replacementExec && pending?.installed && !state.wait && state.frames.length === 2,
          'EXEC_UNWIND')
        const { stackPointer, baseDepth, execCount } = state.frames[0].descriptor
        const old = /** @type {Image} an installed image replaces one */ (state.user)
        check(item.oldImageId === old.imageId && item.oldMemoryId === old.memoryId &&
          item.imageId === pending.imageId && item.memoryId === pending.memoryId &&
          item.execCount === execCount + 1, 'EXEC_GENERATION')
        // No return postlude runs on the superseded entry or its syscall.
        // The checkpointable next state starts on the same kernel stack.
        live.delete(item.oldMemoryId)
        state.user = { imageId: pending.imageId, memoryId: pending.memoryId, entry: pending.entry }
        state.pendingImage = null
        state.frames = []
        state.active = ['kernel']
        nextEntry = { taskId, descriptor: { kind: 'user-entry', imageId: item.imageId,
          entry: pending.entry, stackPointer, baseDepth, execCount: item.execCount } }
        break
      }
      case 'syscall-return':
      case 'preemption-return':
      case 'signal-return': {
        const frame = state.frames.pop()
        check(frame && frame.id === item.frameId && kind === `${frame.descriptor.kind}-return`, 'FRAME_RETURN')
        state.active.pop()
        const d = frame.descriptor
        if (kind === 'syscall-return') {
          fields('frameId', 'args', 'result')
          check(same(d.args, item.args), 'SYSCALL_RETURN')
          i32(item.result)
        } else if (kind === 'signal-return') {
          fields('frameId', 'imageId', 'fn', 'sig')
          check(d.imageId === item.imageId && d.fn === item.fn && d.sig === item.sig, 'SIGNAL_RETURN')
        } else {
          fields('frameId', 'eventId')
          check(d.eventId === item.eventId, 'PREEMPTION_RETURN')
          state.slices++
        }
        break
      }
      // wait-entered spreads the pending descriptor into the trace record;
      // its serialized kind is therefore "atomic".
      case 'atomic': {
        const { taskId: _task, work: _work, active, ...pending } = item
        validateAtomic(pending, kernelBytes, host.waitSerial)
        check(!state.wait && pending.token === ++waits && same(active, state.active), 'WAIT_ENTER')
        if (pending.timeoutNs > 0n) check(pending.deadlineNs === time() + pending.timeoutNs, 'WAIT_DEADLINE')
        state.wait = pending
        break
      }
      case 'notify': {
        fields('address', 'count', 'woken')
        integer(item.address, 0, kernelBytes - 4, 'NOTIFY')
        integer(item.count, 0, 0xffff_ffff, 'NOTIFY')
        check(item.address % 4 === 0, 'NOTIFY')
        const queue = [...states].filter(([id, s]) => id !== -1 && s.wait?.address === item.address && !s.completion)
          .sort((a, b) => /** @type {Wait} */ (a[1].wait).token - /** @type {Wait} */ (b[1].wait).token).slice(0, item.count)
        check(item.woken === queue.length, 'NOTIFY_COUNT')
        for (const [, waiter] of queue) {
          waiter.completion = { kind: 'notification', token: /** @type {Wait} filtered on its wait */ (waiter.wait).token, notifierTaskId: taskId }
        }
        break
      }
      case 'wait-completed': {
        fields('pending', 'completion', 'result')
        check(state.wait && same(item.pending, state.wait), 'WAIT_RETURN')
        if (!state.completion) {
          const deadline = /** @type {bigint} */ (state.wait.deadlineNs)
          check(deadline !== null, 'WAIT_TIMEOUT')
          if (deadline > time()) advanceNs += deadline - time()
          state.completion = { kind: 'timeout', token: state.wait.token, nowNs: time() }
        }
        check(same(item.completion, state.completion) &&
          item.result === (state.completion.kind === 'timeout' ? 2 : 0), 'WAIT_COMPLETION')
        state.wait = null
        state.completion = null
        break
      }
      case 'machine-terminated':
      case 'task-halted':
        if (kind === 'machine-terminated') {
          fields('reason')
          i32(item.reason)
          termination = { reason: item.reason, taskId }
        } else fields()
        state.halted = true
        state.frames = []
        state.active = []
        break
      default: check(false, 'TRACE_KIND')
    }
  }
  check(nextEntry === null, 'EXEC_ENTRY')
  check(spawned === tasks.length && spawned <= maxTasks && same([...live], snapshot.memories.map(m => m.id)), 'MEMORY_INVENTORY')
  check(host.nextMemory === memories && host.nextImage === images && host.frameSerial === entered &&
    host.waitSerial === waits && host.dispatches === dispatches, 'SERIAL')
  check(clockReads === host.clockReads && advanceNs === host.clockAdvanceNs && consoleIndex === host.console.length &&
    same(termination, host.termination), 'HOST_HISTORY')
  return states
}

function verifyUsage(snapshot, execution, boot) {
  const { host, work, lastUsage, machineStats: stats } = snapshot
  shape(stats, ['transitions', 'automaticStops', 'kernelStops', 'userStops',
    'ownershipWindowStops', 'lastTransition'], 'STATS')
  integer(stats.transitions, 0, 10_000, 'TRANSITIONS')
  for (const key of ['automaticStops', 'kernelStops', 'userStops', 'ownershipWindowStops']) {
    integer(stats[key], 0, stats.transitions, 'STOPS')
  }
  check(stats.automaticStops === stats.kernelStops + stats.userStops &&
    stats.ownershipWindowStops <= stats.automaticStops &&
    stats.automaticStops + Number(host.termination !== null) === stats.transitions, 'STOPS')
  const last = stats.lastTransition
  if (stats.transitions === 0) check(last === null, 'LAST_TRANSITION')
  else {
    shape(last, ['maxFuel', 'quantumFuel', 'fuelUsed'], 'LAST_TRANSITION')
    integer(last.maxFuel, 1, Number.MAX_SAFE_INTEGER, 'FUEL')
    integer(last.quantumFuel, 1, last.maxFuel, 'FUEL')
    integer(last.fuelUsed, 0, last.maxFuel, 'FUEL')
  }
  check(record(host.userWork), 'USER_WORK')
  let totalUser = 0n
  for (const [id, task] of Object.entries(host.userWork)) {
    check(/^(?:0|[1-9][0-9]*)$/u.test(id) && Number(id) < snapshot.tasks.length &&
      snapshot.tasks[Number(id)].user !== null, 'USER_TASK')
    shape(task, ['fuel', 'slices', 'remainder'], 'USER_WORK')
    counter(task.fuel)
    check(task.slices === task.fuel / BigInt(boot.guestSliceFuel) &&
      task.remainder === task.fuel % BigInt(boot.guestSliceFuel), 'USER_SLICE')
    totalUser += task.fuel
  }
  check(totalUser <= host.instructionFuel, 'USER_TOTAL')
  const targets = execution?.userWorkFrontiers
  if (targets) {
    shape(host.frontiers, ['next', 'userFuel', 'lastPollFuel'], 'FRONTIERS')
    const { next, userFuel, lastPollFuel } = host.frontiers
    integer(next, 0, targets.length, 'FRONTIERS')
    counter(lastPollFuel)
    // A new user constructor can consume paid work while polls are disabled.
    // It cannot advance the last observed guest boundary or swallow a cut.
    check(userFuel === totalUser && lastPollFuel <= userFuel &&
      (next === 0 || lastPollFuel >= BigInt(targets[next - 1])) &&
      (next === targets.length || lastPollFuel < BigInt(targets[next])), 'FRONTIERS')
  }
  if (!execution) return null
  // Use the pinned meter as the single authority over counter widths,
  // scheduling policy, per-kind totals and its version-specific task schema.
  let meter
  try {
    meter = execution.createMeter(execution.policy, work)
    check(same(meter.snapshot(), work), 'METER')
  } catch {
    check(false, 'METER')
  }
  check(BigInt(work.transitions) === BigInt(stats.transitions) && BigInt(work.byKind.host) === host.hostFuel &&
    BigInt(work.byKind.kernel) + BigInt(work.byKind.user) === host.instructionFuel &&
    BigInt(work.byKind.user) === totalUser && work.tasks.length === Object.keys(host.userWork).length, 'LEDGER')
  for (const task of work.tasks) {
    check(host.userWork[task.id]?.fuel === BigInt(task.userFuelUsed), 'TASK_LEDGER')
  }
  if (stats.transitions === 0) check(lastUsage === null && work.cumulativeFuelUsed === '0', 'USAGE')
  else {
    shape(lastUsage, ['transitionIndex', 'fuelUsed', 'quantumFuelUsed', 'cumulativeFuelUsed', 'byKind'], 'USAGE')
    shape(lastUsage.byKind, ['kernel', 'user', 'host', 'restore', 'snapshot'], 'USAGE')
    let cost = 0n
    for (const [kind, amount] of Object.entries(lastUsage.byKind)) {
      integer(amount, 0, last.maxFuel, 'USAGE')
      check(BigInt(amount) <= BigInt(work.byKind[kind]), 'USAGE')
      cost += BigInt(amount)
    }
    const { kernel, user, host: hostCost } = lastUsage.byKind
    const priorCost = BigInt(work.cumulativeFuelUsed) - cost
    check(last.maxFuel === execution.policy.maxFuel && lastUsage.transitionIndex === BigInt(stats.transitions) &&
      lastUsage.cumulativeFuelUsed === BigInt(work.cumulativeFuelUsed) &&
      priorCost >= 0n && priorCost <= BigInt(last.maxFuel) * BigInt(stats.transitions - 1) &&
      lastUsage.fuelUsed === last.fuelUsed && cost === BigInt(last.fuelUsed) &&
      lastUsage.quantumFuelUsed === kernel + user + hostCost, 'USAGE')
  }
  return meter
}

function verifyEvents(task, state, execution, meter, kernel, programs) {
  if (!execution) return
  if (execution.replacementExec && state.frames.length > 0) {
    const entry = state.frames[0].descriptor
    const actual = readAt(kernel, task.taskAddress + execution.userInterruptABI.execCountOffset, 4)
    // binfmt increments exec_count just after user.instantiate; a kernel
    // poll can stop on either side of that increment before user.unwind.
    check(entry.kind === 'user-entry' && (actual === entry.execCount ||
      (state.pendingImage?.installed && actual === entry.execCount + 1)), 'EXEC_COUNT')
  }
  const events = execution.signalCallbacks ? task.preemption : task.preemption === null ? [] : [task.preemption]
  array(events, maxDepth, 'PREEMPTION')
  const paired = state.frames.filter(frame => frame.descriptor.kind === 'preemption')
  check(events.length === paired.length, 'PREEMPTION_FRAMES')
  const account = meter.task(task.id)
  check(account.completedSlices === state.slices, 'PREEMPTION_RETURNS')
  for (const [index, event] of events.entries()) {
    checkEvent(event, task.user, task.id)
    const { kind, phase, taskId, ...binding } = paired[index].descriptor
    check(same(event, binding) && event.execCount ===
      readAt(kernel, task.taskAddress + execution.userInterruptABI.execCountOffset, 4), 'PREEMPTION_BINDING')
    if (!execution.signalCallbacks) {
      check(account.preemptionRequested && event.eventId === account.completedSlices + 1n &&
        event.userFuel === account.userFuelUsed, 'PREEMPTION_ACCOUNTING')
    }
  }
  if (execution.signalCallbacks) {
    check(same(events.map(({ eventId, userFuel }) => ({ eventId, userFuel })), account.reservations),
      'PREEMPTION_RESERVATIONS')
  }
  if (execution.preemptExport && task.pending?.module === 'user' && account.preemptionRequested) {
    const abi = execution.userInterruptABI
    const saved = programs.kernel.inventory?.mutable?.find(global => global.internal === 'current_task')?.saved
    if (saved !== undefined) {
      const current = task.kernelState.globals.find(pair => pair[0] === saved)
      check(current && (current[1] >>> 0) === task.taskAddress, 'CURRENT_TASK')
    }
    check(readAt(kernel, task.taskAddress + abi.runningCpuOffset, 4) === 0 &&
      readAt(kernel, task.taskAddress + abi.inUserContextOffset, 1) === 1, 'USER_CONTEXT')
  }
}

/**
 * Validate a complete, compact v1 snapshot before restoration. Pass an
 * independently authenticated expectedHash for received bytes; the embedded
 * binding alone identifies the machine, not the state of opaque stack locals.
 */
export function admitAutomaticSnapshot(text, context, expectedHash) {
  const { format, binding, programs, boot, execution, maximumImageBytes, maximumControlBytes,
    maxTasks, maxHostCalls } = context
  const snapshot = parseWire(text, expectedHash)
  shape(snapshot, ['format', 'binding', 'programs', 'memories', 'host', 'machineStats', 'main', 'tasks',
    ...(execution ? ['work', 'lastUsage'] : [])], 'ENVELOPE')
  check(snapshot.format === format && snapshot.binding === binding &&
    same(snapshot.programs, { kernel: programs.kernel.hash, user: programs.user.hash }), 'BINDING')
  const { memories, host, tasks, main } = snapshot
  // During replacement each task may own its retiring and staged image.
  // The aggregate maximum allocation remains a separate hard limit.
  array(memories, maxTasks * (execution?.replacementExec ? 2 : 1) + 1, 'MEMORIES')
  check(memories.length > 0, 'MEMORIES')
  let capacity = 0, bytes = 0, control = 0, previousId = 0
  for (const [index, memory] of memories.entries()) {
    shape(memory, ['id', 'pages', 'maximumPages', 'bytes'], 'MEMORY')
    if (index === 0) check(memory.id === 'kernel', 'KERNEL_MEMORY')
    else {
      check(typeof memory.id === 'string' && /^user:[1-9][0-9]{0,8}$/u.test(memory.id), 'MEMORY_ID')
      const serial = Number(memory.id.slice(5))
      check(serial > previousId, 'MEMORY_ID')
      previousId = serial
    }
    const ceiling = index === 0 ? boot.maximumPages : programs.user.maxMemoryBytes / page
    check(memory.maximumPages === ceiling, 'MEMORY_CAPACITY')
    integer(memory.pages, index === 0 ? boot.initialPages : 2, ceiling, 'MEMORY_PAGES')
    capacity += ceiling * page
    check(capacity <= maximumImageBytes, 'MEMORY_LIMIT')
    const size = memory.pages * page
    check(encodedSize(memory.bytes, size) === size, 'MEMORY_BYTES')
    bytes += size
  }
  const kernelBytes = memories[0].pages * page
  const kernel = memories[0].bytes
  array(tasks, maxTasks, 'TASK_LIMIT')
  shape(host, ['clockReads', 'clockAdvanceNs', 'waitSerial', 'frameSerial', 'hostCalls', 'dispatches',
    'nextMemory', 'nextImage', 'trace', 'console', 'termination', 'activeInvocation', 'instructionFuel',
    'hostFuel', 'userWork', ...(execution?.userWorkFrontiers ? ['frontiers'] : []),
    ...(boot.bootTaskAddress == null ? ['bootstrapTaskAddress'] : [])], 'HOST')
  array(host.trace, maxHostCalls, 'TRACE_LIMIT')
  array(host.console, maxHostCalls, 'CONSOLE_LIMIT')
  check(host.hostCalls === host.trace.length, 'TRACE_COUNT')
  for (const key of ['clockReads', 'clockAdvanceNs', 'instructionFuel', 'hostFuel']) counter(host[key])
  for (const key of ['waitSerial', 'frameSerial', 'dispatches']) integer(host[key], 0, host.hostCalls, 'SERIAL')
  for (const key of ['nextMemory', 'nextImage']) integer(host[key], 1, host.hostCalls + 1, 'SERIAL')
  const bootstrap = boot.bootTaskAddress ?? host.bootstrapTaskAddress
  if (bootstrap !== null) {
    integer(bootstrap, 1, kernelBytes - 20, 'BOOTSTRAP')
    check(bootstrap % 4 === 0, 'BOOTSTRAP')
  }
  if (tasks.length) check(tasks[0]?.taskAddress === bootstrap, 'BOOT_TASK')

  const all = [main, ...tasks]
  const addresses = new Set()
  const owners = []
  for (const [index, task] of all.entries()) {
    shape(task, ['id', 'entry', 'taskAddress', 'status', 'depth', 'pending', 'completion', 'frames',
      'suspendedInstances', 'user', 'pendingImage', 'staging', 'kernelState', 'userState',
      ...(execution ? ['preemption'] : [])], 'TASK')
    check(task.id === index - 1, 'TASK_ID')
    array(task.frames, maxDepth, 'FRAME_LIMIT')
    array(task.suspendedInstances, 2, 'SUSPENDED')
    integer(task.depth, 0, maxDepth, 'CALL_DEPTH')
    if (index === 0) {
      check(task.taskAddress === 0 && same(task.entry, { kind: 'boot' }) &&
        ['new', 'returned', 'suspended'].includes(task.status), 'MAIN')
    } else {
      shape(task.entry, ['kind', 'fn', 'arg', 'name'], 'ENTRY')
      check(task.entry.kind === 'table' && typeof task.entry.name === 'string' &&
        task.entry.name.length <= 4096, 'ENTRY')
      validateTableEntry(programs.kernel, task.entry.fn)
      i32(task.entry.arg)
      check(['new', 'waiting', 'suspended', 'halted'].includes(task.status), 'TASK_STATUS')
      integer(task.taskAddress, 1, kernelBytes - (execution?.preemptExport ? 37 : 20), 'TASK_ADDRESS')
      check(task.taskAddress % 4 === 0, 'TASK_ADDRESS')
      if (task.status !== 'halted') {
        check(!addresses.has(task.taskAddress), 'TASK_ALIAS')
        addresses.add(task.taskAddress)
        if (readAt(kernel, task.taskAddress + 16, 4) === 0) owners.push(task.id)
      }
    }
  }
  const states = verifyHistory(snapshot, context, kernelBytes)
  const meter = verifyUsage(snapshot, execution, boot)
  let invocation = null
  for (const task of all) {
    const state = /** @type {History} every task has the history its spawn made */ (states.get(task.id))
    if (task.id !== -1) check(state.dispatched === (task.status !== 'new'), 'DISPATCH')
    check(same(task.user, state.user) && same(task.pendingImage, state.pendingImage), 'IMAGE_ALIAS')
    if (state.pendingImage) {
      // compile_end allocated fresh zero pages. There is no addressable
      // instance until the old stack unwinds, even after instantiate(1).
      // The canonical base64 of zero bytes uses only A and final padding.
      const staged = memories.find(memory => memory.id === state.pendingImage?.memoryId)
      check(staged?.pages === 2 && !/[^A=]/u.test(staged.bytes), 'STAGED_MEMORY')
    }
    check((task.status === 'halted') === state.halted && same(task.frames, state.frames), 'FRAME_INVENTORY')
    if (task.staging !== null) {
      const size = encodedSize(task.staging, maxStaging)
      check(size === state.stagingBytes, 'STAGING')
      bytes += size
    } else check(state.stagingBytes === null, 'STAGING')
    const paused = task.status === 'waiting' || task.status === 'suspended'
    const instances = paused ? [...new Set(state.active)] : []
    check(same(task.suspendedInstances, instances), 'SUSPENDED_INSTANCES')
    if (!paused) check(task.depth === 0 && !task.frames.length, 'INACTIVE')
    if (task.status === 'suspended') {
      check(invocation === null && state.wait === null, 'ACTIVE_INVOCATION')
      invocation = { taskId: task.id, kind: task.id === -1 ? 'boot' : 'task' }
      const pending = task.pending
      const frontier = pending?.frontier
      shape(pending, ['kind', 'module', 'active', 'ownerIds', ...(frontier ? ['frontier'] : [])], 'AUTOMATIC')
      check(pending.kind === 'automatic' && pending.module === state.active.at(-1) &&
        same(pending.active, state.active) && same(pending.ownerIds, owners), 'ACTIVE_CHAIN')
      if (frontier) {
        const index = host.frontiers?.next - 1
        check(pending.module === 'user' && index >= 0 && host.frontiers.lastPollFuel === host.frontiers.userFuel &&
          same(frontier, { index, targetUserFuel: execution.userWorkFrontiers[index],
            userFuel: host.frontiers.userFuel }), 'FRONTIER')
      }
    } else {
      check((task.status === 'waiting') === (state.wait !== null) &&
        same(task.pending, state.wait), 'PENDING')
    }
    check(same(task.completion, state.completion), 'COMPLETION')
    const live = task.status !== 'new' && task.status !== 'halted'
    for (const name of ['kernel', 'user']) {
      const saved = task[`${name}State`]
      if (live && (name === 'kernel' || task.user)) {
        control += validateInstance(saved, programs[name], instances.includes(name))
        check(control <= maximumControlBytes, 'CONTROL_LIMIT')
      } else check(saved === null, 'INSTANCE_INVENTORY')
    }
    verifyEvents(task, state, execution, meter, kernel, programs)
  }
  if (main.status === 'new') {
    check(!tasks.length && !host.hostCalls && snapshot.machineStats.transitions === 0 &&
      host.instructionFuel === 0n && host.hostFuel === 0n, 'INITIAL')
    invocation = { taskId: -1, kind: 'boot' }
  }
  check(same(host.activeInvocation, invocation) && (host.termination === null) === (invocation !== null),
    'ACTIVE_INVOCATION')
  check(bytes + control <= maxStateBytes, 'STATE_LIMIT')
  return snapshot
}
