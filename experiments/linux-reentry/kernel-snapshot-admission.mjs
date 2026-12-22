// SPDX-License-Identifier: MIT
// Admission of received images for the explicitly pinned automatic-machine adapter.
// This validates a conditional state, not its execution ancestry. The caller must
// independently verify the transition before adopting it as a Chronolog result.
import { isDeepStrictEqual as equal } from 'node:util'

export const NATIVE_SNAPSHOT_ADMISSION_FORMAT = 'chronolog-native-snapshot-admission/v1'
export const NATIVE_SNAPSHOT_LIMITS = Object.freeze({
  maximumImageBytes: 64 * 1024 * 1024,
  maximumControlBytes: 160 * 1024 * 1024,
  maximumStagingBytes: 16 * 1024 * 1024,
  maximumMetadataBytes: 16 * 1024 * 1024,
  maxTasks: 128,
  maxHostCalls: 200_000,
  maxFramesPerTask: 64,
  maxJsonNodes: 4_000_000,
  maxJsonDepth: 48,
})

const PAGE = 65_536
/** @type {(label: string) => never} */
const fail = label => { throw new Error(`NATIVE_SNAPSHOT_INVALID:${label}`) }
/** @type {(condition: unknown, label: string) => asserts condition} */
const requireValue = (condition, label) => { if (!condition) fail(label) }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const keys = (value, required, optional = [], label = 'fields') => {
  requireValue(object(value), label)
  const found = Object.keys(value)
  requireValue(found.length >= required.length && found.length <= required.length + optional.length &&
    required.every(key => Object.hasOwn(value, key)) && found.every(key => required.includes(key) || optional.includes(key)), label)
}
const integer = (value, minimum, maximum, label) => requireValue(
  Number.isSafeInteger(value) && value >= minimum && value <= maximum, label)
const i32 = (value, label) => integer(value, -0x80000000, 0x7fffffff, label)
const string = (value, maximum, label) => requireValue(typeof value === 'string' && value.length <= maximum, label)
const array = (value, maximum, label) => requireValue(Array.isArray(value) && value.length <= maximum, label)

export function nativeSnapshotLimits(execution, supplied = {}) {
  const ceilings = { ...NATIVE_SNAPSHOT_LIMITS,
    ...(execution?.userReentry === 'signals-exec/v1' ? { maximumImageBytes: 80 * 1024 * 1024 } : {}) }
  const limits = { ...ceilings, ...supplied }
  for (const [key, value] of Object.entries(limits)) {
    requireValue(Object.hasOwn(ceilings, key), 'limit-field')
    integer(value, 1, ceilings[key], `limit:${key}`)
  }
  return limits
}

/**
 * @typedef {object} ParseBoundedNativeSnapshotOptions
 * @property {any} [maxBytes]
 * @property {any} [maxNodes]
 * @property {any} [maxDepth]
 * @property {number} [maxCounterBytes]
 */
/**
 * Preflight the JSON grammar before JSON.parse allocates objects or a BigInt
 * reviver runs. Bound nesting, nodes and object widths; reject duplicate decoded
 * keys (including escaped aliases). No recursive operation sees unbounded depth.
 */
export function parseBoundedNativeSnapshot(text, /** @type {ParseBoundedNativeSnapshotOptions} */ {
  maxBytes, maxNodes, maxDepth, maxCounterBytes = 32,
}) {
  requireValue(typeof text === 'string', 'encoding')
  for (const [label, value] of Object.entries({ maxBytes, maxNodes, maxDepth, maxCounterBytes })) {
    integer(value, 1, Number.MAX_SAFE_INTEGER, `parser-limit:${label}`)
  }
  requireValue(maxDepth <= 64 && maxCounterBytes <= 1024, 'parser-limit')
  requireValue(text.length <= maxBytes && Buffer.byteLength(text, 'utf8') <= maxBytes, 'encoded-size')
  const maxCounterDigits = Math.ceil(maxCounterBytes * 8 * Math.LOG10E * Math.LN2)
  const counterLimit = 1n << BigInt(maxCounterBytes * 8)
  let at = 0, nodes = 0
  const whitespace = () => { while (at < text.length && /[ \n\r\t]/u.test(text[at])) at++ }
  /** @returns {[number, number]} */
  function quoted(maximum) {
    const begin = at++
    let escaped = false
    while (at < text.length) {
      const code = text.charCodeAt(at++)
      requireValue(at - begin <= maximum + 2, 'string-size')
      if (escaped) { escaped = false; continue }
      if (code === 34) return [begin, at]
      requireValue(code >= 32, 'json-string')
      if (code === 92) escaped = true
    }
    fail('json-string')
  }
  function value(depth, isCounter = false) {
    requireValue(depth <= maxDepth && ++nodes <= maxNodes, 'json-structure-limit')
    whitespace()
    if (text[at] === '"') { quoted(isCounter ? maxCounterDigits + 1 : maxBytes); return }
    if (text[at] === '{') {
      at++; whitespace()
      const names = new Set()
      if (text[at] === '}') { at++; return }
      for (;;) {
        requireValue(text[at] === '"' && names.size < 256, 'json-object')
        const [begin, end] = quoted(256)
        let name
        try { name = JSON.parse(text.slice(begin, end)) } catch { fail('json-key') }
        requireValue(!names.has(name), 'duplicate-key')
        requireValue(!['__proto__', 'prototype', 'constructor'].includes(name), 'reserved-key')
        names.add(name); whitespace()
        requireValue(text[at++] === ':', 'json-object')
        value(depth + 1, name === 'bigint'); whitespace()
        if (text[at] === '}') { at++; return }
        requireValue(text[at++] === ',', 'json-object'); whitespace()
      }
    }
    if (text[at] === '[') {
      at++; whitespace()
      if (text[at] === ']') { at++; return }
      for (;;) {
        value(depth + 1); whitespace()
        if (text[at] === ']') { at++; return }
        requireValue(text[at++] === ',', 'json-array'); whitespace()
      }
    }
    const begin = at
    while (at < text.length && !/[\s,}\]]/u.test(text[at])) at++
    requireValue(at > begin && at - begin <= 64, 'json-scalar')
  }
  value(0); whitespace()
  requireValue(at === text.length, 'json-trailing-data')
  try {
    return JSON.parse(text, (_key, item) => {
      if (typeof item === 'number') requireValue(Number.isFinite(item), 'nonfinite-number')
      if (object(item) && Object.hasOwn(item, 'bigint')) {
        keys(item, ['bigint'], [], 'bigint-fields')
        requireValue(typeof item.bigint === 'string' && item.bigint.length <= maxCounterDigits + 1 &&
          /^(?:0|-?[1-9][0-9]*)$/u.test(item.bigint), 'bigint-encoding')
        const result = BigInt(item.bigint)
        requireValue(result > -counterLimit && result < counterLimit, 'bigint-limit')
        return result
      }
      return item
    })
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('NATIVE_SNAPSHOT_INVALID:')) throw error
    fail('json')
  }
}

// Validate canonical base64 without allocating its decoded image. In particular,
// Buffer.from's permissive whitespace/URL alphabet/truncated-padding forms fail.
function base64(value, expectedBytes, maximumBytes, label) {
  requireValue(typeof value === 'string' && value.length <= 4 * Math.ceil(maximumBytes / 3) &&
    value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(value), `${label}:base64`)
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  const bytes = value.length / 4 * 3 - padding
  requireValue(bytes >= 0 && bytes <= maximumBytes && (expectedBytes === null || bytes === expectedBytes), `${label}:size`)
  if (padding) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const final = alphabet.indexOf(value[value.length - padding - 1])
    requireValue(final >= 0 && (final & (padding === 2 ? 15 : 3)) === 0, `${label}:padding`)
  }
  return bytes
}

// Rebuild image ownership from allocation order. A task can lose its own
// image on exec or exit without releasing memory still held by a shared clone.
// No guest bytes or task-supplied reference counts are used for this check.
/**
 * A checkpoint is parsed JSON, checked field by field before it is used, so its records are open.
 * @typedef {{ program?: unknown, imageId: number, memoryId: string, entry: { kind: string, fn?: number, arg?: number } }} Image
 * @typedef {{ user: Image | null, pending: Image | null, replacement: Image | null, staging: number | null,
 *   halted: boolean, execCount: number | null, boundary: { kernelStackPointer: number, depth: number } | null }} Owner
 */
function verifyImageLifetimes(/** @type {{ main?: any, tasks?: any, host?: any }} */ { main, tasks, host }) {
  const state = () => /** @type {Owner} */ ({ user: null, pending: null, replacement: null, staging: null,
    halted: false, execCount: null, boundary: null })
  const owners = [state()]
  let nextImage = 1, nextMemory = 1, termination = null, installing = /** @type {Owner | null} */ (null)
  const allocate = (/** @type {unknown} */ program, /** @type {string | null} */ shared = null) => ({ program, imageId: nextImage++,
    memoryId: shared ?? `user:${nextMemory++}`, entry: { kind: 'start' } })
  for (const event of host.trace) {
    const owner = owners[event.taskId + 1]
    requireValue(termination === null && owner && !owner.halted, 'trace-task-lifetime')
    if (installing) requireValue(owner === installing && event.kind === 'host-call' &&
      event.name === 'user.instantiate', 'trace-install-order')
    if (event.kind === 'frame-enter') {
      const d = event.frame.descriptor
      requireValue(!owner.replacement && owner.user?.imageId === d.imageId &&
        (d.kind !== 'user-entry' || equal(d.entry, owner.user?.entry)), 'trace-entry-image')
      if (d.kind === 'preemption') {
        owner.execCount ??= d.execCount
        requireValue(owner.execCount === d.execCount, 'trace-exec-count')
      }
    } else if (event.kind === 'image-installed') {
      requireValue(!owner.replacement && owner.user?.imageId === event.oldImageId &&
        owner.pending !== null && owner.pending.imageId === event.imageId && owner.pending.memoryId === event.memoryId, 'trace-install-image')
      installing = owner
    } else if (event.kind === 'image-retired') {
      requireValue(owner.replacement?.imageId === event.imageId, 'trace-retired-image')
      const boundary = { kernelStackPointer: event.kernelStackPointer, depth: event.depth }
      owner.boundary ??= boundary
      requireValue(equal(owner.boundary, boundary), 'trace-retirement-boundary')
      if (owner.execCount !== null) {
        requireValue(owner.execCount < 0xffffffff, 'trace-exec-count')
        owner.execCount++
      }
      owner.user = owner.replacement
      owner.replacement = null
    } else if (event.kind === 'task-halted' || event.kind === 'machine-terminated') {
      if (event.kind === 'machine-terminated') termination = { taskId: event.taskId, reason: event.reason }
      Object.assign(owner, state(), { halted: true })
    } else if (event.kind === 'host-call') {
      const { args } = event
      switch (event.name) {
        case 'kernel.spawn_worker': {
          const child = tasks[owners.length - 1], mode = args[4]
          requireValue(child && args.length === 5 && args[0] === child.entry.fn && args[1] === child.entry.arg &&
            [0, 1, 2].includes(mode), 'trace-spawn')
          const created = state()
          if (mode !== 0) {
            requireValue(owner.user && !owner.replacement, 'trace-clone-image')
            created.user = allocate(owner.user.program, mode === 1 ? owner.user.memoryId : null)
          }
          owners.push(created)
          break
        }
        case 'user.compile_begin':
          requireValue(!owner.pending && !owner.replacement && owner.staging === null, 'trace-compile-begin')
          integer(args[0], 0, 4 * 1024 * 1024, 'trace-staging')
          owner.staging = args[0]
          break
        case 'user.compile_write':
          requireValue(owner.staging !== null, 'trace-compile-write')
          break
        case 'user.compile_end':
          requireValue(owner.staging !== null && ['user', 'replacement'].includes(event.program), 'trace-compile-end')
          owner.pending = allocate(event.program)
          owner.staging = null
          break
        case 'user.compile_abort':
          owner.pending = null; owner.staging = null
          break
        case 'user.instantiate':
          requireValue(args[0] === 1 && owner.pending && !!owner.user === !!installing, 'trace-install-order')
          if (installing) owner.replacement = owner.pending
          else owner.user = owner.pending
          installing = null; owner.pending = null
          break
        case 'user.switch_entry':
          requireValue(owner.user && !owner.replacement, 'trace-switch-image')
          owner.user.entry = { kind: 'callback', fn: args[0], arg: args[1] }
          break
      }
    }
  }
  requireValue(!installing && owners.length === tasks.length + 1 && host.nextImage === nextImage &&
    host.nextMemory === nextMemory && equal(termination, host.termination), 'trace-image-inventory')
  for (const [index, task] of [main, ...tasks].entries()) {
    const owner = owners[index]
    if (owner.execCount !== null) requireValue(owner.execCount === task.userBoundary?.execCount, 'trace-exec-count')
    if (owner.boundary) requireValue(owner.boundary.depth === task.userBoundary?.depth &&
      owner.boundary.kernelStackPointer === task.userBoundary.kernelStackPointer, 'trace-retirement-boundary')
    requireValue((task.status === 'halted') === owner.halted && equal(task.user, owner.user) &&
      equal(task.pendingImage, owner.pending) && equal(task.replacement?.user ?? null, owner.replacement) &&
      (task.staging === null ? null : Buffer.byteLength(task.staging, 'base64')) === owner.staging, 'trace-image-lifetime')
  }
}

// Reconstruct the live host calls independently of the task inventory. An
// entry remains live across a yield. Only its own matching return, a task
// halt, or the exact retirement of the old image can remove it.
function verifyControlHistory(saved, limits) {
  const tasks = [saved.main, ...saved.tasks]
  const histories = tasks.map(() => ({ frames: /** @type {{ id: number, descriptor: Record<string, any> }[]} */ ([]),
    installed: /** @type {Record<string, any> | null} parsed `image-installed` event */ (null),
    acknowledged: new Set(), completed: 0n }))
  let serial = 0, restart = /** @type {Record<string, any> | null} parsed `image-retired` event */ (null)
  for (const event of saved.host.trace) {
    const history = histories[event.taskId + 1]
    const { frames, acknowledged, installed } = history
    const top = frames.at(-1)
    if (restart) {
      requireValue(event.kind === 'frame-enter' && event.taskId === restart.taskId &&
        event.frame.descriptor.kind === 'user-entry' && event.frame.descriptor.imageId === restart.imageId,
      'trace-replacement-entry')
      restart = null
    }
    switch (event.kind) {
      case 'frame-enter': {
        const { kind, imageId } = event.frame.descriptor
        requireValue(event.frame.id === ++serial && frames.length < limits.maxFramesPerTask, 'trace-frame-sequence')
        if (!top) requireValue(kind === 'user-entry', 'trace-frame-root')
        else {
          const user = ['user-entry', 'signal-handler'].includes(top.descriptor.kind)
          requireValue(top.descriptor.imageId === imageId &&
            (user ? kind === 'syscall' || kind === 'preemption' : kind === 'signal-handler'), 'trace-frame-call')
        }
        if (kind === 'preemption') {
          requireValue(event.frame.descriptor.taskId === event.taskId &&
            event.frame.descriptor.eventId === history.completed + 1n, 'trace-interrupt-sequence')
        }
        frames.push(event.frame)
        break
      }
      case 'preemption-acknowledge':
        requireValue(top?.descriptor.kind === 'preemption' && top.descriptor.eventId === event.eventId &&
          !acknowledged.has(event.eventId), 'trace-interrupt-acknowledgment')
        acknowledged.add(event.eventId)
        history.completed++
        break
      case 'preemption-return':
      case 'signal-return':
      case 'syscall-return': {
        requireValue(top !== undefined && top.id === event.frameId, 'trace-frame-return')
        const d = top.descriptor
        if (event.kind === 'preemption-return') {
          requireValue(d.kind === 'preemption' && d.eventId === event.eventId, 'trace-interrupt-return')
          if (!acknowledged.delete(event.eventId)) history.completed++
        } else if (event.kind === 'signal-return') {
          requireValue(d.kind === 'signal-handler' && d.signal === event.signal, 'trace-signal-return')
        } else requireValue(d.kind === 'syscall' && equal(d.args, event.args), 'trace-syscall-return')
        frames.pop()
        break
      }
      case 'image-installed':
        requireValue(!installed && top?.descriptor.imageId === event.oldImageId, 'trace-install-generation')
        history.installed = event
        break
      case 'image-retired': {
        const interrupts = frames.filter(frame => frame.descriptor.kind === 'preemption')
          .map(frame => frame.descriptor.eventId)
        requireValue(installed !== null && installed.oldImageId === event.oldImageId && installed.imageId === event.imageId &&
          equal(event.frameIds, frames.map(frame => frame.id)) && equal(event.interruptEventIds, interrupts) &&
          interrupts.every(id => acknowledged.has(id)), 'trace-retirement')
        restart = event
        history.installed = null
        acknowledged.clear()
        frames.length = 0
        break
      }
      case 'task-halted':
      case 'machine-terminated':
        if (event.frameIds) requireValue(equal(event.frameIds, frames.map(frame => frame.id)) &&
          equal(event.interruptEventIds, frames.filter(frame => frame.descriptor.kind === 'preemption')
            .map(frame => frame.descriptor.eventId)), 'trace-halt-retirement')
        history.installed = null
        acknowledged.clear()
        frames.length = 0
        break
    }
  }
  requireValue(restart === null, 'trace-replacement-entry')
  for (const [index, task] of tasks.entries()) {
    const { frames, installed, acknowledged } = histories[index]
    requireValue(equal(frames, task.frames), 'trace-live-frames')
    for (const event of task.interrupts ?? []) {
      requireValue(acknowledged.has(event.eventId) === event.acknowledged, 'trace-live-interrupts')
    }
    requireValue(installed ? task.user?.imageId === installed.oldImageId &&
      task.replacement?.user.imageId === installed.imageId && task.replacement.user.memoryId === installed.memoryId
      : !task.replacement, 'trace-installed-image')
  }
  return histories.map(history => history.completed)
}

/**
 * @typedef {object} AdmitAutomaticMachineSnapshotOptions
 * @property {any} [format]
 * @property {any} [binding]
 * @property {any} [programs]
 * @property {any} [boot]
 * @property {any} [execution]
 * @property {Record<string, any>} [limits]
 */
/**
 * Validate everything before the caller allocates Wasm memory, constructs an
 * instance, normalizes passive segments or invokes a host import. `programs`,
 * boot, binding and limits must come from the host-qualified pinned descriptor,
 * never from the received state. Returned objects are newly parsed and unaliased.
 * Only the adapter's named host-frame variants are supported; unknown state is
 * refused, not silently dropped. Arbitrary Wasm tables/references/EH/segments are
 * outside this contract and require another qualified compiler/adapter profile.
 */
export function admitAutomaticMachineSnapshot(text, /** @type {AdmitAutomaticMachineSnapshotOptions} */ {
  format, binding, programs, boot, execution = null, limits: suppliedLimits = {},
}) {
  const limits = nativeSnapshotLimits(execution, suppliedLimits)
  const maxCounterBytes = execution?.policy.maxCounterBytes ?? 32
  const execReentry = execution?.userReentry === 'signals-exec/v1'
  const releaseOnHalt = execution?.releaseOnHalt ?? false
  requireValue(releaseOnHalt === false || (releaseOnHalt === true && execReentry), 'release-policy')
  const signalReentry = execution?.userReentry === 'signals/v1' || execReentry
  requireValue(execution?.userReentry === undefined || signalReentry, 'unsupported-user-reentry')
  integer(maxCounterBytes, 8, 1024, 'counter-policy')
  const counterLimit = 1n << BigInt(maxCounterBytes * 8)
  const counter = (value, label) => requireValue(typeof value === 'bigint' && value >= 0n && value < counterLimit, label)
  const maxBytes = 4 * Math.ceil((limits.maximumImageBytes + limits.maximumControlBytes + limits.maximumStagingBytes) / 3) +
    limits.maximumMetadataBytes
  const saved = parseBoundedNativeSnapshot(text, {
    maxBytes, maxNodes: limits.maxJsonNodes, maxDepth: limits.maxJsonDepth, maxCounterBytes,
  })
  keys(saved, ['format', 'binding', 'programs', 'memories', 'host', 'machineStats', 'main', 'tasks',
    ...(execution ? ['work', 'lastUsage'] : [])], [], 'snapshot-fields')
  requireValue(saved.format === format && saved.binding === binding, 'binding')
  const programNames = ['kernel', 'user', ...(execReentry ? ['replacement'] : [])]
  keys(saved.programs, programNames, [], 'programs')
  requireValue(programNames.every(name => programs[name] !== undefined && saved.programs[name] === programs[name].hash), 'programs')
  array(saved.tasks, limits.maxTasks, 'tasks')
  const count = saved.tasks.length
  const taskId = (value, label) => integer(value, -1, count - 1, label)
  const host = saved.host
  keys(host, ['clockReads', 'clockAdvanceNs', 'waitSerial', 'frameSerial', 'hostCalls', 'dispatches', 'nextMemory', 'nextImage',
    'trace', 'console', 'termination', 'activeInvocation', 'instructionFuel', 'hostFuel', 'userWork',
    ...(execution?.userWorkFrontiers ? ['frontiers'] : []), ...(boot.bootTaskAddress == null ? ['bootstrapTaskAddress'] : [])], [], 'host-fields')
  for (const name of ['clockReads', 'clockAdvanceNs', 'instructionFuel', 'hostFuel']) counter(host[name], `host:${name}`)
  for (const name of ['waitSerial', 'frameSerial', 'hostCalls', 'dispatches']) integer(host[name], 0, limits.maxHostCalls, `host:${name}`)
  for (const name of ['nextMemory', 'nextImage']) integer(host[name], 1, limits.maxHostCalls + 1, `host:${name}`)
  array(host.trace, limits.maxHostCalls, 'trace')
  requireValue(host.trace.length === host.hostCalls, 'host-call-count')
  array(host.console, limits.maxHostCalls, 'console')

  let encodedBlobs = 0, imageBytes = 0, imageCapacity = 0, controlBytes = 0, stagingBytes = 0
  array(saved.memories, limits.maxTasks + 1, 'memories')
  requireValue(saved.memories.length > 0, 'kernel-memory')
  const memories = new Map()
  for (const record of saved.memories) {
    keys(record, ['id', 'pages', 'maximumPages', 'bytes'], [], 'memory-fields')
    string(record.id, 32, 'memory-id')
    requireValue(!memories.has(record.id), 'duplicate-memory')
    if (record.id === 'kernel') {
      requireValue(record.maximumPages === boot.maximumPages, 'kernel-memory-maximum')
      integer(record.pages, boot.initialPages, boot.maximumPages, 'kernel-memory-pages')
    } else {
      requireValue(/^user:[1-9][0-9]*$/u.test(record.id), 'memory-id')
      integer(Number(record.id.slice(5)), 1, host.nextMemory - 1, 'memory-generation')
      requireValue(record.maximumPages === 256, 'user-memory-maximum')
      integer(record.pages, 2, 256, 'user-memory-pages')
    }
    const bytes = record.pages * PAGE
    base64(record.bytes, bytes, limits.maximumImageBytes, 'memory')
    encodedBlobs += record.bytes.length
    imageBytes += bytes; imageCapacity += record.maximumPages * PAGE
    requireValue(imageBytes <= limits.maximumImageBytes && imageCapacity <= limits.maximumImageBytes, 'memory-capacity')
    memories.set(record.id, record)
  }
  const kernel = memories.get('kernel')
  requireValue(kernel !== undefined && saved.memories[0].id === 'kernel', 'kernel-memory')
  const kernelBytes = kernel.pages * PAGE
  const pointer = (value, width, label) => {
    integer(value, 0, kernelBytes - width, label)
    requireValue(value % Math.min(width, 4) === 0, label)
  }
  const kernelWord = offset => {
    pointer(offset, 4, 'kernel-word-address')
    const start = Math.floor(offset / 3), end = Math.ceil((offset + 4) / 3)
    return Buffer.from(kernel.bytes.slice(start * 4, end * 4), 'base64').readUInt32LE(offset - start * 3)
  }
  if (boot.bootTaskAddress == null && host.bootstrapTaskAddress !== null) pointer(host.bootstrapTaskAddress, 20, 'bootstrap-task')
  if (host.termination !== null) {
    keys(host.termination, ['reason', 'taskId'], [], 'termination'); i32(host.termination.reason, 'termination-reason')
    taskId(host.termination.taskId, 'termination-task')
  }
  if (host.activeInvocation !== null) {
    keys(host.activeInvocation, ['taskId', 'kind'], [], 'active-invocation')
    taskId(host.activeInvocation.taskId, 'active-task')
    requireValue(host.activeInvocation.kind === (host.activeInvocation.taskId === -1 ? 'boot' : 'task'), 'active-kind')
  }

  const imageIds = new Set(), referencedMemories = new Set(['kernel']), memoryUsers = new Map(), exclusiveMemories = new Set(), frameIds = new Set(), waitTokens = new Set()
  const entry = (value, kind, label, suppliedProgram = undefined) => {
    if (kind === 'boot' || kind === 'start') keys(value, ['kind'], [], label)
    else {
      keys(value, ['kind', 'fn', 'arg', ...(kind === 'table' ? ['name'] : [])], [], label)
      i32(value.fn, `${label}:function`); i32(value.arg, `${label}:argument`)
      if (kind === 'table') string(value.name, 4096, `${label}:name`)
      const program = suppliedProgram === undefined ? kind === 'table' ? programs.kernel : programs.user : suppliedProgram
      const table = program?.inventory?.tables.find(item => item.exports.includes('__indirect_function_table'))
      if (table) requireValue((value.fn >>> 0) < table.minimum, `${label}:table-index`)
    }
    requireValue(value.kind === kind, label)
  }
  const image = (value, label) => {
    keys(value, ['imageId', 'memoryId', 'entry', ...(execReentry ? ['program'] : [])], [], label)
    if (execReentry) requireValue(value.program === 'user' || value.program === 'replacement', `${label}:program`)
    integer(value.imageId, 1, host.nextImage - 1, `${label}:generation`)
    requireValue(!imageIds.has(value.imageId), 'duplicate-image-generation'); imageIds.add(value.imageId)
    requireValue(value.memoryId !== 'kernel' && memories.has(value.memoryId), `${label}:memory`)
    referencedMemories.add(value.memoryId)
    memoryUsers.set(value.memoryId, (memoryUsers.get(value.memoryId) ?? 0) + 1)
    requireValue(value.entry?.kind === 'start' || value.entry?.kind === 'callback', `${label}:entry`)
    entry(value.entry, value.entry.kind, `${label}:entry`, programs[execReentry ? value.program : 'user'])
  }
  const preemption = (value, task, label) => {
    keys(value, ['eventId', 'imageId', 'execCount', 'userFuel'], [], label)
    counter(value.eventId, `${label}:event`); requireValue(value.eventId > 0n, `${label}:event`)
    counter(value.userFuel, `${label}:fuel`); integer(value.execCount, 0, 0xffffffff, `${label}:exec`)
    requireValue(execution?.preemptExport === 'interrupt_user' && task.user !== null && value.imageId === task.user.imageId, `${label}:image`)
  }
  const atomic = (value, label, extras = []) => {
    keys(value, ['kind', 'token', 'width', 'address', 'expected', 'timeoutNs', 'deadlineNs', ...extras], [], label)
    requireValue(value.kind === 'atomic' && [4, 8].includes(value.width), label)
    integer(value.token, 1, host.waitSerial, `${label}:token`)
    pointer(value.address, value.width, `${label}:address`)
    requireValue(value.address % value.width === 0, `${label}:alignment`)
    if (value.width === 4) i32(value.expected, `${label}:expected`)
    else requireValue(typeof value.expected === 'bigint' && BigInt.asIntN(64, value.expected) === value.expected, `${label}:expected`)
    requireValue(typeof value.timeoutNs === 'bigint' && BigInt.asIntN(64, value.timeoutNs) === value.timeoutNs && value.timeoutNs !== 0n, `${label}:timeout`)
    if (value.timeoutNs < 0n) requireValue(value.deadlineNs === null, `${label}:deadline`)
    else counter(value.deadlineNs, `${label}:deadline`)
  }
  const completion = (value, label) => {
    requireValue(value?.kind === 'timeout' || value?.kind === 'notification', label)
    keys(value, ['kind', 'token', value.kind === 'timeout' ? 'nowNs' : 'notifierTaskId'], [], label)
    integer(value.token, 1, host.waitSerial, `${label}:token`)
    if (value.kind === 'timeout') counter(value.nowNs, `${label}:time`)
    else taskId(value.notifierTaskId, `${label}:notifier`)
  }
  const modules = (value, maximum, label) => {
    array(value, maximum, label)
    requireValue(value.every(name => name === 'kernel' || name === 'user'), label)
  }
  const syscallArgs = (args, label) => { array(args, 7, label); requireValue(args.length === 7, label); args.forEach(arg => i32(arg, label)) }
  function frame(value, task, live) {
    keys(value, ['id', 'descriptor'], [], 'frame')
    integer(value.id, 1, host.frameSerial, 'frame-id')
    const descriptor = value.descriptor
    requireValue(object(descriptor), 'frame-descriptor')
    if (descriptor.kind === 'user-entry') {
      keys(descriptor, ['kind', 'imageId', 'entry'], [], 'user-frame')
      requireValue(descriptor.entry?.kind === 'start' || descriptor.entry?.kind === 'callback', 'user-frame-entry')
      entry(descriptor.entry, descriptor.entry.kind, 'user-frame-entry', live ? programs[execReentry ? task.user?.program : 'user'] : null)
      if (live) requireValue(task.user !== null && descriptor.imageId === task.user.imageId && equal(descriptor.entry, task.user.entry), 'user-frame-image')
    } else if (descriptor.kind === 'syscall') {
      keys(descriptor, ['kind', 'imageId', 'args'], [], 'syscall-frame'); syscallArgs(descriptor.args, 'syscall-args')
      if (live) requireValue(task.user !== null && descriptor.imageId === task.user.imageId, 'syscall-frame-image')
    } else if (descriptor.kind === 'preemption') {
      keys(descriptor, ['kind', 'taskId', 'eventId', 'imageId', 'execCount', 'userFuel', 'phase'], [], 'preemption-frame')
      taskId(descriptor.taskId, 'preemption-task'); requireValue(descriptor.phase === 'kernel', 'preemption-phase')
      const event = { eventId: descriptor.eventId, imageId: descriptor.imageId, execCount: descriptor.execCount, userFuel: descriptor.userFuel }
      if (live) {
        preemption(event, task, 'preemption-frame')
        const pending = signalReentry ? task.interrupts.find(item => item.eventId === event.eventId) : task.preemption
        requireValue(descriptor.taskId === task.id && pending !== undefined && pending !== null &&
          equal(event, { eventId: pending.eventId, imageId: pending.imageId, execCount: pending.execCount, userFuel: pending.userFuel }), 'preemption-binding')
      } else {
        counter(event.eventId, 'preemption-event'); counter(event.userFuel, 'preemption-fuel')
        integer(event.execCount, 0, 0xffffffff, 'preemption-exec')
      }
    } else if (descriptor.kind === 'signal-handler' && signalReentry) {
      keys(descriptor, ['kind', 'imageId', 'fn', 'signal'], [], 'signal-frame')
      i32(descriptor.fn, 'signal-function'); integer(descriptor.signal, 1, 64, 'signal-number')
      const program = live ? programs[execReentry ? task.user?.program : 'user'] : null
      const table = program?.inventory?.tables.find(item => item.exports.includes('__indirect_function_table'))
      if (table) requireValue((descriptor.fn >>> 0) < table.minimum, 'signal-function-index')
      if (live) requireValue(task.user !== null && descriptor.imageId === task.user.imageId, 'signal-image')
    } else fail('unsupported-host-frame')
    integer(descriptor.imageId, 1, host.nextImage - 1, 'frame-image')
  }
  function instance(value, name, task, programName = name) {
    keys(value, ['globals', 'stack'], [], 'instance-fields')
    const code = programs[programName]
    requireValue(code !== undefined, 'instance-program')
    array(code.globals, 1024, 'program-globals')
    array(value.globals, code.globals.length, 'globals')
    requireValue(value.globals.length === code.globals.length && new Set(code.globals).size === code.globals.length, 'global-inventory')
    for (let index = 0; index < code.globals.length; index++) {
      const row = value.globals[index]
      requireValue(Array.isArray(row) && row.length === 2 && row[0] === code.globals[index], 'global-inventory')
      i32(row[1], 'global-value')
    }
    integer(code.stackPages, 1, 256, 'program-control-pages')
    const size = code.stackPages * PAGE
    base64(value.stack, size, limits.maximumControlBytes, 'control-stack')
    controlBytes += size; encodedBlobs += value.stack.length
    requireValue(controlBytes <= limits.maximumControlBytes, 'control-capacity')
    const header = Buffer.from(value.stack.slice(0, 12), 'base64')
    const used = header.readUInt32LE(0), end = header.readUInt32LE(4)
    const initialized = used >= 8 && used <= size && used % 4 === 0 && end === size
    requireValue(initialized || (!task.suspendedInstances.includes(name) && used === 0 && end === 0), 'control-stack-header')
    if (code.inventory?.asyncifyStateGlobal) {
      requireValue(value.globals.find(([key]) => key === code.inventory.asyncifyStateGlobal)?.[1] === 0, 'asyncify-state')
    }
    if (code.inventory?.pollEnabledGlobal) {
      requireValue(value.globals.find(([key]) => key === code.inventory.pollEnabledGlobal)?.[1] === 1, 'poll-enabled')
    }
  }
  let automaticTask = null
  const owners = [], liveAddresses = new Set()
  for (const task of [saved.main, ...saved.tasks]) {
    const main = task === saved.main
    keys(task, ['id', 'entry', 'taskAddress', 'status', 'depth', 'pending', 'completion', 'frames', 'suspendedInstances',
      'user', 'pendingImage', 'staging', 'kernelState', 'userState', ...(execution ? ['preemption'] : []),
      ...(signalReentry ? ['interrupts'] : []), ...(execReentry ? ['replacement', 'userBoundary'] : [])], [], 'task-fields')
    requireValue(task.id === (main ? -1 : saved.tasks.indexOf(task)), 'task-id')
    entry(task.entry, main ? 'boot' : 'table', 'task-entry')
    if (main) requireValue(task.taskAddress === 0 && task.user === null, 'main-task')
    else { pointer(task.taskAddress, 40, 'task-address'); requireValue(task.taskAddress > 0, 'task-address') }
    requireValue(['new', 'suspended', 'waiting', 'halted', ...(main ? ['returned'] : [])].includes(task.status), 'task-status')
    if (!main && task.status !== 'halted') {
      requireValue(!liveAddresses.has(task.taskAddress), 'duplicate-task-address')
      liveAddresses.add(task.taskAddress)
      if (kernelWord(task.taskAddress + 16) === 0) owners.push(task.id)
    }
    integer(task.depth, 0, 1024, 'task-depth')
    if (task.user !== null) image(task.user, 'user-image')
    if (task.pendingImage !== null) {
      image(task.pendingImage, 'pending-image'); exclusiveMemories.add(task.pendingImage.memoryId)
      requireValue(task.pendingImage.entry.kind === 'start', 'pending-image-entry')
    }
    if (task.staging !== null) {
      stagingBytes += base64(task.staging, null, 4 * 1024 * 1024, 'staging'); encodedBlobs += task.staging.length
      requireValue(stagingBytes <= limits.maximumStagingBytes && task.pendingImage === null, 'staging-capacity')
    }
    array(task.frames, limits.maxFramesPerTask, 'frames')
    modules(task.suspendedInstances, 2, 'suspended-instances')
    requireValue(new Set(task.suspendedInstances).size === task.suspendedInstances.length, 'duplicate-suspended-instance')
    if (task.completion !== null) {
      completion(task.completion, 'completion')
      requireValue(task.pending?.kind === 'atomic' && task.completion.token === task.pending.token, 'completion-binding')
    }
    if (task.pending?.kind === 'automatic') {
      keys(task.pending, ['kind', 'module', 'active', 'ownerIds'], ['frontier'], 'automatic-pending')
      requireValue(automaticTask === null && task.status === 'suspended' && task.completion === null, 'automatic-task')
      automaticTask = task.id
      modules(task.pending.active, limits.maxFramesPerTask + 1, 'automatic-active')
      requireValue(task.pending.active.length > 0 && task.pending.module === task.pending.active.at(-1), 'automatic-leaf')
      requireValue(equal([...new Set(task.pending.active)], task.suspendedInstances), 'automatic-instance-chain')
      array(task.pending.ownerIds, count, 'automatic-owners'); task.pending.ownerIds.forEach(id => integer(id, 0, count - 1, 'automatic-owner'))
      requireValue(new Set(task.pending.ownerIds).size === task.pending.ownerIds.length, 'duplicate-owner')
      if (task.pending.frontier !== undefined) {
        const frontier = task.pending.frontier, frontiers = execution?.userWorkFrontiers
        keys(frontier, ['index', 'targetUserFuel', 'userFuel', 'reached'], [], 'frontier')
        requireValue(Array.isArray(frontiers) && task.pending.module === 'user', 'frontier-policy')
        integer(frontier.index, 0, frontiers.length - 1, 'frontier-index'); counter(frontier.userFuel, 'frontier-fuel')
        requireValue(frontier.targetUserFuel === frontiers[frontier.index] && frontier.userFuel >= BigInt(frontier.targetUserFuel), 'frontier-binding')
        array(frontier.reached, frontiers.length - frontier.index, 'frontier-reached')
        requireValue(frontier.reached.length > 0, 'frontier-reached')
        for (const [offset, reached] of frontier.reached.entries()) {
          keys(reached, ['index', 'targetUserFuel'], [], 'frontier-reached-fields')
          const index = frontier.index + offset
          requireValue(reached.index === index && reached.targetUserFuel === frontiers[index] &&
            frontier.userFuel >= BigInt(reached.targetUserFuel), 'frontier-reached-binding')
        }
        const next = frontier.index + frontier.reached.length
        requireValue(host.frontiers?.next === next && host.frontiers.userFuel === frontier.userFuel, 'frontier-current-binding')
        requireValue(next === frontiers.length || BigInt(frontiers[next]) > frontier.userFuel, 'frontier-incomplete')
      }
    } else if (task.pending !== null) {
      atomic(task.pending, 'atomic-pending')
      requireValue(task.status === 'waiting' && !waitTokens.has(task.pending.token), 'atomic-task')
      waitTokens.add(task.pending.token)
    } else requireValue(!['suspended', 'waiting'].includes(task.status), 'missing-pending')
    if (execution && task.preemption !== null) preemption(task.preemption, task, 'preemption')
    if (signalReentry) {
      requireValue(task.preemption === null, 'signal-preemption-field')
      array(task.interrupts, 32, 'interrupts')
      let previousEvent = 0n
      for (const event of task.interrupts) {
        keys(event, ['eventId', 'imageId', 'execCount', 'userFuel', 'acknowledged'], [], 'interrupt')
        preemption({ eventId: event.eventId, imageId: event.imageId, execCount: event.execCount, userFuel: event.userFuel }, task, 'interrupt')
        requireValue(typeof event.acknowledged === 'boolean' && event.eventId > previousEvent, 'interrupt-order')
        previousEvent = event.eventId
      }
    }
    let previousFrame = 0
    for (const item of task.frames) {
      frame(item, task, true)
      requireValue(item.id > previousFrame && !frameIds.has(item.id), 'frame-order')
      previousFrame = item.id; frameIds.add(item.id)
    }
    const preemptions = task.frames.filter(item => item.descriptor.kind === 'preemption')
    requireValue(preemptions.length === (signalReentry ? task.interrupts.length : task.preemption == null ? 0 : 1), 'preemption-frame-count')
    if (signalReentry) requireValue(equal(preemptions.map(item => item.descriptor.eventId), task.interrupts.map(item => item.eventId)), 'interrupt-frame-order')
    const active = ['kernel', ...task.frames.map(item => ['user-entry', 'signal-handler'].includes(item.descriptor.kind) ? 'user' : 'kernel')]
    if (task.pending?.kind === 'automatic') requireValue(equal(active, task.pending.active), 'frame-chain')
    if (task.pending !== null) requireValue(equal([...new Set(active)], task.suspendedInstances), 'suspended-frame-chain')
    const live = task.status !== 'new' && task.status !== 'halted'
    requireValue((task.kernelState !== null) === live && (task.userState !== null) === (live && task.user !== null), 'instance-inventory')
    if (!live || task.status === 'returned') requireValue(task.pending === null && task.completion === null &&
      task.frames.length === 0 && task.suspendedInstances.length === 0 && task.depth === 0 &&
      task.pendingImage === null && task.staging === null, 'inactive-control-state')
    if (task.kernelState !== null) instance(task.kernelState, 'kernel', task)
    if (task.userState !== null) instance(task.userState, 'user', task, execReentry ? task.user.program : 'user')
    if (execReentry) {
      requireValue((task.userBoundary !== null) === (task.frames.length > 0), 'user-boundary-lifetime')
      if (task.userBoundary !== null) {
        keys(task.userBoundary, ['kernelStackPointer', 'depth', 'execCount'], [], 'user-boundary')
        integer(task.userBoundary.kernelStackPointer, 0, kernelBytes, 'user-boundary-stack')
        requireValue(task.userBoundary.kernelStackPointer % 4 === 0 && task.user !== null, 'user-boundary-stack')
        integer(task.userBoundary.depth, 0, 1024, 'user-boundary-depth')
        integer(task.userBoundary.execCount, 0, 0xffffffff, 'user-boundary-exec')
        const actualExec = kernelWord(task.taskAddress + execution.userInterruptABI.execCountOffset)
        requireValue(actualExec === task.userBoundary.execCount || (task.replacement !== null &&
          task.userBoundary.execCount < 0xffffffff && actualExec === task.userBoundary.execCount + 1), 'user-boundary-exec-generation')
      }
      if (task.replacement !== null) {
        keys(task.replacement, ['user', 'state'], [], 'replacement')
        requireValue(live && task.user !== null && task.userBoundary !== null && task.staging === null && task.pendingImage === null, 'replacement-lifetime')
        image(task.replacement.user, 'replacement-image'); exclusiveMemories.add(task.replacement.user.memoryId)
        requireValue(task.replacement.user.entry.kind === 'start' && task.replacement.user.memoryId !== task.user.memoryId, 'replacement-memory')
        instance(task.replacement.state, 'user', { suspendedInstances: [] }, task.replacement.user.program)
      }
    }
    for (const event of signalReentry ? task.interrupts : task.preemption ? [task.preemption] : []) {
      const generation = kernelWord(task.taskAddress + execution.userInterruptABI.execCountOffset)
      requireValue(generation === event.execCount || (execReentry && event.acknowledged &&
        task.replacement !== null && task.userBoundary.execCount === event.execCount &&
        generation === event.execCount + 1), 'interrupt-generation')
    }
  }
  requireValue(referencedMemories.size === memories.size, 'unreferenced-memory')
  for (const id of exclusiveMemories) requireValue(memoryUsers.get(id) === 1, 'staged-memory-alias')
  if (automaticTask !== null) {
    requireValue(host.activeInvocation?.taskId === automaticTask, 'active-automatic-task')
    const active = automaticTask === -1 ? saved.main : saved.tasks[automaticTask]
    requireValue(equal(active.pending.ownerIds, owners), 'automatic-owner-binding')
  }
  else requireValue(host.activeInvocation === null || (saved.main.status === 'new' && host.activeInvocation.taskId === -1), 'active-without-continuation')
  if (host.termination !== null) requireValue(host.activeInvocation === null, 'terminated-invocation')

  requireValue(object(host.userWork), 'user-work')
  requireValue(Object.keys(host.userWork).length <= count + 1, 'user-work-count')
  let userFuel = 0n
  for (const [id, state] of Object.entries(host.userWork)) {
    requireValue(/^(?:0|[1-9][0-9]*)$/u.test(id), 'user-work-task'); integer(Number(id), 0, count - 1, 'user-work-task')
    keys(state, ['fuel', 'slices', 'remainder'], [], 'user-work-fields')
    for (const key of ['fuel', 'slices', 'remainder']) counter(state[key], `user-work:${key}`)
    requireValue(state.slices === state.fuel / BigInt(boot.guestSliceFuel) && state.remainder === state.fuel % BigInt(boot.guestSliceFuel), 'user-work-accounting')
    userFuel += state.fuel
  }
  requireValue(userFuel <= host.instructionFuel, 'user-instruction-accounting')
  if (execution?.userWorkFrontiers) {
    keys(host.frontiers, ['next', 'userFuel'], [], 'frontiers')
    integer(host.frontiers.next, 0, execution.userWorkFrontiers.length, 'frontier-next')
    requireValue(host.frontiers.userFuel === userFuel, 'frontier-accounting')
    if (host.frontiers.next > 0) requireValue(userFuel >= BigInt(execution.userWorkFrontiers[host.frontiers.next - 1]), 'frontier-position')
    // Constructors can charge original user work before the next paid user
    // poll. A kernel checkpoint may therefore have an unobserved due target;
    // a checkpoint at a user poll must have consumed every target reached there.
    const active = automaticTask === null ? null : automaticTask === -1 ? saved.main : saved.tasks[automaticTask]
    if (active?.pending?.module === 'user' && host.frontiers.next < execution.userWorkFrontiers.length) {
      requireValue(BigInt(execution.userWorkFrontiers[host.frontiers.next]) > userFuel, 'frontier-position')
    }
  }
  const stats = saved.machineStats
  keys(stats, ['transitions', 'automaticStops', 'kernelStops', 'userStops', 'ownershipWindowStops', 'lastTransition'], [], 'machine-stats')
  for (const name of ['transitions', 'automaticStops', 'kernelStops', 'userStops', 'ownershipWindowStops']) integer(stats[name], 0, 10_000, `stats:${name}`)
  requireValue(stats.automaticStops === stats.kernelStops + stats.userStops &&
    stats.automaticStops + Number(host.termination !== null) === stats.transitions &&
    stats.ownershipWindowStops <= stats.automaticStops, 'stop-accounting')
  requireValue((stats.lastTransition === null) === (stats.transitions === 0), 'last-transition')
  if (stats.lastTransition !== null) {
    keys(stats.lastTransition, ['maxFuel', 'quantumFuel', 'fuelUsed'], [], 'last-transition')
    integer(stats.lastTransition.maxFuel, 1, Number.MAX_SAFE_INTEGER, 'last-max-fuel')
    integer(stats.lastTransition.quantumFuel, 1, stats.lastTransition.maxFuel, 'last-quantum')
    integer(stats.lastTransition.fuelUsed, 0, stats.lastTransition.maxFuel, 'last-fuel')
  }

  // Trace records are bounded diagnostic state, never authority or input events.
  // Their exact known shape prevents a second hidden resource/state inventory.
  let lastWork = 0n, frameCount = 0, dispatchCount = 0, waitCount = 0
  for (const event of host.trace) {
    requireValue(object(event), 'trace-event'); taskId(event.taskId, 'trace-task'); counter(event.work, 'trace-work')
    requireValue(event.work >= lastWork && event.work <= host.instructionFuel + host.hostFuel, 'trace-work-order'); lastWork = event.work
    const common = ['kind', 'taskId', 'work']
    if (event.kind === 'frame-enter') { keys(event, [...common, 'frame'], [], 'trace-frame'); frame(event.frame, null, false); frameCount++ }
    else if (event.kind === 'preemption-return') {
      keys(event, [...common, 'frameId', 'eventId'], [], 'trace-preemption')
      integer(event.frameId, 1, host.frameSerial, 'trace-frame-id'); counter(event.eventId, 'trace-event-id')
    } else if (event.kind === 'preemption-acknowledge' && signalReentry) {
      keys(event, [...common, 'eventId', 'boundary'], [], 'trace-preemption-acknowledge')
      counter(event.eventId, 'trace-event-id'); requireValue(event.boundary === 'signal', 'trace-signal-boundary')
    } else if (event.kind === 'signal-return' && signalReentry) {
      keys(event, [...common, 'frameId', 'signal'], [], 'trace-signal-return')
      integer(event.frameId, 1, host.frameSerial, 'trace-frame-id'); integer(event.signal, 1, 64, 'trace-signal')
    } else if (event.kind === 'image-installed' && execReentry) {
      keys(event, [...common, 'oldImageId', 'imageId', 'memoryId'], [], 'trace-image-installed')
      integer(event.oldImageId, 1, host.nextImage - 1, 'trace-old-image'); integer(event.imageId, 1, host.nextImage - 1, 'trace-new-image')
      requireValue(event.oldImageId !== event.imageId && typeof event.memoryId === 'string' && /^user:[1-9][0-9]*$/u.test(event.memoryId), 'trace-image-generation')
      integer(Number(event.memoryId.slice(5)), 1, host.nextMemory - 1, 'trace-memory-generation')
    } else if (event.kind === 'image-retired' && execReentry) {
      keys(event, [...common, 'oldImageId', 'imageId', 'frameIds', 'interruptEventIds', 'kernelStackPointer', 'depth'], [], 'trace-image-retired')
      integer(event.oldImageId, 1, host.nextImage - 1, 'trace-old-image'); integer(event.imageId, 1, host.nextImage - 1, 'trace-new-image')
      requireValue(event.oldImageId !== event.imageId, 'trace-image-generation')
      array(event.frameIds, limits.maxFramesPerTask, 'trace-retired-frames')
      let previous = 0
      for (const id of event.frameIds) { integer(id, previous + 1, host.frameSerial, 'trace-retired-frame'); previous = id }
      array(event.interruptEventIds, 32, 'trace-retired-interrupts')
      let previousEvent = 0n
      for (const id of event.interruptEventIds) { counter(id, 'trace-retired-event'); requireValue(id > previousEvent, 'trace-retired-event-order'); previousEvent = id }
      integer(event.kernelStackPointer, 0, kernelBytes, 'trace-restored-stack'); requireValue(event.kernelStackPointer % 4 === 0, 'trace-restored-stack')
      integer(event.depth, 0, 1024, 'trace-restored-depth')
    } else if (event.kind === 'syscall-return') {
      keys(event, [...common, 'frameId', 'args', 'result'], [], 'trace-syscall')
      integer(event.frameId, 1, host.frameSerial, 'trace-frame-id'); syscallArgs(event.args, 'trace-syscall-args'); i32(event.result, 'trace-syscall-result')
    } else if (event.kind === 'wait-completed') {
      keys(event, [...common, 'pending', 'completion', 'result'], [], 'trace-wait')
      atomic(event.pending, 'trace-pending'); completion(event.completion, 'trace-completion')
      requireValue(event.pending.token === event.completion.token && event.result === (event.completion.kind === 'timeout' ? 2 : 0), 'trace-completion-binding')
    } else if (event.kind === 'atomic') {
      // The v1 adapter's `{ kind: 'wait-entered', ...pending }` stores kind=atomic.
      atomic(event, 'trace-atomic', ['taskId', 'active', 'work']); modules(event.active, limits.maxFramesPerTask + 1, 'trace-active'); waitCount++
    } else if (event.kind === 'notify') {
      keys(event, [...common, 'address', 'count', 'woken'], [], 'trace-notify'); pointer(event.address, 4, 'trace-notify-address')
      integer(event.count, 0, 0xffffffff, 'trace-notify-count'); integer(event.woken, 0, count, 'trace-notify-woken')
    } else if (event.kind === 'host-call') {
      keys(event, [...common, 'name', 'args', 'value',
        ...(releaseOnHalt && event.name === 'user.compile_end' ? ['program'] : [])], [], 'trace-host-call')
      string(event.name, 256, 'trace-host-name')
      array(event.args, 16, 'trace-host-args')
      for (const arg of event.args) requireValue((typeof arg === 'number' && Number.isSafeInteger(arg)) || typeof arg === 'bigint', 'trace-host-argument')
      requireValue(event.value === null || (typeof event.value === 'number' && Number.isSafeInteger(event.value)) || typeof event.value === 'bigint', 'trace-host-value')
    } else if (event.kind === 'task-halted' || event.kind === 'machine-terminated') {
      if (event.kind === 'machine-terminated') { common.push('reason'); i32(event.reason, 'trace-reason') }
      if (releaseOnHalt) {
        common.push('frameIds', 'interruptEventIds')
        array(event.frameIds, limits.maxFramesPerTask, 'trace-halt-frames')
        array(event.interruptEventIds, 32, 'trace-halt-interrupts')
      }
      keys(event, common, [], 'trace-halt')
    } else if (event.kind === 'dispatch') {
      keys(event, [...common, 'sequence'], [], 'trace-dispatch'); requireValue(event.sequence === ++dispatchCount, 'dispatch-order')
    } else fail('unsupported-trace-event')
  }
  requireValue(frameCount === host.frameSerial && dispatchCount === host.dispatches && waitCount === host.waitSerial, 'host-serials')
  const completed = verifyControlHistory(saved, limits)
  if (releaseOnHalt) verifyImageLifetimes(saved)
  let consoleBytes = 0
  for (const item of host.console) if (item !== 'closed') {
    consoleBytes += base64(item, null, limits.maximumMetadataBytes, 'console')
    requireValue(consoleBytes <= limits.maximumMetadataBytes, 'console-capacity')
  }
  requireValue(Buffer.byteLength(text, 'utf8') - encodedBlobs <= limits.maximumMetadataBytes, 'metadata-size')

  // The execution meter owns its versioned exact work schema and accounting.
  // Restore it before any Wasm construction; a malformed ledger cannot run a
  // normalizer. This returns a disposable verifier meter, not execution credit.
  if (execution) {
    requireValue(typeof execution.createMeter === 'function', 'work-meter')
    let meter, work
    try {
      meter = execution.createMeter(execution.policy, saved.work)
      work = meter.snapshot()
    } catch { fail('work-meter') }
    requireValue(equal(work, saved.work) && work.tasks.length === Object.keys(host.userWork).length &&
      BigInt(work.transitions) === BigInt(stats.transitions) &&
      BigInt(work.byKind.kernel) + BigInt(work.byKind.user) === host.instructionFuel &&
      BigInt(work.byKind.host) === host.hostFuel && BigInt(work.byKind.user) === userFuel, 'work-accounting')
    for (const task of work.tasks) {
      requireValue(host.userWork[task.id]?.fuel === BigInt(task.userFuelUsed), 'task-work-accounting')
    }
    for (const task of saved.tasks) {
      requireValue(meter.task(task.id).completedSlices === completed[task.id + 1], 'interrupt-return-accounting')
    }
    requireValue((saved.lastUsage === null) === (stats.transitions === 0), 'last-usage')
    if (stats.transitions === 0) requireValue(work.cumulativeFuelUsed === '0', 'initial-work')
    if (saved.lastUsage !== null) {
      keys(saved.lastUsage, ['transitionIndex', 'fuelUsed', 'quantumFuelUsed', 'cumulativeFuelUsed', 'byKind'], [], 'last-usage-fields')
      requireValue(saved.lastUsage.transitionIndex === BigInt(stats.transitions) && saved.lastUsage.cumulativeFuelUsed === BigInt(work.cumulativeFuelUsed) &&
        saved.lastUsage.fuelUsed === stats.lastTransition.fuelUsed && stats.lastTransition.maxFuel === execution.policy.maxFuel, 'last-usage-binding')
      integer(saved.lastUsage.quantumFuelUsed, 0, saved.lastUsage.fuelUsed, 'last-usage-quantum')
      keys(saved.lastUsage.byKind, ['kernel', 'user', 'host', 'restore', 'snapshot'], [], 'last-usage-kinds')
      let cost = 0n
      for (const [kind, units] of Object.entries(saved.lastUsage.byKind)) {
        integer(units, 0, saved.lastUsage.fuelUsed, 'last-usage-cost')
        requireValue(BigInt(units) <= BigInt(work.byKind[kind]), 'last-usage-total')
        cost += BigInt(units)
      }
      const { kernel, user, host: hostCost } = saved.lastUsage.byKind
      const prior = saved.lastUsage.cumulativeFuelUsed - cost
      requireValue(cost === BigInt(saved.lastUsage.fuelUsed) && saved.lastUsage.quantumFuelUsed === kernel + user + hostCost &&
        prior >= 0n && prior <= BigInt(execution.policy.maxFuel) * BigInt(stats.transitions - 1), 'last-usage-sum')
    }
    for (const task of saved.tasks) if (task.preemption !== null) {
      const state = meter.task(task.id)
      requireValue(state.preemptionRequested && task.preemption.eventId === state.completedSlices + 1n &&
        task.preemption.userFuel === state.userFuelUsed, 'preemption-work-binding')
    }
    if (signalReentry) for (const task of saved.tasks) {
      const state = meter.task(task.id)
      let unacknowledged = false
      for (const event of task.interrupts) {
        requireValue(event.userFuel <= state.userFuelUsed && !unacknowledged, 'interrupt-work-order')
        if (event.acknowledged) requireValue(event.eventId <= state.completedSlices, 'interrupt-acknowledgment')
        else {
          unacknowledged = true
          requireValue(state.preemptionRequested && event.eventId === state.completedSlices + 1n &&
            event.userFuel === state.userFuelUsed, 'interrupt-work-binding')
        }
      }
    }
  }
  return saved
}
