// SPDX-License-Identifier: MIT
// Runtime half of emport. emscriptenCapture is self-contained so builds can
// embed its source text next to an Emscripten module. It takes over the
// module's host imports through the public Module.instantiateWasm hook:
//
// - clock, randomness, environment and time zone come from logical state;
// - main loops, timers and animation frames run only when the host calls frame();
// - HTML5 input callbacks are recorded and fed from the input tape;
// - every other import keeps Emscripten's implementation, or traps when the
//   build-time plan (classify.mjs) found it impure or unknown.
//
// Between frames the Wasm stack is idle, so linear memory, mutable globals,
// the logical host state, the MEMFS tree with its open streams and each
// adapter's state form the whole checkpoint.

export type Timer = { id: number, kind: string, func: number, arg: number, due: number, period: number | null }
export type MainLoop = { func: number, arg: number | null, fps: number, paused: boolean }
export type Handler = { type: number, target: number, userData: number, callback: number }
export type HostState = { frame: number, calls: number, rng: number[], exited: number | null, loop: MainLoop | null, timing: number[],
   timers: Timer[], nextTimer: number, handlers: Handler[], pointer: number[], held: string[] }
export function emscriptenCapture(config: Record<string, any> = {}) {
  const {
    build, binary, globals: descriptors = [], plan = {}, adapters = [],
    seed = 1, frameMs = 1000 / 60, epochMs = 0, callStepMs = 0.001, env = {}, args = ['./this.program'],
    record = true,
  } = config
  const fail = message => { throw new Error('emport: ' + message) }
  if (typeof build !== 'string' || !/^[0-9a-f]{64}$/.test(build)) fail('build must be a SHA-256 hex digest')
  if (!(binary instanceof Uint8Array)) fail('binary must be a Uint8Array')
  if (!Array.isArray(descriptors) || !descriptors.every(([name, type]) => typeof name === 'string' &&
    ['i32', 'i64', 'f32', 'f64'].includes(type))) fail('invalid global descriptors')
  if (!plan || typeof plan !== 'object') fail('missing import plan')
  if (!Number.isSafeInteger(seed) || ![frameMs, epochMs, callStepMs].every(Number.isFinite) || frameMs <= 0 ||
    callStepMs <= 0 || callStepMs >= frameMs) fail('invalid clock or seed')
  if (!Array.isArray(adapters) || adapters.some(adapter => typeof adapter?.name !== 'string')) fail('invalid adapters')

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
  let Module, instance, exports, memory, table, tableLength, refreshViews, FS
  let inFrame = false, broken: unknown = null, hardened = false, failure: ((reason?: unknown) => void) | null = null
  const inputs = new Map<string, string>()
  const tape: { frame: number, events: Record<string, unknown>[] }[] = []
  const failed = new Promise((resolve, reject) => { failure = reject })
  failed.catch(() => {})

  const u8 = () => new Uint8Array(memory.buffer)
  const view = () => new DataView(memory.buffer)
  function readString(ptr, max = 4096) {
    if (!ptr) return ''
    const bytes = u8()
    let end = ptr
    while (end < bytes.length && end - ptr < max && bytes[end]) end++
    return decoder.decode(bytes.subarray(ptr, end))
  }
  function writeString(ptr, text, size) {
    const bytes = encoder.encode(text)
    if (bytes.length >= size) fail(`string ${JSON.stringify(text)} does not fit ${size} bytes`)
    const memoryBytes = u8()
    memoryBytes.set(bytes, ptr)
    memoryBytes[ptr + bytes.length] = 0
  }
  const context = {
    get Module() { return Module }, get exports() { return exports }, get memory() { return memory },
    get host() { return host }, u8, view, readString, writeString, fail,
  }

  // Clock: frame time plus a small step for every read inside a frame, so a
  // busy wait finishes after a fixed number of reads.
  function now() {
    host.calls++
    return host.frame * frameMs + host.calls * callStepMs
  }
  function nowNanoseconds(clock) {
    return BigInt(Math.round((clock === 0 ? epochMs + now() : now()) * 1e6))
  }
  function writeTm(tm, seconds) {
    const date = new Date(seconds * 1000)
    if (Number.isNaN(date.getTime())) return
    const v = view()
    const fields = [date.getUTCSeconds(), date.getUTCMinutes(), date.getUTCHours(), date.getUTCDate(),
      date.getUTCMonth(), date.getUTCFullYear() - 1900, date.getUTCDay(),
      Math.floor((date.getTime() - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86400000), 0, 0]
    fields.forEach((value, index) => v.setInt32(tm + index * 4, value, true))
  }
  function readTm(tm) {
    const v = view()
    const field = index => v.getInt32(tm + index * 4, true)
    return Date.UTC(field(5) + 1900, field(4), field(3), field(2), field(1), field(0)) / 1000
  }
  const seconds = parts => parts.length === 2 ? Number(parts[0]) : parts[0] + parts[1] * 4294967296
  const clockImports = {
    emscripten_get_now: () => now(),
    emscripten_date_now: () => epochMs + now(),
    emscripten_get_now_res: () => 1000,
    _emscripten_get_now_is_monotonic: () => 1,
    emscripten_get_now_is_monotonic: () => 1,
    clock_time_get: (...a) => {
      if (a[0] < 0 || a[0] > 3) return 28
      view().setBigUint64(a[a.length - 1], nowNanoseconds(a[0]), true)
      return 0
    },
    clock_res_get: (clock, pointer) => {
      if (clock < 0 || clock > 3) return 28
      view().setBigUint64(pointer, 1000n, true)
      return 0
    },
    _tzset_js: (timezone, daylight, standard, summer) => {
      view().setInt32(timezone, 0, true)
      view().setInt32(daylight, 0, true)
      writeString(standard, 'UTC', 7)
      writeString(summer, 'UTC', 7)
    },
    _localtime_js: (...a) => writeTm(a[a.length - 1], seconds(a.slice(0, -1))),
    _gmtime_js: (...a) => writeTm(a[a.length - 1], seconds(a.slice(0, -1))),
    _mktime_js: tm => { const time = readTm(tm); writeTm(tm, time); return BigInt(Math.floor(time)) },
    _timegm_js: tm => { const time = readTm(tm); writeTm(tm, time); return BigInt(Math.floor(time)) },
  }

  // Randomness: xoshiro128** seeded from the capture seed.
  function random32() {
    const s = host.rng
    const rotl = (x, k) => (x << k) | (x >>> (32 - k))
    const result = Math.imul(rotl(Math.imul(s[1], 5), 7), 9) >>> 0
    const t = s[1] << 9
    s[2] ^= s[0]; s[3] ^= s[1]; s[1] ^= s[2]; s[0] ^= s[3]; s[2] ^= t; s[3] = rotl(s[3], 11)
    for (let i = 0; i < 4; i++) s[i] >>>= 0
    return result
  }
  function randomFill(target, offset, length) {
    for (let i = 0; i < length; i += 4) {
      const word = random32()
      for (let j = 0; j < 4 && i + j < length; j++) target[offset + i + j] = word >>> (j * 8) & 255
    }
  }
  const randomImports = {
    random_get: (pointer, length) => { randomFill(u8(), pointer, length); return 0 },
    getentropy: (pointer, length) => { if (length > 256) return -1; randomFill(u8(), pointer, length); return 0 },
    emscripten_random: () => (random32() >>> 8) / 16777216,
  }

  // Environment: Emscripten's defaults without the browser language.
  const environment = Object.entries({
    USER: 'web_user', LOGNAME: 'web_user', PATH: '/', PWD: '/', HOME: '/home/web_user', LANG: 'C.UTF-8',
    _: args[0], ...Object.assign({}, ...adapters.map(adapter => adapter.env ?? {})), ...env,
  }).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`)
  function writeStrings(strings, pointers, buffer) {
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
  function sizeStrings(strings, count, size) {
    view().setUint32(count, strings.length, true)
    view().setUint32(size, strings.reduce((sum, text) => sum + encoder.encode(text).length + 1, 0), true)
    return 0
  }
  const environmentImports = {
    environ_sizes_get: (count, size) => sizeStrings(environment, count, size),
    environ_get: (pointers, buffer) => writeStrings(environment, pointers, buffer),
    args_sizes_get: (count, size) => sizeStrings(args, count, size),
    args_get: (pointers, buffer) => writeStrings(args, pointers, buffer),
  }

  // Main loop, timers and animation frames run only inside frame().
  function call(index, parameters) {
    const fn = table?.get(index)
    if (typeof fn !== 'function') fail(`callback ${index} is not in the function table`)
    return guarded(() => fn(...parameters))
  }
  function guarded(body) {
    try { return body() } catch (error) {
      if (error === 'unwind') return undefined
      const exit = (error as { name?: string, status?: number } | null | undefined)
      if (exit?.name === 'ExitStatus') { host.exited = exit.status ?? 0; return undefined }
      throw error
    }
  }
  function addTimer(kind, func, arg, delay, period: number | null = null) {
    const id = host.nextTimer++
    const due = kind === 'raf' || kind === 'rafLoop' ? host.frame + 1 : host.frame * frameMs + Math.max(0, delay)
    host.timers.push({ id, kind, func, arg, due, period })
    return id
  }
  const clearTimer = id => { host.timers = host.timers.filter(timer => timer.id !== id) }
  function setLoop(func, arg, fps, infinite) {
    host.loop = { func, arg, fps, paused: false }
    if (infinite) throw 'unwind'
  }
  const loopImports = {
    emscripten_set_main_loop: (func, fps, infinite) => setLoop(func, null, fps, infinite),
    emscripten_set_main_loop_arg: (func, arg, fps, infinite) => setLoop(func, arg, fps, infinite),
    emscripten_cancel_main_loop: () => { host.loop = null },
    emscripten_pause_main_loop: () => { if (host.loop) host.loop.paused = true },
    emscripten_resume_main_loop: () => { if (host.loop) host.loop.paused = false },
    emscripten_set_main_loop_timing: (mode, value) => { host.timing = [mode, value]; return 0 },
    emscripten_get_main_loop_timing: (mode, value) => {
      if (mode) view().setInt32(mode, host.timing[0], true)
      if (value) view().setInt32(value, host.timing[1], true)
    },
    emscripten_set_timeout: (func, ms, arg) => addTimer('timeout', func, arg, ms),
    emscripten_set_timeout_loop: (func, ms, arg) => addTimer('timeoutLoop', func, arg, ms, ms),
    emscripten_set_interval: (func, ms, arg) => addTimer('interval', func, arg, ms, ms),
    emscripten_set_immediate: (func, arg) => addTimer('timeout', func, arg, 0),
    emscripten_set_immediate_loop: (func, arg) => { addTimer('immediateLoop', func, arg, 0, 0) },
    emscripten_async_call: (func, arg, ms) => { ms < 0 ? addTimer('raf', func, arg, 0) : addTimer('timeout', func, arg, ms) },
    emscripten_request_animation_frame: (func, arg) => addTimer('raf', func, arg, 0),
    emscripten_request_animation_frame_loop: (func, arg) => { addTimer('rafLoop', func, arg, 0) },
    emscripten_clear_timeout: clearTimer, emscripten_clear_interval: clearTimer,
    emscripten_clear_immediate: clearTimer, emscripten_cancel_animation_frame: clearTimer,
  }
  function fireTimers(time) {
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
  function fireAnimationFrames(time) {
    const ready = host.timers.filter(t => (t.kind === 'raf' || t.kind === 'rafLoop') && t.due <= host.frame)
    for (const t of ready) {
      clearTimer(t.id)
      const again = call(t.func, [time, t.arg])
      if (t.kind === 'rafLoop' && again) host.timers.push({ ...t, due: host.frame + 1 })
    }
  }

  // HTML5 input. Registrations are saved; injected events reach every
  // handler of their type in registration order.
  const eventTypes = {
    keypress: 1, keydown: 2, keyup: 3, click: 4, mousedown: 5, mouseup: 6, dblclick: 7, mousemove: 8,
    wheel: 9, resize: 10, scroll: 11, blur: 12, focus: 13, focusin: 14, focusout: 15,
    mouseenter: 33, mouseleave: 34, mouseover: 35, mouseout: 36,
  }
  const html5Imports = {
    emscripten_html5_remove_all_event_listeners: () => { host.handlers = [] },
    emscripten_get_num_gamepads: () => 0,
    emscripten_sample_gamepad_data: () => -1,
    emscripten_get_gamepad_status: () => -1,
  }
  for (const [name, type] of Object.entries(eventTypes)) {
    html5Imports[`emscripten_set_${name}_callback_on_thread`] = (target, userData, capture, callback) => {
      host.handlers = host.handlers.filter(h => !(h.type === type && h.target === target))
      if (callback) host.handlers.push({ type, target, userData, callback })
      return 0
    }
  }
  const keyCodes = { Backspace: 8, Tab: 9, Enter: 13, ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17,
    ControlRight: 17, AltLeft: 18, AltRight: 18, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35,
    Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46, MetaLeft: 91, MetaRight: 92 }
  function keyCode(code) {
    if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3)
    if (/^Digit\d$/.test(code)) return code.charCodeAt(5)
    if (/^F([1-9]|1[0-2])$/.test(code)) return 111 + Number(code.slice(1))
    return keyCodes[code] ?? 0
  }
  const integer = (value, low, high, field) => {
    if (!Number.isInteger(value) || value < low || value > high) fail(`${field} must be an integer from ${low} through ${high}`)
    return value
  }
  const text = (value, field) => {
    if (typeof value !== 'string' || encoder.encode(value).length > 31) fail(`${field} must be a string of at most 31 bytes`)
    return value
  }
  // Checks one tape event and returns the canonical copy that is recorded.
  function normalize(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) fail('each input event must be an object')
    const { type } = event
    if (type === 'keydown' || type === 'keyup') {
      const code = text(event.code, 'code')
      return { type, code, key: text(event.key ?? '', 'key'), keyCode: integer(event.keyCode ?? keyCode(code), 0, 65535, 'keyCode'),
        location: integer(event.location ?? 0, 0, 3, 'location') }
    }
    if (type === 'text') {
      if (typeof event.text !== 'string' || event.text.length > 256) fail('text must be a string of at most 256 characters')
      return { type, text: event.text }
    }
    if (type === 'mousedown' || type === 'mouseup' || type === 'click' || type === 'dblclick' || type === 'mousemove') {
      const out: { type: string, x: number, y: number, button?: number } = { type, x: integer(event.x, -65536, 65536, 'x'), y: integer(event.y, -65536, 65536, 'y') }
      if (type !== 'mousemove') out.button = integer(event.button ?? 0, 0, 4, 'button')
      return out
    }
    if (type === 'wheel') {
      const delta = field => {
        const value = event[field] ?? 0
        if (!Number.isFinite(value) || Math.abs(value) > 1e6) fail(`${field} must be a finite wheel delta`)
        return value
      }
      return { type, deltaX: delta('deltaX'), deltaY: delta('deltaY'), deltaMode: integer(event.deltaMode ?? 0, 0, 2, 'deltaMode') }
    }
    if (type === 'focus' || type === 'blur') return { type }
    return fail(`unsupported input event type ${JSON.stringify(type)}`)
  }
  function scratch(size, body) {
    const { _emscripten_stack_alloc: alloc, _emscripten_stack_restore: restore, emscripten_stack_get_current: current } = exports
    if (alloc && restore && current) {
      const top = current()
      try {
        const pointer = alloc(size)
        u8().fill(0, pointer, pointer + size)
        return body(pointer)
      } finally { restore(top) }
    }
    if (exports.malloc && exports.free) {
      const pointer = exports.malloc(size)
      if (!pointer) fail('could not allocate an input event')
      try {
        u8().fill(0, pointer, pointer + size)
        return body(pointer)
      } finally { exports.free(pointer) }
    }
    return fail('the module exports neither stack allocation nor malloc for input events')
  }
  function dispatch(type, size, fill) {
    const handlers = host.handlers.filter(h => h.type === type)
    if (!handlers.length) return
    scratch(size, pointer => {
      fill(pointer, view())
      for (const h of handlers) call(h.callback, [type, pointer, h.userData])
    })
  }
  const held = code => host.held.includes(code)
  const modifier = prefix => held(prefix + 'Left') || held(prefix + 'Right')
  function keyEvent(type, { key, code, keyCode: legacy, location, charCode = 0, repeat = false }: { key?: any, code?: any, keyCode?: any, location?: any, charCode?: number, repeat?: boolean }) {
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
  function mouseFill(p, v) {
    const [x, y, buttons] = host.pointer
    v.setFloat64(p, host.frame * frameMs, true)
    for (const offset of [8, 16, 40, 48]) { v.setInt32(p + offset, x, true); v.setInt32(p + offset + 4, y, true) }
    ;[modifier('Control'), modifier('Shift'), modifier('Alt'), modifier('Meta')]
      .forEach((on, index) => v.setUint8(p + 24 + index, on ? 1 : 0))
    v.setUint16(p + 30, buttons, true)
  }
  function deliver(event) {
    const { type } = event
    if (type === 'keydown' || type === 'keyup') {
      const repeat = type === 'keydown' && held(event.code)
      if (type === 'keydown' && !repeat) host.held.push(event.code)
      keyEvent(eventTypes[type], { ...event, repeat })
      if (type === 'keyup') host.held = host.held.filter(code => code !== event.code)
    } else if (type === 'text') {
      for (const character of event.text) {
        const charCode = character.codePointAt(0)
        keyEvent(eventTypes.keypress, { key: character, code: '', keyCode: charCode, location: 0, charCode })
      }
    } else if (type === 'wheel') {
      dispatch(eventTypes.wheel, 96, (p, v) => {
        mouseFill(p, v)
        v.setFloat64(p + 64, event.deltaX, true)
        v.setFloat64(p + 72, event.deltaY, true)
        v.setUint32(p + 88, event.deltaMode, true)
      })
    } else if (type === 'focus' || type === 'blur') {
      dispatch(eventTypes[type], 256, () => {})
    } else {
      const [x0, y0] = host.pointer
      const bit = 1 << [0, 2, 1, 3, 4][event.button ?? 0]
      host.pointer = [event.x, event.y, type === 'mousedown' ? host.pointer[2] | bit
        : type === 'mouseup' ? host.pointer[2] & ~bit : host.pointer[2]]
      dispatch(eventTypes[type], 64, (p, v) => {
        mouseFill(p, v)
        v.setUint16(p + 28, event.button ?? 0, true)
        v.setInt32(p + 32, event.x - x0, true)
        v.setInt32(p + 36, event.y - y0, true)
      })
    }
  }

  // Filesystem: Emscripten's own MEMFS, with stat times hidden from the guest.
  function scrubStat(original, argument) {
    return (...a) => {
      const result = original(...a)
      if (result === 0) u8().fill(0, a[argument] + 40, a[argument] + 88)
      return result
    }
  }
  const statArgument = { __syscall_stat64: 1, __syscall_lstat64: 1, __syscall_fstat64: 1, __syscall_newfstatat: 2 }

  function trap(name, category) {
    return () => fail(`${name} (${category}) was called; it cannot run deterministically inside a capture`)
  }
  function shim(namespace, field, original) {
    const qualified = `${namespace}.${field}`
    // Optimized builds rename imports; the plan records Emscripten's name.
    const name = plan[`name:${qualified}`] ?? field
    const category = plan[qualified]
    const missing = () => fail(`${qualified} (${name}) has no Emscripten implementation`)
    const pass = () => typeof original === 'function' ? original : trap(qualified, 'missing')
    if (['pure', 'output', 'memory', 'frontend'].includes(category)) return pass()
    if (category === 'fs') return statArgument[name] ? scrubStat(pass(), statArgument[name]) : pass()
    const group = { clock: clockImports, random: randomImports, environment: environmentImports,
      mainloop: loopImports, html5: html5Imports }[category]
    // Registrations for events the tape never produces succeed and stay silent.
    if (category === 'html5' && !group[name] && /_callback_on_thread$/.test(name)) return () => 0
    if (group) return group[name] ?? missing()
    if (category === 'asm') {
      const asm = pass()
      return (code, ...rest) => {
        const verdict = plan[`asm:${code}`]
        if (verdict !== 'pure' && verdict !== 'display') fail(`inline JavaScript ${code} (${verdict ?? 'unknown'}) was called`)
        return asm(code, ...rest)
      }
    }
    if (category === 'adapter') {
      const adapter = adapters.find(a => a.imports && Object.hasOwn(a.imports, name))
      if (!adapter) return missing()
      return adapter.imports[name](context, original)
    }
    return trap(qualified, category ?? 'unknown')
  }

  function instantiateWasm(imports, receiveInstance) {
    WebAssembly.compile(binary).then(async module => {
      const linked: Record<string, Record<string, any>> = {}
      for (const entry of WebAssembly.Module.imports(module)) {
        if (entry.kind !== 'function') fail(`${entry.module}.${entry.name} must be a function import`)
        linked[entry.module] ??= {}
        linked[entry.module][entry.name] = shim(entry.module, entry.name, imports[entry.module]?.[entry.name])
      }
      instance = await WebAssembly.instantiate(module, linked)
      // Exports by their Emscripten names, also when the build renamed them.
      exports = new Proxy(instance.exports, { get: (target, key) => target[plan[`export:${String(key)}`] ?? key] })
      memory = exports.memory
      table = exports.__indirect_function_table
      if (!(memory instanceof WebAssembly.Memory)) fail('the module must export its memory')
      for (const [name] of descriptors) if (!(exports[name] instanceof WebAssembly.Global)) fail(`missing exported global ${name}`)
      // Emscripten refreshes its heap views when it receives an instance.
      refreshViews = () => receiveInstance(instance, module)
      refreshViews()
    }).catch(failure)
    return {}
  }

  // Random devices read from the seeded generator. This runs before main()
  // when the module is created through start().
  function harden(runtime) {
    if (hardened || !runtime?.FS) return
    hardened = true
    FS = runtime.FS
    for (const path of ['/dev/random', '/dev/urandom']) {
      const found = FS.analyzePath(path)
      if (!found.exists) continue
      FS.getDevice(found.object.rdev).stream_ops.read = (stream, buffer, offset, length) => {
        randomFill(buffer, offset, length)
        return length
      }
    }
  }

  function attach(runtime) {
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
  async function start(factory, options = {}) {
    const merged = Object.assign({}, ...adapters.map(adapter => adapter.moduleOptions?.(context) ?? {}), options)
    const preRun = [merged.preRun ?? []].flat()
    Object.assign(merged, {
      instantiateWasm, thisProgram: args[0], arguments: args.slice(1), stdin: () => null,
      preRun: [runtime => harden(runtime), ...preRun],
    })
    return attach(await Promise.race([factory(merged), failed]))
  }

  // Input files are host data identified by digest. They stay read-only and
  // checkpoints refer to them by digest instead of copying them.
  function input(path, bytes, digest) {
    if (!FS) fail('input files need the exported Emscripten FS')
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) fail('input digest must be SHA-256 hex')
    const directory = path.slice(0, path.lastIndexOf('/')) || '/'
    if (directory !== '/') FS.mkdirTree(directory)
    FS.writeFile(path, bytes)
    FS.chmod(path, 0o444)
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

  function frame(events: Record<string, unknown>[] = [], body?) {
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
      let result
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
  function walk(visit) {
    const rootType = FS.root.mount.type
    const recurse = path => {
      const names = FS.readdir(path).filter(name => name !== '.' && name !== '..').sort()
      for (const name of names) {
        const child = path === '/' ? '/' + name : path + '/' + name
        const node = FS.lookupPath(child, { follow: false }).node
        if (node.mount.type !== rootType) continue
        visit(child, node)
        if (FS.isDir(node.mode)) recurse(child)
      }
    }
    recurse('/')
  }
  function fsSave() {
    if (!FS) return { blobs: [] as Uint8Array[], state: null }
    const nodes: unknown[][] = [], blobs: Uint8Array[] = []
    walk((path, node) => {
      const { mode, id } = node
      if (FS.isDir(mode)) nodes.push([path, 'd', mode, id])
      else if (FS.isFile(mode)) {
        if (inputs.has(path)) nodes.push([path, 'i', mode, id, inputs.get(path)])
        else {
          const bytes = FS.readFile(path)
          nodes.push([path, 'f', mode, id, bytes.length])
          blobs.push(bytes)
        }
      } else if (FS.isLink(mode)) nodes.push([path, 'l', mode, id, FS.readlink(path)])
      else if (FS.isChrdev(mode)) nodes.push([path, 'c', mode, id, node.rdev])
      else fail(`cannot checkpoint the special file ${path}`)
    })
    const streams: unknown[][] = []
    FS.streams.forEach((stream, fd) => {
      if (!stream) return
      const { path } = stream
      if (typeof path !== 'string' || !nodes.some(node => node[0] === path)) fail(`descriptor ${fd} is not a saved file`)
      streams.push([fd, path, stream.flags, stream.position, stream.getdents ?? null])
    })
    return { blobs, state: { cwd: FS.cwd(), nextInode: FS.nextInode, nodes, streams } }
  }
  function fsRestore(state, blobs) {
    if (!state) return
    const wanted = new Map(state.nodes.map(node => [node[0], node]))
    const current: [string, { mode: number }][] = []
    walk((path, node) => current.push([path, node]))
    const ignore = FS.ignorePermissions
    FS.ignorePermissions = true
    try {
      for (const [path, node] of current.reverse()) {
        const want = wanted.get(path)
        const type = FS.isDir(node.mode) ? 'd' : FS.isFile(node.mode) ? (inputs.has(path) ? 'i' : 'f')
          : FS.isLink(node.mode) ? 'l' : 'c'
        if (want && (want[1] === type || (want[1] === 'f' && type === 'i'))) continue
        if (type === 'c' || type === 'i') fail(`cannot remove ${path}`)
        if (type === 'd') FS.rmdir(path)
        else FS.unlink(path)
      }
      let blob = 0
      for (const [path, type, mode, id, extra] of state.nodes) {
        const found = FS.analyzePath(path, true)
        if (type === 'd' && !found.exists) FS.mkdir(path, mode & 0o7777)
        else if (type === 'f') {
          FS.writeFile(path, blobs[blob++])
          inputs.delete(path)
        } else if (type === 'i' && (!found.exists || inputs.get(path) !== extra)) fail(`missing input ${path} with digest ${extra}`)
        else if (type === 'l' && (!found.exists || FS.readlink(path) !== extra)) {
          if (found.exists) FS.unlink(path)
          FS.symlink(extra, path)
        } else if (type === 'c' && (!found.exists || found.object.rdev !== extra)) fail(`missing device ${path}`)
        const node = FS.lookupPath(path, { follow: false }).node
        node.mode = mode
        node.id = id
      }
      FS.nextInode = state.nextInode
      FS.chdir(state.cwd)
      const descriptors = new Map(state.streams.map(stream => [stream[0], stream]))
      FS.streams.forEach((stream, fd) => { if (stream && !descriptors.has(fd)) FS.close(stream) })
      for (const [fd, path, flags, position, entries] of state.streams) {
        let stream = FS.streams[fd]
        if (!stream || stream.path !== path || stream.flags !== flags) {
          if (stream) FS.close(stream)
          const opened = FS.open(path, flags & ~(O_CREAT | O_EXCL | O_TRUNC))
          if (opened.fd !== fd) {
            FS.closeStream(opened.fd)
            stream = FS.createStream(opened, fd)
          } else stream = opened
          stream.flags = flags
        }
        stream.position = position
        stream.ungotten = []
        stream.error = false
        stream.getdents = entries
      }
    } finally { FS.ignorePermissions = ignore }
  }

  const globalTypes = {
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
        if (words[i] | words[i + 1] | words[i + 2] | words[i + 3] | words[i + 4] | words[i + 5] | words[i + 6] | words[i + 7]) {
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
  function save(app: unknown = null) {
    idle()
    const values = new Uint8Array(descriptors.length * 8)
    const valueView = new DataView(values.buffer)
    descriptors.forEach(([name, type], index) => valueView[globalTypes[type][1]](index * 8, exports[name].value, true))
    const runs = nonzeroRuns()
    const fs = fsSave()
    const meta = encoder.encode(JSON.stringify({
      build, pages: memory.buffer.byteLength / page, runs, globals: descriptors.length, host,
      fs: fs.state, adapters: Object.fromEntries(adapters.map(adapter => [adapter.name, adapter.save?.(context) ?? null])), app,
    }))
    if (meta.length > maxMeta) fail('checkpoint metadata is too large')
    const pageBytes = runs.reduce((sum, [, count]) => sum + count * page, 0)
    const fileBytes = fs.blobs.reduce((sum, blob) => sum + blob.length, 0)
    const out = new Uint8Array(header.length + 4 + meta.length + values.length + pageBytes + fileBytes)
    let at = 0
    const put = bytes => { out.set(bytes, at); at += bytes.length }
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
  function parse(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < header.length + 4 ||
      !header.every((byte, index) => bytes[index] === byte)) fail('not an Emscripten capture checkpoint')
    const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(header.length, true)
    if (length > maxMeta || header.length + 4 + length > bytes.length) fail('invalid checkpoint metadata')
    let at = header.length + 4
    const meta = JSON.parse(decoder.decode(bytes.subarray(at, at + length)))
    at += length
    const take = size => {
      if (!Number.isSafeInteger(size) || size < 0 || at + size > bytes.length) fail('truncated checkpoint')
      const part = bytes.subarray(at, at + size)
      at += size
      return part
    }
    if (meta?.build !== build) fail('the checkpoint belongs to a different build')
    if (!Number.isSafeInteger(meta.pages) || meta.pages < 1 || meta.pages > 65536 || meta.globals !== descriptors.length ||
      !Array.isArray(meta.runs)) fail('invalid checkpoint memory layout')
    let end = 0
    for (const run of meta.runs) {
      if (!Array.isArray(run) || run.length !== 2 || !Number.isSafeInteger(run[0]) || !Number.isSafeInteger(run[1]) ||
        run[0] < end || run[1] < 1 || run[0] + run[1] > meta.pages) fail('invalid checkpoint memory runs')
      end = run[0] + run[1]
    }
    const values = take(descriptors.length * 8)
    const pages = meta.runs.map(([start, count]) => [start, take(count * page)])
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
        if (node[1] === 'f') blobs.push(take(node[4]))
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
  function restore(bytes, check?) {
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
  function apply(meta, values, pages, blobs) {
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
    descriptors.forEach(([name, type], index) => { exports[name].value = valueView[globalTypes[type][0]](index * 8, true) })
    host = structuredClone(meta.host)
    fsRestore(meta.fs, blobs)
    for (const adapter of adapters) adapter.restore?.(meta.adapters?.[adapter.name] ?? null, context)
    return meta.app
  }

  async function sha256(bytes) {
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
      return shown ? sha256(shown.rgba) : Promise.resolve(null)
    },
    frameImage: () => adapters.map(adapter => adapter.frame?.(context)).find(Boolean) ?? null,
  }
}
