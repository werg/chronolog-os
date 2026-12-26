// SPDX-License-Identifier: MIT
// Runtime half of emport. emscriptenCapture is self-contained so builds can
// embed its source text next to an Emscripten module. It takes over the
// module's host imports through the public Module.instantiateWasm hook:
//
// - clock, randomness, environment and time zone come from logical state;
// - main loops, timers and animation frames run only when the host calls frame();
// - HTML5 input callbacks are recorded and fed from the input tape;
// - every other import keeps Emscripten's implementation, or traps when the
//   build-time plan (classify.ts) found it impure or unknown.
//
// Between frames the Wasm stack is idle, so linear memory, mutable globals,
// the logical host state, the MEMFS tree with its open streams and each
// adapter's state form the whole checkpoint.

import type { AdapterContext, EmportAdapter } from './sdl2.ts'

export type Timer = { id: number, kind: string, func: number, arg: number, due: number, period: number | null }
export type MainLoop = { func: number, arg: number | null, fps: number, paused: boolean }
export type Handler = { type: number, target: number, userData: number, callback: number }
export type HostState = { frame: number, calls: number, rng: number[], exited: number | null, loop: MainLoop | null, timing: number[],
   timers: Timer[], nextTimer: number, handlers: Handler[], pointer: number[], held: string[] }
export type EmscriptenCaptureConfig = {
  build?: string
  binary?: Uint8Array
  globals?: [string, 'i32' | 'i64' | 'f32' | 'f64'][]
  plan?: Record<string, string>
  adapters?: EmportAdapter[]
  seed?: number
  frameMs?: number
  epochMs?: number
  callStepMs?: number
  env?: Record<string, string>
  args?: string[]
  record?: boolean
}
type FsNode = { mode: number, id: number, rdev: number, mount: { type: unknown } }
type FsStream = { fd: number, path: string, flags: number, position: number, getdents?: unknown, ungotten?: unknown[], error?: boolean }
type EmscriptenFs = {
  root: { mount: { type: unknown } }
  streams: (FsStream | null)[]
  nextInode: number
  ignorePermissions: boolean
  analyzePath: (path: string, dontResolveLastLink?: boolean) => { exists: boolean, object: FsNode }
  getDevice: (rdev: number) => { stream_ops: { read: (stream: unknown, buffer: Uint8Array, offset: number, length: number) => number } }
  lookupPath: (path: string, opts: { follow: boolean }) => { node: FsNode }
  readdir: (path: string) => string[]
  isDir: (mode: number) => boolean
  isFile: (mode: number) => boolean
  isLink: (mode: number) => boolean
  isChrdev: (mode: number) => boolean
  readFile: (path: string) => Uint8Array
  readlink: (path: string) => string
  writeFile: (path: string, bytes: Uint8Array) => void
  chmod: (path: string, mode: number) => void
  mkdir: (path: string, mode: number) => void
  mkdirTree: (path: string) => void
  rmdir: (path: string) => void
  unlink: (path: string) => void
  symlink: (target: string, path: string) => void
  cwd: () => string
  chdir: (path: string) => void
  open: (path: string, flags: number) => FsStream
  close: (stream: FsStream) => void
  closeStream: (fd: number) => void
  createStream: (stream: FsStream, fd: number) => FsStream
}
type EmscriptenRuntime = Record<string, unknown> & { FS?: EmscriptenFs }
type EmscriptenExports = Record<string, WebAssembly.Global | ((...args: number[]) => number) | WebAssembly.Memory | WebAssembly.Table | undefined>
type SavedFsState = { cwd: string, nextInode: number, nodes: [string, string, number, number, unknown?][], streams: [number, string, number, number, unknown][] }
type CaptureMeta = { build: string, pages: number, runs: [number, number][], globals: number, host: HostState, fs: SavedFsState | null, adapters?: Record<string, unknown>, app: unknown }
type TapeEvent = { type: string, code?: string, key?: string, keyCode?: number, location?: number, text?: string, x?: number, y?: number, button?: number, deltaX?: number, deltaY?: number, deltaMode?: number }

export function emscriptenCapture(config: EmscriptenCaptureConfig = {}) {
  const {
    build, binary, globals: descriptors = [], plan = {}, adapters = [],
    seed = 1, frameMs = 1000 / 60, epochMs = 0, callStepMs = 0.001, env = {}, args = ['./this.program'],
    record = true,
  } = config
  function fail(message: string): never { throw new Error('emport: ' + message) }
  if (typeof build !== 'string' || !/^[0-9a-f]{64}$/.test(build)) fail('build must be a SHA-256 hex digest')
  if (!(binary instanceof Uint8Array)) fail('binary must be a Uint8Array')
  if (!Array.isArray(descriptors) || !descriptors.every(([name, type]) => typeof name === 'string' &&
    ['i32', 'i64', 'f32', 'f64'].includes(type))) fail('invalid global descriptors')
  if (!plan || typeof plan !== 'object') fail('missing import plan')
  if (!Number.isSafeInteger(seed) || ![frameMs, epochMs, callStepMs].every(Number.isFinite) || frameMs <= 0 ||
    callStepMs <= 0 || callStepMs >= frameMs) fail('invalid clock or seed')
  if (!Array.isArray(adapters) || adapters.some(adapter => typeof adapter?.name !== 'string')) fail('invalid adapters')
  const validBuild = build as string
  const validBinary = binary as Uint8Array<ArrayBuffer>

  const header = new TextEncoder().encode('chronolog-emscripten-v1\n')
  const encoder = new TextEncoder()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const page = 65536
  const maxMeta = 16 * 1024 * 1024
  const O_CREAT = 64, O_EXCL = 128, O_TRUNC = 512

  // Logical host state. Everything in here is saved and restored.
  function initialHost(): HostState {
    let x = seed >>> 0
    const next = () => {
      x = (x + 0x9e3779b9) >>> 0
      let z = x
      z = Math.imul(z ^ (z >>> 16), 0x85ebca6b)
      z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35)
      return (z ^ (z >>> 16)) >>> 0
    }
    return {
      frame: 0, calls: 0, rng: [next(), next(), next(), next()], exited: null,
      loop: null, timing: [0, 1], timers: [], nextTimer: 1, handlers: [],
      pointer: [0, 0, 0], held: [],
    }
  }
  let host = initialHost()
  let Module: EmscriptenRuntime | undefined
  let instance: WebAssembly.Instance | undefined
  let exports!: EmscriptenExports
  let memory!: WebAssembly.Memory
  let table: WebAssembly.Table | undefined
  let tableLength: number | undefined
  let refreshViews!: () => void
  let FS: EmscriptenFs | undefined
  let inFrame = false, broken: unknown = null, hardened = false, failure: ((reason?: unknown) => void) | null = null
  const inputs = new Map<string, string>()
  const tape: { frame: number, events: TapeEvent[] }[] = []
  const failed = new Promise((_resolve, reject) => { failure = reject })
  failed.catch(() => {})

  const u8 = () => new Uint8Array(memory.buffer)
  const view = () => new DataView(memory.buffer)
  function readString(ptr: number, max = 4096) {
    if (!ptr) return ''
    const bytes = u8()
    let end = ptr
    while (end < bytes.length && end - ptr < max && bytes[end]) end++
    return decoder.decode(bytes.subarray(ptr, end))
  }
  function writeString(ptr: number, text: string, size: number) {
    const bytes = encoder.encode(text)
    if (bytes.length >= size) fail(`string ${JSON.stringify(text)} does not fit ${size} bytes`)
    const memoryBytes = u8()
    memoryBytes.set(bytes, ptr)
    memoryBytes[ptr + bytes.length] = 0
  }
  const context: AdapterContext & {
    readonly Module: EmscriptenRuntime | undefined
    readonly exports: EmscriptenExports
    readonly memory: WebAssembly.Memory
    readonly host: HostState
    readString: (ptr: number, max?: number) => string
    writeString: (ptr: number, text: string, size: number) => void
  } = {
    get Module() { return Module }, get exports() { return exports }, get memory() { return memory },
    get host() { return host }, u8, view, readString, writeString, fail,
  }

  // Clock: frame time plus a small step for every read inside a frame, so a
  // busy wait finishes after a fixed number of reads.
  function now() {
    host.calls++
    return host.frame * frameMs + host.calls * callStepMs
  }
  function nowNanoseconds(clock: number) {
    return BigInt(Math.round((clock === 0 ? epochMs + now() : now()) * 1e6))
  }
  function writeTm(tm: number, seconds: number) {
    const date = new Date(seconds * 1000)
    if (Number.isNaN(date.getTime())) return
    const v = view()
    const fields = [date.getUTCSeconds(), date.getUTCMinutes(), date.getUTCHours(), date.getUTCDate(),
      date.getUTCMonth(), date.getUTCFullYear() - 1900, date.getUTCDay(),
      Math.floor((date.getTime() - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86400000), 0, 0]
    fields.forEach((value, index) => v.setInt32(tm + index * 4, value, true))
  }
  function readTm(tm: number) {
    const v = view()
    const field = (index: number) => v.getInt32(tm + index * 4, true)
    return Date.UTC(field(5) + 1900, field(4), field(3), field(2), field(1), field(0)) / 1000
  }
  const seconds = (parts: number[]) => parts.length === 2 ? Number(parts[0] ?? 0) : (parts[0] ?? 0) + (parts[1] ?? 0) * 4294967296
  const clockImports: Record<string, (...args: number[]) => number | bigint | void> = {
    emscripten_get_now: () => now(),
    emscripten_date_now: () => epochMs + now(),
    emscripten_get_now_res: () => 1000,
    _emscripten_get_now_is_monotonic: () => 1,
    emscripten_get_now_is_monotonic: () => 1,
    clock_time_get: (...a: number[]) => {
      const clock = a[0] ?? -1
      const ptr = a[a.length - 1] ?? 0
      if (clock < 0 || clock > 3) return 28
      view().setBigUint64(ptr, nowNanoseconds(clock), true)
      return 0
    },
    clock_res_get: (clock: number, pointer: number) => {
      if (clock < 0 || clock > 3) return 28
      view().setBigUint64(pointer, 1000n, true)
      return 0
    },
    _tzset_js: (timezone: number, daylight: number, standard: number, summer: number) => {
      view().setInt32(timezone, 0, true)
      view().setInt32(daylight, 0, true)
      writeString(standard, 'UTC', 7)
      writeString(summer, 'UTC', 7)
    },
    _localtime_js: (...a: number[]) => writeTm(a[a.length - 1] ?? 0, seconds(a.slice(0, -1))),
    _gmtime_js: (...a: number[]) => writeTm(a[a.length - 1] ?? 0, seconds(a.slice(0, -1))),
    _mktime_js: (tm: number) => { const time = readTm(tm); writeTm(tm, time); return BigInt(Math.floor(time)) },
    _timegm_js: (tm: number) => { const time = readTm(tm); writeTm(tm, time); return BigInt(Math.floor(time)) },
  }

  // Randomness: xoshiro128** seeded from the capture seed.
  function random32() {
    const s = host.rng
    const rotl = (x: number, k: number) => (x << k) | (x >>> (32 - k))
    let s0 = s[0] ?? 0, s1 = s[1] ?? 0, s2 = s[2] ?? 0, s3 = s[3] ?? 0
    const result = Math.imul(rotl(Math.imul(s1, 5), 7), 9) >>> 0
    const t = s1 << 9
    s2 ^= s0; s3 ^= s1; s1 ^= s2; s0 ^= s3; s2 ^= t; s3 = rotl(s3, 11)
    s[0] = s0 >>> 0; s[1] = s1 >>> 0; s[2] = s2 >>> 0; s[3] = s3 >>> 0
    return result
  }
  function randomFill(target: Uint8Array, offset: number, length: number) {
    for (let i = 0; i < length; i += 4) {
      const word = random32()
      for (let j = 0; j < 4 && i + j < length; j++) target[offset + i + j] = word >>> (j * 8) & 255
    }
  }
  const randomImports: Record<string, (...args: number[]) => number> = {
    random_get: (pointer: number, length: number) => { randomFill(u8(), pointer, length); return 0 },
    getentropy: (pointer: number, length: number) => { if (length > 256) return -1; randomFill(u8(), pointer, length); return 0 },
    emscripten_random: () => (random32() >>> 8) / 16777216,
  }

  // Environment: Emscripten's defaults without the browser language.
  const environment = Object.entries({
    USER: 'web_user', LOGNAME: 'web_user', PATH: '/', PWD: '/', HOME: '/home/web_user', LANG: 'C.UTF-8',
    _: args[0], ...Object.assign({}, ...adapters.map(adapter => adapter.env ?? {})), ...env,
  }).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`)
  function writeStrings(strings: string[], pointers: number, buffer: number) {
    const v = view(), bytes = u8()
    let at = buffer
    strings.forEach((text, index) => {
      const encoded = encoder.encode(text)
      v.setUint32(pointers + index * 4, at, true)
      bytes.set(encoded, at)
      bytes[at + encoded.length] = 0
      at += encoded.length + 1
    })
    return 0
  }
  function sizeStrings(strings: string[], count: number, size: number) {
    view().setUint32(count, strings.length, true)
    view().setUint32(size, strings.reduce((sum, text) => sum + encoder.encode(text).length + 1, 0), true)
    return 0
  }
  const environmentImports: Record<string, (...args: number[]) => number> = {
    environ_sizes_get: (count: number, size: number) => sizeStrings(environment, count, size),
    environ_get: (pointers: number, buffer: number) => writeStrings(environment, pointers, buffer),
    args_sizes_get: (count: number, size: number) => sizeStrings(args, count, size),
    args_get: (pointers: number, buffer: number) => writeStrings(args, pointers, buffer),
  }

  // Main loop, timers and animation frames run only inside frame().
  function call(index: number, parameters: number[]) {
    const fn = table?.get(index)
    if (typeof fn !== 'function') fail(`callback ${index} is not in the function table`)
    return guarded(() => fn(...parameters))
  }
  function guarded<T>(body: () => T): T | undefined {
    try { return body() } catch (error) {
      if (error === 'unwind') return undefined
      const exit = (error as { name?: string, status?: number } | null | undefined)
      if (exit?.name === 'ExitStatus') { host.exited = exit.status ?? 0; return undefined }
      throw error
    }
  }
  function addTimer(kind: string, func: number, arg: number, delay: number, period: number | null = null) {
    const id = host.nextTimer++
    const due = kind === 'raf' || kind === 'rafLoop' ? host.frame + 1 : host.frame * frameMs + Math.max(0, delay)
    host.timers.push({ id, kind, func, arg, due, period })
    return id
  }
  const clearTimer = (id: number) => { host.timers = host.timers.filter(timer => timer.id !== id) }
  function setLoop(func: number, arg: number | null, fps: number, infinite: number) {
    host.loop = { func, arg, fps, paused: false }
    if (infinite) throw 'unwind'
  }
  const loopImports: Record<string, (...args: number[]) => number | void> = {
    emscripten_set_main_loop: (func: number, fps: number, infinite: number) => setLoop(func, null, fps, infinite),
    emscripten_set_main_loop_arg: (func: number, arg: number, fps: number, infinite: number) => setLoop(func, arg, fps, infinite),
    emscripten_cancel_main_loop: () => { host.loop = null },
    emscripten_pause_main_loop: () => { if (host.loop) host.loop.paused = true },
    emscripten_resume_main_loop: () => { if (host.loop) host.loop.paused = false },
    emscripten_set_main_loop_timing: (mode: number, value: number) => { host.timing = [mode, value]; return 0 },
    emscripten_get_main_loop_timing: (mode: number, value: number) => {
      if (mode) view().setInt32(mode, host.timing[0] ?? 0, true)
      if (value) view().setInt32(value, host.timing[1] ?? 0, true)
    },
    emscripten_set_timeout: (func: number, ms: number, arg: number) => addTimer('timeout', func, arg, ms),
    emscripten_set_timeout_loop: (func: number, ms: number, arg: number) => addTimer('timeoutLoop', func, arg, ms, ms),
    emscripten_set_interval: (func: number, ms: number, arg: number) => addTimer('interval', func, arg, ms, ms),
    emscripten_set_immediate: (func: number, arg: number) => addTimer('timeout', func, arg, 0),
    emscripten_set_immediate_loop: (func: number, arg: number) => { addTimer('immediateLoop', func, arg, 0, 0) },
    emscripten_async_call: (func: number, arg: number, ms: number) => { ms < 0 ? addTimer('raf', func, arg, 0) : addTimer('timeout', func, arg, ms) },
    emscripten_request_animation_frame: (func: number, arg: number) => addTimer('raf', func, arg, 0),
    emscripten_request_animation_frame_loop: (func: number, arg: number) => { addTimer('rafLoop', func, arg, 0) },
    emscripten_clear_timeout: clearTimer, emscripten_clear_interval: clearTimer,
    emscripten_clear_immediate: clearTimer, emscripten_cancel_animation_frame: clearTimer,
  }
  function fireTimers(time: number) {
    for (;;) {
      const due = host.timers.filter(t => t.kind !== 'raf' && t.kind !== 'rafLoop' && t.due <= time)
        .sort((a, b) => a.due - b.due || a.id - b.id)[0]
      if (!due) return
      clearTimer(due.id)
      if (due.kind === 'timeout') call(due.func, [due.arg])
      else if (due.kind === 'interval') {
        host.timers.push({ ...due, due: due.due + Math.max((due.period as number), frameMs) })
        call(due.func, [due.arg])
      } else {
        const again = due.kind === 'timeoutLoop' ? call(due.func, [time, due.arg]) : call(due.func, [due.arg])
        if (again) host.timers.push({ ...due, due: time + Math.max((due.period as number), frameMs) })
      }
    }
  }
  function fireAnimationFrames(time: number) {
    const ready = host.timers.filter(t => (t.kind === 'raf' || t.kind === 'rafLoop') && t.due <= host.frame)
    for (const t of ready) {
      clearTimer(t.id)
      const again = call(t.func, [time, t.arg])
      if (t.kind === 'rafLoop' && again) host.timers.push({ ...t, due: host.frame + 1 })
    }
  }

  // HTML5 input. Registrations are saved; injected events reach every
  // handler of their type in registration order.
  const eventTypes: Record<string, number> = {
    keypress: 1, keydown: 2, keyup: 3, click: 4, mousedown: 5, mouseup: 6, dblclick: 7, mousemove: 8,
    wheel: 9, resize: 10, scroll: 11, blur: 12, focus: 13, focusin: 14, focusout: 15,
    mouseenter: 33, mouseleave: 34, mouseover: 35, mouseout: 36,
  }
  const html5Imports: Record<string, (...args: number[]) => number | void> = {
    emscripten_html5_remove_all_event_listeners: () => { host.handlers = [] },
    emscripten_get_num_gamepads: () => 0,
    emscripten_sample_gamepad_data: () => -1,
    emscripten_get_gamepad_status: () => -1,
  }
  for (const [name, type] of Object.entries(eventTypes)) {
    html5Imports[`emscripten_set_${name}_callback_on_thread`] = (target: number, userData: number, _capture: number, callback: number) => {
      host.handlers = host.handlers.filter(h => !(h.type === type && h.target === target))
      if (callback) host.handlers.push({ type, target, userData, callback })
      return 0
    }
  }
  const keyCodes: Record<string, number> = { Backspace: 8, Tab: 9, Enter: 13, ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17,
    ControlRight: 17, AltLeft: 18, AltRight: 18, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35,
    Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46, MetaLeft: 91, MetaRight: 92 }
  function keyCode(code: string) {
    if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3)
    if (/^Digit\d$/.test(code)) return code.charCodeAt(5)
    if (/^F([1-9]|1[0-2])$/.test(code)) return 111 + Number(code.slice(1))
    return keyCodes[code] ?? 0
  }
  const integer = (value: unknown, low: number, high: number, field: string): number => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < low || value > high) fail(`${field} must be an integer from ${low} through ${high}`)
    return value as number
  }
  const text = (value: unknown, field: string): string => {
    if (typeof value !== 'string' || encoder.encode(value).length > 31) fail(`${field} must be a string of at most 31 bytes`)
    return value as string
  }
  // Checks one tape event and returns the canonical copy that is recorded.
  function normalize(event: Record<string, unknown>): TapeEvent {
    if (!event || typeof event !== 'object' || Array.isArray(event)) fail('each input event must be an object')
    const { type } = event
    if (type === 'keydown' || type === 'keyup') {
      const code = text(event.code, 'code')
      return { type, code, key: text(event.key ?? '', 'key'), keyCode: integer(event.keyCode ?? keyCode(code), 0, 65535, 'keyCode'),
        location: integer(event.location ?? 0, 0, 3, 'location') }
    }
    if (type === 'text') {
      if (typeof event.text !== 'string' || event.text.length > 256) fail('text must be a string of at most 256 characters')
      return { type, text: event.text as string }
    }
    if (type === 'mousedown' || type === 'mouseup' || type === 'click' || type === 'dblclick' || type === 'mousemove') {
      const out: TapeEvent = { type, x: integer(event.x, -65536, 65536, 'x'), y: integer(event.y, -65536, 65536, 'y') }
      if (type !== 'mousemove') out.button = integer(event.button ?? 0, 0, 4, 'button')
      return out
    }
    if (type === 'wheel') {
      const delta = (field: string) => {
        const value = event[field] ?? 0
        if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e6) fail(`${field} must be a finite wheel delta`)
        return value as number
      }
      return { type, deltaX: delta('deltaX'), deltaY: delta('deltaY'), deltaMode: integer(event.deltaMode ?? 0, 0, 2, 'deltaMode') }
    }
    if (type === 'focus' || type === 'blur') return { type }
    return fail(`unsupported input event type ${JSON.stringify(type)}`)
  }
  function scratch<T>(size: number, body: (pointer: number) => T): T {
    const alloc = exports._emscripten_stack_alloc as ((n: number) => number) | undefined
    const restore = exports._emscripten_stack_restore as ((n: number) => void) | undefined
    const current = exports.emscripten_stack_get_current as (() => number) | undefined
    if (alloc && restore && current) {
      const top = current()
      try {
        const pointer = alloc(size)
        u8().fill(0, pointer, pointer + size)
        return body(pointer)
      } finally { restore(top) }
    }
    const malloc = exports.malloc as ((n: number) => number) | undefined
    const free = exports.free as ((p: number) => void) | undefined
    if (malloc && free) {
      const pointer = malloc(size)
      if (!pointer) fail('could not allocate an input event')
      try {
        u8().fill(0, pointer, pointer + size)
        return body(pointer)
      } finally { free(pointer) }
    }
    return fail('the module exports neither stack allocation nor malloc for input events')
  }
  function dispatch(type: number, size: number, fill: (pointer: number, view: DataView) => void) {
    const handlers = host.handlers.filter(h => h.type === type)
    if (!handlers.length) return
    scratch(size, pointer => {
      fill(pointer, view())
      for (const h of handlers) call(h.callback, [type, pointer, h.userData])
    })
  }
  const held = (code: string) => host.held.includes(code)
  const modifier = (prefix: string) => held(prefix + 'Left') || held(prefix + 'Right')
  function keyEvent(type: number, { key = '', code = '', keyCode: legacy = 0, location = 0, charCode = 0, repeat = false }: { key?: string, code?: string, keyCode?: number, location?: number, charCode?: number, repeat?: boolean }) {
    dispatch(type, 160, (p, v) => {
      v.setFloat64(p, host.frame * frameMs, true)
      v.setUint32(p + 8, location, true)
      ;[modifier('Control'), modifier('Shift'), modifier('Alt'), modifier('Meta'), repeat]
        .forEach((on, index) => v.setUint8(p + 12 + index, on ? 1 : 0))
      v.setUint32(p + 20, charCode, true)
      v.setUint32(p + 24, legacy, true)
      v.setUint32(p + 28, charCode || legacy, true)
      writeString(p + 32, key, 32)
      writeString(p + 64, code, 32)
      writeString(p + 96, charCode ? String.fromCodePoint(charCode) : '', 32)
    })
  }
  function mouseFill(p: number, v: DataView) {
    const [x = 0, y = 0, buttons = 0] = host.pointer
    v.setFloat64(p, host.frame * frameMs, true)
    for (const offset of [8, 16, 40, 48]) { v.setInt32(p + offset, x, true); v.setInt32(p + offset + 4, y, true) }
    ;[modifier('Control'), modifier('Shift'), modifier('Alt'), modifier('Meta')]
      .forEach((on, index) => v.setUint8(p + 24 + index, on ? 1 : 0))
    v.setUint16(p + 30, buttons, true)
  }
  function deliver(event: TapeEvent) {
    const { type } = event
    if (type === 'keydown' || type === 'keyup') {
      const code = event.code ?? ''
      const repeat = type === 'keydown' && held(code)
      if (type === 'keydown' && !repeat) host.held.push(code)
      keyEvent(eventTypes[type] ?? 0, { ...event, repeat })
      if (type === 'keyup') host.held = host.held.filter(c => c !== code)
    } else if (type === 'text') {
      for (const character of event.text ?? '') {
        const charCode = character.codePointAt(0) ?? 0
        keyEvent(eventTypes.keypress ?? 0, { key: character, code: '', keyCode: charCode, location: 0, charCode })
      }
    } else if (type === 'wheel') {
      dispatch(eventTypes.wheel ?? 0, 96, (p, v) => {
        mouseFill(p, v)
        v.setFloat64(p + 64, event.deltaX ?? 0, true)
        v.setFloat64(p + 72, event.deltaY ?? 0, true)
        v.setUint32(p + 88, event.deltaMode ?? 0, true)
      })
    } else if (type === 'focus' || type === 'blur') {
      dispatch(eventTypes[type] ?? 0, 256, () => {})
    } else {
      const [x0 = 0, y0 = 0, prevButtons = 0] = host.pointer
      const ex = event.x ?? 0, ey = event.y ?? 0
      const bit = 1 << ([0, 2, 1, 3, 4][event.button ?? 0] ?? 0)
      host.pointer = [ex, ey, type === 'mousedown' ? prevButtons | bit
        : type === 'mouseup' ? prevButtons & ~bit : prevButtons]
      dispatch(eventTypes[type] ?? 0, 64, (p, v) => {
        mouseFill(p, v)
        v.setUint16(p + 28, event.button ?? 0, true)
        v.setInt32(p + 32, ex - x0, true)
        v.setInt32(p + 36, ey - y0, true)
      })
    }
  }

  // Filesystem: Emscripten's own MEMFS, with stat times hidden from the guest.
  function scrubStat(original: (...args: number[]) => number, argument: number) {
    return (...a: number[]) => {
      const result = original(...a)
      const ptr = a[argument] ?? 0
      if (result === 0) u8().fill(0, ptr + 40, ptr + 88)
      return result
    }
  }
  const statArgument: Record<string, number> = { __syscall_stat64: 1, __syscall_lstat64: 1, __syscall_fstat64: 1, __syscall_newfstatat: 2 }

  function trap(name: string, category: string) {
    return () => fail(`${name} (${category}) was called; it cannot run deterministically inside a capture`)
  }
  function shim(namespace: string, field: string, original: unknown) {
    const qualified = `${namespace}.${field}`
    // Optimized builds rename imports; the plan records Emscripten's name.
    const name = plan[`name:${qualified}`] ?? field
    const category = plan[qualified]
    const missing = () => fail(`${qualified} (${name}) has no Emscripten implementation`)
    const pass = () => typeof original === 'function' ? original as (...args: number[]) => number : trap(qualified, 'missing')
    if (category !== undefined && ['pure', 'output', 'memory', 'frontend'].includes(category)) return pass()
    if (category === 'fs') return statArgument[name] ? scrubStat(pass(), statArgument[name]) : pass()
    const group = category !== undefined ? ({ clock: clockImports, random: randomImports, environment: environmentImports,
      mainloop: loopImports, html5: html5Imports } as Record<string, Record<string, (...args: number[]) => number | bigint | void> | undefined>)[category] : undefined
    // Registrations for events the tape never produces succeed and stay silent.
    if (category === 'html5' && group && !group[name] && /_callback_on_thread$/.test(name)) return () => 0
    if (group) return group[name] ?? missing()
    if (category === 'asm') {
      const asm = pass()
      return (code: number, ...rest: number[]) => {
        const verdict = plan[`asm:${code}`]
        if (verdict !== 'pure' && verdict !== 'display') fail(`inline JavaScript ${code} (${verdict ?? 'unknown'}) was called`)
        return asm(code, ...rest)
      }
    }
    if (category === 'adapter') {
      const adapter = adapters.find(a => a.imports && Object.hasOwn(a.imports, name))
      if (!adapter) return missing()
      return (adapter.imports[name] as (ctx: AdapterContext, orig?: unknown) => (...args: number[]) => number | void)(context, original)
    }
    return trap(qualified, category ?? 'unknown')
  }

  function instantiateWasm(imports: WebAssembly.Imports, receiveInstance: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
    WebAssembly.compile(validBinary).then(async module => {
      const linked: WebAssembly.Imports = {}
      for (const entry of WebAssembly.Module.imports(module)) {
        if (entry.kind !== 'function') fail(`${entry.module}.${entry.name} must be a function import`)
        const ns = (linked[entry.module] ??= {})
        ns[entry.name] = shim(entry.module, entry.name, imports[entry.module]?.[entry.name])
      }
      instance = await WebAssembly.instantiate(module, linked)
      // Exports by their Emscripten names, also when the build renamed them.
      exports = new Proxy(instance.exports as EmscriptenExports, { get: (target, key) => target[plan[`export:${String(key)}`] ?? String(key)] })
      memory = exports.memory as WebAssembly.Memory
      table = exports.__indirect_function_table as WebAssembly.Table | undefined
      if (!(memory instanceof WebAssembly.Memory)) fail('the module must export its memory')
      for (const [name] of descriptors) if (!(exports[name] instanceof WebAssembly.Global)) fail(`missing exported global ${name}`)
      // Emscripten refreshes its heap views when it receives an instance.
      refreshViews = () => receiveInstance(instance!, module)
      refreshViews()
    }).catch(failure!)
    return {}
  }

  // Random devices read from the seeded generator. This runs before main()
  // when the module is created through start().
  function harden(runtime: EmscriptenRuntime | undefined) {
    if (hardened || !runtime?.FS) return
    hardened = true
    FS = runtime.FS
    for (const path of ['/dev/random', '/dev/urandom']) {
      const found = FS.analyzePath(path)
      if (!found.exists) continue
      FS.getDevice(found.object.rdev).stream_ops.read = (_stream, buffer, offset, length) => {
        randomFill(buffer, offset, length)
        return length
      }
    }
  }

  function attach(runtime: EmscriptenRuntime) {
    if (Module && Module !== runtime) fail('a capture serves one module instance')
    if (!memory) fail('attach after the module is ready')
    harden(runtime)
    Module = runtime
    FS = runtime.FS
    tableLength = table?.length
    for (const adapter of adapters) adapter.attach?.(context)
    return runtime
  }

  // Creates the module with the capture in charge of its imports. Standard
  // input reads end of file and argv[0] does not name a host path.
  async function start(factory: (options: Record<string, unknown>) => Promise<EmscriptenRuntime>, options: Record<string, unknown> = {}) {
    const merged = Object.assign({}, ...adapters.map(adapter => adapter.moduleOptions?.(context) ?? {}), options)
    const preRun = [merged.preRun ?? []].flat()
    Object.assign(merged, {
      instantiateWasm, thisProgram: args[0], arguments: args.slice(1), stdin: () => null,
      preRun: [(runtime: EmscriptenRuntime) => harden(runtime), ...preRun],
    })
    return attach(await Promise.race([factory(merged), failed]) as EmscriptenRuntime)
  }

  // Input files are host data identified by digest. They stay read-only and
  // checkpoints refer to them by digest instead of copying them.
  function input(path: string, bytes: Uint8Array, digest: string) {
    if (!FS) fail('input files need the exported Emscripten FS')
    const fs = FS!
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) fail('input digest must be SHA-256 hex')
    const directory = path.slice(0, path.lastIndexOf('/')) || '/'
    if (directory !== '/') fs.mkdirTree(directory)
    fs.writeFile(path, bytes)
    fs.chmod(path, 0o444)
    inputs.set(path, digest)
  }

  // A failed frame or restore leaves the instance unusable until a
  // checkpoint replaces its whole state.
  function idle(recovering = false) {
    if (broken && !recovering) fail(`an earlier frame failed: ${(broken as { message?: unknown })?.message ?? broken}`)
    if (!Module) fail('the module is not ready')
    if (inFrame) fail('the module is inside a frame')
    if (table && table.length !== tableLength) fail('the function table grew; added functions are not checkpointed')
  }

  function frame<T = unknown>(events: Record<string, unknown>[] = [], body?: () => T): T | undefined {
    idle()
    if (host.exited !== null) fail(`the program exited with status ${host.exited}`)
    if (!Array.isArray(events) || events.length > 1024) fail('events must be an array of at most 1024 entries')
    const normalized = events.map(normalize)
    inFrame = true
    try {
      host.frame++
      host.calls = 0
      const time = host.frame * frameMs
      fireTimers(time)
      for (const event of normalized) deliver(event)
      fireAnimationFrames(time)
      let result: T | undefined
      if (body) result = guarded(body)
      else if (host.loop && !host.loop.paused) call(host.loop.func, host.loop.arg === null ? [] : [host.loop.arg])
      for (const adapter of adapters) adapter.afterFrame?.(context)
      if (record) tape.push({ frame: host.frame, events: normalized })
      return result
    } catch (error) {
      broken = error
      throw error
    } finally { inFrame = false }
  }

  // FS snapshot: a sorted preorder walk of the root filesystem type. Other
  // mounts, such as /proc/self/fd, are rebuilt by Emscripten itself.
  function walk(visit: (path: string, node: FsNode) => void) {
    const fs = FS!
    const rootType = fs.root.mount.type
    const recurse = (path: string) => {
      const names = fs.readdir(path).filter(name => name !== '.' && name !== '..').sort()
      for (const name of names) {
        const child = path === '/' ? '/' + name : path + '/' + name
        const node = fs.lookupPath(child, { follow: false }).node
        if (node.mount.type !== rootType) continue
        visit(child, node)
        if (fs.isDir(node.mode)) recurse(child)
      }
    }
    recurse('/')
  }
  function fsSave(): { blobs: Uint8Array[], state: SavedFsState | null } {
    if (!FS) return { blobs: [], state: null }
    const fs = FS
    const nodes: SavedFsState['nodes'] = [], blobs: Uint8Array[] = []
    walk((path, node) => {
      const { mode, id } = node
      if (fs.isDir(mode)) nodes.push([path, 'd', mode, id])
      else if (fs.isFile(mode)) {
        if (inputs.has(path)) nodes.push([path, 'i', mode, id, inputs.get(path)])
        else {
          const bytes = fs.readFile(path)
          nodes.push([path, 'f', mode, id, bytes.length])
          blobs.push(bytes)
        }
      } else if (fs.isLink(mode)) nodes.push([path, 'l', mode, id, fs.readlink(path)])
      else if (fs.isChrdev(mode)) nodes.push([path, 'c', mode, id, node.rdev])
      else fail(`cannot checkpoint the special file ${path}`)
    })
    const streams: SavedFsState['streams'] = []
    fs.streams.forEach((stream, fd) => {
      if (!stream) return
      const { path } = stream
      if (typeof path !== 'string' || !nodes.some(node => node[0] === path)) fail(`descriptor ${fd} is not a saved file`)
      streams.push([fd, path, stream.flags, stream.position, stream.getdents ?? null])
    })
    return { blobs, state: { cwd: fs.cwd(), nextInode: fs.nextInode, nodes, streams } }
  }
  function fsRestore(state: SavedFsState | null, blobs: Uint8Array[]) {
    if (!state || !FS) return
    const fs = FS
    const wanted = new Map(state.nodes.map(node => [node[0], node]))
    const current: [string, FsNode][] = []
    walk((path, node) => current.push([path, node]))
    const ignore = fs.ignorePermissions
    fs.ignorePermissions = true
    try {
      for (const [path, node] of current.reverse()) {
        const want = wanted.get(path)
        const type = fs.isDir(node.mode) ? 'd' : fs.isFile(node.mode) ? (inputs.has(path) ? 'i' : 'f')
          : fs.isLink(node.mode) ? 'l' : 'c'
        if (want && (want[1] === type || (want[1] === 'f' && type === 'i'))) continue
        if (type === 'c' || type === 'i') fail(`cannot remove ${path}`)
        if (type === 'd') fs.rmdir(path)
        else fs.unlink(path)
      }
      let blob = 0
      for (const [path, type, mode, id, extra] of state.nodes) {
        const found = fs.analyzePath(path, true)
        if (type === 'd' && !found.exists) fs.mkdir(path, mode & 0o7777)
        else if (type === 'f') {
          const fileBlob = blobs[blob++]
          if (!fileBlob) fail(`missing blob for ${path}`)
          fs.writeFile(path, fileBlob)
          inputs.delete(path)
        } else if (type === 'i' && (!found.exists || inputs.get(path) !== extra)) fail(`missing input ${path} with digest ${extra}`)
        else if (type === 'l' && (!found.exists || fs.readlink(path) !== extra)) {
          if (found.exists) fs.unlink(path)
          fs.symlink(extra as string, path)
        } else if (type === 'c' && (!found.exists || found.object.rdev !== extra)) fail(`missing device ${path}`)
        const node = fs.lookupPath(path, { follow: false }).node
        node.mode = mode
        node.id = id
      }
      fs.nextInode = state.nextInode
      fs.chdir(state.cwd)
      const descriptors = new Map(state.streams.map(stream => [stream[0], stream]))
      fs.streams.forEach((stream, fd) => { if (stream && !descriptors.has(fd)) fs.close(stream) })
      for (const [fd, path, flags, position, entries] of state.streams) {
        let stream = fs.streams[fd]
        if (!stream || stream.path !== path || stream.flags !== flags) {
          if (stream) fs.close(stream)
          const opened = fs.open(path, flags & ~(O_CREAT | O_EXCL | O_TRUNC))
          if (opened.fd !== fd) {
            fs.closeStream(opened.fd)
            stream = fs.createStream(opened, fd)
          } else stream = opened
          stream.flags = flags
        }
        stream.position = position
        stream.ungotten = []
        stream.error = false
        stream.getdents = entries
      }
    } finally { fs.ignorePermissions = ignore }
  }

  const globalTypes: Record<'i32' | 'i64' | 'f32' | 'f64', ['getInt32' | 'getBigInt64' | 'getFloat32' | 'getFloat64', 'setInt32' | 'setBigInt64' | 'setFloat32' | 'setFloat64']> = {
    i32: ['getInt32', 'setInt32'], i64: ['getBigInt64', 'setBigInt64'],
    f32: ['getFloat32', 'setFloat32'], f64: ['getFloat64', 'setFloat64'],
  }
  function nonzeroRuns() {
    const words = new Int32Array(memory.buffer)
    const pages = memory.buffer.byteLength / page, step = page / 4
    const runs: [number, number][] = []
    for (let p = 0; p < pages; p++) {
      let used = false
      for (let i = p * step, end = i + step; i < end; i += 8) {
        if ((words[i] ?? 0) | (words[i + 1] ?? 0) | (words[i + 2] ?? 0) | (words[i + 3] ?? 0) | (words[i + 4] ?? 0) | (words[i + 5] ?? 0) | (words[i + 6] ?? 0) | (words[i + 7] ?? 0)) {
          used = true
          break
        }
      }
      if (!used) continue
      const last = runs[runs.length - 1]
      if (last && last[0] + last[1] === p) last[1]++
      else runs.push([p, 1])
    }
    return runs
  }

  // Layout: header, u32 metadata length, JSON metadata, globals (8 bytes
  // each), the nonzero memory pages in run order, then file contents.
  function save(app: unknown = null): Uint8Array<ArrayBuffer> {
    idle()
    const values = new Uint8Array(descriptors.length * 8)
    const valueView = new DataView(values.buffer)
    descriptors.forEach(([name, type], index) => {
      const val = (exports[name] as WebAssembly.Global).value
      const setter = globalTypes[type][1]
      if (setter === 'setBigInt64') valueView.setBigInt64(index * 8, val as bigint, true)
      else valueView[setter](index * 8, val as number, true)
    })
    const runs = nonzeroRuns()
    const fs = fsSave()
    const meta = encoder.encode(JSON.stringify({
      build: validBuild, pages: memory.buffer.byteLength / page, runs, globals: descriptors.length, host,
      fs: fs.state, adapters: Object.fromEntries(adapters.map(adapter => [adapter.name, adapter.save?.(context) ?? null])), app,
    }))
    if (meta.length > maxMeta) fail('checkpoint metadata is too large')
    const pageBytes = runs.reduce((sum, [, count]) => sum + count * page, 0)
    const fileBytes = fs.blobs.reduce((sum, blob) => sum + blob.length, 0)
    const out = new Uint8Array(header.length + 4 + meta.length + values.length + pageBytes + fileBytes)
    let at = 0
    const put = (bytes: Uint8Array) => { out.set(bytes, at); at += bytes.length }
    put(header)
    new DataView(out.buffer).setUint32(at, meta.length, true)
    at += 4
    put(meta)
    put(values)
    const memoryBytes = u8()
    for (const [start, count] of runs) put(memoryBytes.subarray(start * page, (start + count) * page))
    for (const blob of fs.blobs) put(blob)
    return out
  }

  // Checks every field before changing the instance.
  function parse(bytes: Uint8Array): { meta: CaptureMeta, values: Uint8Array, pages: [number, Uint8Array][], blobs: Uint8Array[] } {
    if (!(bytes instanceof Uint8Array) || bytes.length < header.length + 4 ||
      !header.every((byte, index) => bytes[index] === byte)) fail('not an Emscripten capture checkpoint')
    const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(header.length, true)
    if (length > maxMeta || header.length + 4 + length > bytes.length) fail('invalid checkpoint metadata')
    let at = header.length + 4
    const meta = JSON.parse(decoder.decode(bytes.subarray(at, at + length))) as CaptureMeta
    at += length
    const take = (size: number) => {
      if (!Number.isSafeInteger(size) || size < 0 || at + size > bytes.length) fail('truncated checkpoint')
      const part = bytes.subarray(at, at + size)
      at += size
      return part
    }
    if (meta?.build !== validBuild) fail('the checkpoint belongs to a different build')
    if (!Number.isSafeInteger(meta.pages) || meta.pages < 1 || meta.pages > 65536 || meta.globals !== descriptors.length ||
      !Array.isArray(meta.runs)) fail('invalid checkpoint memory layout')
    let end = 0
    for (const run of meta.runs) {
      if (!Array.isArray(run) || run.length !== 2 || !Number.isSafeInteger(run[0]) || !Number.isSafeInteger(run[1]) ||
        run[0] < end || run[1] < 1 || run[0] + run[1] > meta.pages) fail('invalid checkpoint memory runs')
      end = run[0] + run[1]
    }
    const values = take(descriptors.length * 8)
    const pages: [number, Uint8Array][] = meta.runs.map(([start, count]) => [start, take(count * page)])
    const host = meta.host
    if (!host || !Number.isSafeInteger(host.frame) || host.frame < 0 || !Number.isSafeInteger(host.calls) ||
      !Array.isArray(host.rng) || host.rng.length !== 4 || !host.rng.every(n => Number.isInteger(n) && n >= 0 && n < 2 ** 32) ||
      !Array.isArray(host.timers) || !Array.isArray(host.handlers) || !Array.isArray(host.held) ||
      !Array.isArray(host.pointer) || !Number.isSafeInteger(host.nextTimer)) fail('invalid checkpoint host state')
    const blobs: Uint8Array[] = []
    if (meta.fs !== null) {
      const fs = meta.fs
      if (!FS) fail('the checkpoint has files but the module exports no FS')
      if (!fs || typeof fs.cwd !== 'string' || !Number.isSafeInteger(fs.nextInode) || !Array.isArray(fs.nodes) ||
        !Array.isArray(fs.streams)) fail('invalid checkpoint filesystem')
      for (const node of fs.nodes) {
        if (!Array.isArray(node) || typeof node[0] !== 'string' || !node[0].startsWith('/') ||
          !['d', 'f', 'i', 'l', 'c'].includes(node[1]) || !Number.isSafeInteger(node[2]) || !Number.isSafeInteger(node[3])) {
          fail('invalid checkpoint file entry')
        }
        if (node[1] === 'f') blobs.push(take(node[4] as number))
      }
      for (const stream of fs.streams) {
        if (!Array.isArray(stream) || !Number.isSafeInteger(stream[0]) || stream[0] < 0 || stream[0] > 4096 ||
          !fs.nodes.some(node => node[0] === stream[1]) || !Number.isSafeInteger(stream[2]) ||
          !Number.isSafeInteger(stream[3]) || stream[3] < 0) fail('invalid checkpoint descriptor')
      }
    } else if (FS) fail('the checkpoint has no filesystem')
    if (at !== bytes.length) fail('unexpected trailing checkpoint bytes')
    return { meta, values, pages, blobs }
  }

  // check(app) may reject the host's own state before anything changes.
  function restore(bytes: Uint8Array, check?: (app: unknown) => void) {
    idle(true)
    const { meta, values, pages, blobs } = parse(bytes)
    check?.(meta.app)
    try {
      apply(meta, values, pages, blobs)
      broken = null
    } catch (error) {
      broken = error
      throw error
    }
    return meta.app
  }
  function apply(meta: CaptureMeta, values: Uint8Array, pages: [number, Uint8Array][], blobs: Uint8Array[]) {
    const growth = meta.pages - memory.buffer.byteLength / page
    if (growth > 0) {
      memory.grow(growth)
      refreshViews()
    }
    // A larger live memory keeps zero tail pages; the guest's heap pointer
    // decides what it uses, so the extra pages are never read as data.
    const memoryBytes = u8()
    memoryBytes.fill(0)
    for (const [start, part] of pages) memoryBytes.set(part, start * page)
    const valueView = new DataView(values.buffer, values.byteOffset, values.byteLength)
    descriptors.forEach(([name, type], index) => { (exports[name] as WebAssembly.Global).value = valueView[globalTypes[type][0]](index * 8, true) })
    host = structuredClone(meta.host)
    fsRestore(meta.fs, blobs)
    for (const adapter of adapters) adapter.restore?.(meta.adapters?.[adapter.name] ?? null, context)
    return meta.app
  }

  async function sha256(bytes: Uint8Array<ArrayBuffer>) {
    const hash = await crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  }

  return {
    instantiateWasm, attach, start, input, frame, save, restore, failed,
    get tape() { return tape.map(entry => structuredClone(entry)) },
    get frameNumber() { return host.frame },
    get exited() { return host.exited },
    get module() { return Module },
    get exports() { return exports },
    stateDigest: (app: unknown = null) => sha256(save(app)),
    frameDigest() {
      const shown = adapters.map(adapter => adapter.frame?.(context)).find(Boolean)
      return shown ? sha256(new Uint8Array(shown.rgba)) : Promise.resolve(null)
    },
    frameImage: () => adapters.map(adapter => adapter.frame?.(context)).find(Boolean) ?? null,
  }
}
