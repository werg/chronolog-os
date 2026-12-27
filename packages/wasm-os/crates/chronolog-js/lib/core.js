// SPDX-License-Identifier: MIT
// What every `node` program starts with: process, console, timers and require. Everything else is
// read and compiled when a program first asks for it, so a short program pays for none of it.
(function (native) {
  'use strict'
  const global = globalThis
  const builtins = new Map()
  const internal = { native }

  /** A module of lib/, by name: evaluated once. */
  function load(name) {
    let module = builtins.get(name)
    if (!module) {
      const run = native.lib(name)
      if (run === undefined) throw new Error('No such built-in module: ' + name)
      module = { exports: {} }
      builtins.set(name, module)
      run(module, module.exports, load, native, internal)
    }
    return module.exports
  }
  internal.load = load

  const process = global.process
  const env = process.env
  const write = (fd, text) => { native.write(fd, text) }
  let directory = null
  process.cwd = () => {
    if (directory === null) {
      const at = native.cwd()
      if (typeof at === 'number') throw Object.assign(new Error('ENOENT: no such file or directory, uv_cwd'), { errno: at, code: 'ENOENT', syscall: 'uv_cwd' })
      directory = at
    }
    return directory
  }
  process.chdir = dir => { load('fs').chdir(dir); directory = null }
  Object.assign(process, { platform: 'linux', arch: 'wasm32', pid: 2, ppid: 1, execPath: '/pkg/node', execArgv: [],
    version: 'v24.0.0', exitCode: undefined, title: 'node' })
  process.versions = { node: '24.0.0', quickjs: '0.18.0' }
  process.umask = mask => native.umask(mask === undefined ? -1 : (typeof mask === 'string' ? parseInt(mask, 8) : mask) & 0o777)
  process.getuid = process.geteuid = () => (/^\d+$/.test(env.UID) ? Number(env.UID) : 65534)
  process.getgid = process.getegid = () => 1000
  process.hrtime = previous => {
    const ns = Math.round(now() * 1e6), at = [Math.floor(ns / 1e9), ns % 1e9]
    if (!previous) return at
    const [s, n] = previous
    return at[1] < n ? [at[0] - s - 1, at[1] - n + 1e9] : [at[0] - s, at[1] - n]
  }
  process.hrtime.bigint = () => BigInt(Math.round(now() * 1e6))
  process.uptime = () => now() / 1000
  process.memoryUsage = () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 })
  process.memoryUsage.rss = () => 0
  process.emitWarning = (warning, options, code) => {
    const type = typeof options === 'string' ? options : options?.type ?? warning?.name ?? 'Warning'
    code = typeof options === 'object' ? options?.code : code
    const error = warning instanceof Error ? warning : Object.assign(new Error(String(warning)), { name: type, ...(code ? { code } : {}) })
    if (type === 'DeprecationWarning' && process.noDeprecation) return
    if (!process.noWarnings) write(2, `(node:2) ${error.code ? `[${error.code}] ` : ''}${error.name === 'Error' ? 'Warning' : error.name}: ${error.message}\n`)
    if (Object.hasOwn(process, '_events')) process.nextTick(() => process.emit('warning', error))
  }
  process.exit = code => {
    if (code !== undefined) process.exitCode = code
    const status = Number(process.exitCode ?? 0)
    if (!exiting) { exiting = true; process.emit?.('exit', status) }
    native.exit(Number(process.exitCode ?? status))
  }

  // process is an EventEmitter from the first time it is listened to.
  for (const method of ['on', 'once', 'off', 'addListener', 'removeListener', 'prependListener', 'removeAllListeners', 'listeners', 'listenerCount']) {
    process[method] = function (...args) {
      upgradeProcess()
      return this[method](...args)
    }
  }
  function upgradeProcess() {
    const { EventEmitter } = load('events')
    Object.setPrototypeOf(process, EventEmitter.prototype)
    Object.defineProperty(process, 'listenerAdded', { configurable: true, value: watch })
    for (const method of ['on', 'once', 'off', 'addListener', 'removeListener', 'prependListener', 'removeAllListeners', 'listeners', 'listenerCount']) delete process[method]
    EventEmitter.call(process)
  }

  // ----- signals: Chronolog hands them to a program where it waits, or between two of its time slices -----
  const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGUSR1: 10, SIGUSR2: 12, SIGTERM: 15, SIGCHLD: 17, SIGCONT: 18, SIGWINCH: 28 }
  let watched = 0
  /** From here on the program takes this signal itself; a `prompt`'s Ctrl-C ends the JavaScript that runs. */
  function watch(name, prompt = false) {
    if (Object.hasOwn(SIGNALS, name)) native.watch(watched |= 1 << SIGNALS[name], prompt)
  }
  /** Hand on the signals that came: to who listens, else they do what they do to any program. */
  function signalled() {
    const came = native.signals()
    for (const [name, number] of Object.entries(SIGNALS)) {
      if (!(came >> number & 1)) continue
      if (number === 28) load('stdio').resized()
      if (number === 2 && internal.interrupted?.()) continue
      if (Object.hasOwn(process, '_events') && process.listenerCount(name)) process.emit(name, name, number)
      else if (number < 17) native.exit(128 + number)
    }
  }

  const lazy = (target, name, get) => Object.defineProperty(target, name, {
    configurable: true, enumerable: false,
    get() { const value = get(); Object.defineProperty(target, name, { configurable: true, writable: true, value }); return value },
    set(value) { Object.defineProperty(target, name, { configurable: true, writable: true, value }) },
  })
  lazy(process, 'stdout', () => load('stdio').stdout)
  lazy(process, 'stderr', () => load('stdio').stderr)
  lazy(process, 'stdin', () => load('stdio').stdin)
  process.argv0 = 'node'
  for (const name of ['release', 'config', 'features', 'allowedNodeEnvironmentFlags', 'cpuUsage', 'threadCpuUsage', 'resourceUsage', 'constrainedMemory', 'availableMemory', 'getgroups', 'getActiveResourcesInfo', 'getBuiltinModule', 'binding', 'dlopen',
    'loadEnvFile', 'kill', 'abort', 'reallyExit', 'setUncaughtExceptionCaptureCallback', 'hasUncaughtExceptionCaptureCallback', 'setSourceMapsEnabled', 'sourceMapsEnabled', 'debugPort', 'moduleLoadList', 'report', 'finalization', 'ref', 'unref']) {
    lazy(process, name, () => load('extras').process[name])
  }

  // ----- console: plain strings are written as they are; anything else is formatted by lib/util -----
  let indent = ''
  const counts = new Map(), timers = new Map()
  const format = args => {
    let text
    if (args.every(a => typeof a === 'number' && !Object.is(a, -0) || typeof a === 'boolean' || a === null || a === undefined)) text = args.map(String).join(' ')
    else if (args.length === 1 && typeof args[0] === 'string') text = args[0]
    else if (args.every(a => typeof a === 'string') && !args[0]?.includes('%')) text = args.join(' ')
    else text = load('inspect').format(...args)
    return (indent ? indent + text.replaceAll('\n', '\n' + indent) : text) + '\n'
  }
  const out = (...args) => write(1, format(args))
  const err = (...args) => write(2, format(args))
  global.console = {
    log: out, info: out, debug: out, error: err, warn: err,
    trace(...args) {
      const stack = new Error().stack.split('\n').slice(1).join('\n')
      write(2, 'Trace' + (args.length ? ': ' + format(args) : '\n') + stack)
    },
    assert(value, ...args) { if (!value) err(args.length ? 'Assertion failed: ' + load('inspect').format(...args) : 'Assertion failed') },
    dir(value, options) { write(1, load('inspect').inspect(value, options) + '\n') },
    dirxml: out,
    group(...args) { if (args.length) out(...args); indent += '  ' },
    groupCollapsed(...args) { global.console.group(...args) },
    groupEnd() { indent = indent.slice(2) },
    table(data, columns) { write(1, load('table').table(data, columns)) },
    count(label = 'default') { counts.set(label, (counts.get(label) ?? 0) + 1); out(`${label}: ${counts.get(label)}`) },
    countReset(label = 'default') { counts.delete(label) },
    time(label = 'default') { timers.set(label, now()) },
    timeEnd(label = 'default') { global.console.timeLog(label); timers.delete(label) },
    timeLog(label = 'default', ...args) {
      if (!timers.has(label)) return process.emitWarning(`No such label '${label}' for console.timeLog()`)
      const ms = now() - timers.get(label)
      out(`${label}: ${ms < 1000 ? ms.toFixed(3) + 'ms' : (ms / 1000).toFixed(3) + 's'}`, ...args)
    },
  }

  // ----- the event loop: nextTick, then timers, input and immediates, as Node runs them -----
  const ticks = []
  let tickAt = 0
  process.nextTick = (fn, ...args) => {
    if (typeof fn !== 'function') throw new TypeError('The "callback" argument must be of type function')
    ticks.push([fn, args, native.context()])
  }
  const queue = [] // timers and immediates, kept in the order they were made
  let skew = 0, sequence = 0, phase = 2, batch = [], exiting = false
  /** Milliseconds since the start. The date isn't looked at for it: a start that looks at nothing is the same for everybody. */
  const now = () => native.monotonic() + skew
  class Handle {
    constructor(fn, args, delay, repeat) {
      if (typeof fn !== 'function') throw new TypeError('The "callback" argument must be of type function')
      this._fn = fn; this._args = args; this._delay = delay; this._repeat = repeat
      this._context = native.context(); this._ref = true; this._done = false; this._id = ++sequence; this._order = this._id
      this._due = delay === null ? 0 : now() + delay
      queue.push(this)
    }
    ref() { this._ref = true; return this }
    unref() { this._ref = false; return this }
    hasRef() { return this._ref }
    refresh() { if (this._delay !== null) this._due = now() + this._delay; return this }
    close() { this._done = true; return this }
    [Symbol.toPrimitive]() { return this._id }
    [Symbol.for('nodejs.util.inspect.custom')]() {
      return this._delay === null ? `Immediate { _destroyed: ${this._done} }`
        : `Timeout { _idleTimeout: ${this._delay}, _repeat: ${this._repeat ? this._delay : null}, _destroyed: ${this._done} }`
    }
  }
  class Timeout extends Handle {}
  class Immediate extends Handle {}
  const delayOf = ms => (ms >= 1 && ms <= 2147483647 ? Math.trunc(ms) : 1)
  global.setTimeout = (fn, ms, ...args) => new Timeout(fn, args, delayOf(Number(ms)), false)
  global.setInterval = (fn, ms, ...args) => new Timeout(fn, args, delayOf(Number(ms)), true)
  global.setImmediate = (fn, ...args) => new Immediate(fn, args, null, false)
  for (const [fn, kind] of [[global.setTimeout, 'setTimeout'], [global.setImmediate, 'setImmediate']]) {
    Object.defineProperty(fn, Symbol.for('nodejs.util.promisify.custom'), { configurable: true, get: () => load('timers').promises[kind] })
  }
  const clear = handle => {
    if (handle instanceof Handle) handle._done = true
    else if (handle != null) for (const h of queue) if (h._id === Number(handle)) h._done = true
  }
  global.clearTimeout = global.clearInterval = global.clearImmediate = clear
  global.queueMicrotask = fn => { Promise.resolve().then(fn).catch(error => { setImmediate(() => { throw error }) }) }

  function fire(handle) {
    if (handle._done) return false
    if (!handle._repeat) handle._done = true
    native.context(handle._context)
    handle._fn.apply(handle, handle._args)
    if (handle._repeat && !handle._done) {
      handle._due = now() + handle._delay
      handle._order = ++sequence
      queue.push(handle)
    }
    return true
  }
  function take(kind, due) {
    const taken = []
    for (let i = 0; i < queue.length;) {
      const h = queue[i]
      if (h._done) queue.splice(i, 1)
      else if (h instanceof kind && (kind === Immediate || h._due <= due)) taken.push(...queue.splice(i, 1))
      else i++
    }
    return taken
  }
  /** One callback of the loop; false when nothing keeps the program going. */
  function step() {
    native.context(undefined)
    for (;;) {
      while (batch.length) {
        const next = batch.shift()
        if (typeof next === 'function') { next(); return true }
        if (fire(next)) return true
      }
      for (let tries = 0; tries < 3 && !batch.length; tries++) {
        phase = (phase + 1) % 3
        if (phase === 0) batch = take(Timeout, now()).sort((a, b) => a._due - b._due || a._order - b._order)
        else if (phase === 1) {
          if (watched) signalled()
          batch = internal.poll?.() ?? []
        }
        else batch = take(Immediate)
      }
      if (batch.length || internal.reads?.()) continue
      let due = Infinity
      for (const h of queue) if (!h._done && h._ref && h instanceof Timeout) due = Math.min(due, h._due)
      if (due === Infinity) return false
      // Sleep until the earliest timer; where the clock does not move by itself, count it as moved.
      for (const h of queue) if (!h._done && h instanceof Timeout) due = Math.min(due, h._due)
      if (native.sleep(due - now())) { signalled(); return true }
      if (now() < due) skew += due - now()
    }
  }

  // ----- errors nobody caught -----
  const unhandled = new Map()
  function uncaught(error, origin = 'uncaughtException') {
    if (process._capture) return void process._capture(error)
    if (Object.hasOwn(process, '_events') && process.listenerCount('uncaughtExceptionMonitor')) process.emit('uncaughtExceptionMonitor', error, origin)
    if (process.listenerCount !== undefined && Object.hasOwn(process, '_events') && process.listenerCount(origin === 'unhandledRejection' ? origin : 'uncaughtException')) {
      if (origin === 'unhandledRejection') process.emit(origin, error)
      else process.emit('uncaughtException', error, origin)
      return
    }
    let text
    try { text = load('inspect').inspect(error) } catch { text = String(error) }
    if (!(error instanceof Error)) text = 'Uncaught ' + text
    write(2, text + '\n')
    native.exit(1)
  }

  // ----- programs -----
  let main = null
  function finish() {
    if (main) {
      const state = native.promise(main)
      if (state && state[0] === 0) {
        write(2, 'Warning: Detected unsettled top-level await\n')
        return 13
      }
    }
    return Number(process.exitCode ?? 0)
  }

  for (const [name, from] of [['Buffer', 'buffer'], ['Blob', 'buffer'], ['URL', 'url'], ['URLSearchParams', 'url'], ['structuredClone', 'clone'],
    ['File', 'buffer'], ['atob', 'buffer'], ['btoa', 'buffer'], ['crypto', 'crypto'], ['fetch', 'http'], ['AbortController', 'abort'], ['AbortSignal', 'abort'],
    ['EventTarget', 'abort'], ['Event', 'abort'], ['performance', 'perf'], ['DOMException', 'abort'], ['CustomEvent', 'abort'], ['MessageChannel', 'worker_threads'], ['MessagePort', 'worker_threads'], ['MessageEvent', 'worker_threads'],
    ['BroadcastChannel', 'worker_threads'], ['Headers', 'http'], ['FormData', 'http'], ['Request', 'http'], ['Response', 'http'],
    ...['ReadableStream', 'WritableStream', 'TransformStream', 'ByteLengthQueuingStrategy', 'CountQueuingStrategy', 'TextDecoderStream', 'TextEncoderStream', 'CompressionStream', 'DecompressionStream',
      'ReadableStreamDefaultReader', 'WritableStreamDefaultWriter', 'ReadableStreamDefaultController', 'TransformStreamDefaultController', 'WritableStreamDefaultController'].map(name => [name, 'webstreams']), ['fs', 'fs'], ['path', 'path']]) {
    lazy(global, name, () => (name === 'fetch' || name === 'fs' || name === 'path' || name === 'crypto' || name === 'performance'
      ? load(from)[name] ?? load(from)
      : load(from)[name]))
  }
  lazy(global, 'WebAssembly', () => load('webassembly'))
  global.TextEncoder = class TextEncoder {
    get encoding() { return 'utf-8' }
    encode(value = '') { return new Uint8Array(native.encode(String(value))) }
    encodeInto(text, target) {
      let read = 0, written = 0
      for (const c of String(text)) {
        const bytes = new Uint8Array(native.encode(c))
        if (written + bytes.length > target.length) break
        target.set(bytes, written)
        written += bytes.length
        read += c.length
      }
      return { read, written }
    }
  }
  const LABELS = { 'utf-8': 'utf-8', utf8: 'utf-8', 'unicode-1-1-utf-8': 'utf-8', 'utf-16le': 'utf-16le', 'utf-16': 'utf-16le', 'utf-16be': 'utf-16be', latin1: 'windows-1252', 'iso-8859-1': 'windows-1252', ascii: 'windows-1252', 'us-ascii': 'windows-1252', 'windows-1252': 'windows-1252' }
  global.TextDecoder = class TextDecoder {
    #left = null
    #seen = false
    constructor(encoding = 'utf-8', { fatal = false, ignoreBOM = false } = {}) {
      this.encoding = LABELS[String(encoding).trim().toLowerCase()]
      if (!this.encoding) throw Object.assign(new RangeError(`The "${encoding}" encoding is not supported`), { code: 'ERR_ENCODING_NOT_SUPPORTED' })
      this.fatal = fatal
      this.ignoreBOM = ignoreBOM
    }
    decode(input, { stream = false } = {}) {
      let bytes = input === undefined ? new Uint8Array(0) : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input)
      if (this.#left) { const all = new Uint8Array(this.#left.length + bytes.length); all.set(this.#left); all.set(bytes, this.#left.length); bytes = all; this.#left = null }
      if (stream) {
        // A character cut in two waits for the rest of it
        let keep = 0
        if (this.encoding === 'utf-8') {
          for (let back = 1; back <= Math.min(3, bytes.length); back++) {
            const b = bytes[bytes.length - back]
            if ((b & 0xc0) === 0x80) continue
            if (b >= 0xc2 && (b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2) > back) keep = back
            break
          }
        } else if (this.encoding.startsWith('utf-16')) keep = bytes.length & 1
        if (keep) { this.#left = bytes.slice(-keep); bytes = bytes.subarray(0, bytes.length - keep) }
      }
      let text
      if (this.encoding === 'utf-8') {
        text = native.decode(bytes)
        if (this.fatal && text.includes('\ufffd')) {
          const back = new Uint8Array(native.encode(text))
          if (back.length !== bytes.length || back.some((b, i) => b !== bytes[i])) throw Object.assign(new TypeError('The encoded data was not valid for encoding utf-8'), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' })
        }
      } else if (this.encoding === 'windows-1252') text = load('buffer').Buffer.from(bytes).toString('latin1').replace(/[\x80-\x9f]/g, c => '\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178'[c.charCodeAt(0) - 128])
      else {
        const pairs = load('buffer').Buffer.from(bytes)
        if (this.encoding === 'utf-16be') pairs.swap16()
        text = pairs.toString('utf16le').toWellFormed()
      }
      if (!this.#seen && text.length) { this.#seen = true; if (!this.ignoreBOM && text.charCodeAt(0) === 0xfeff) text = text.slice(1) }
      if (!stream) this.#seen = false
      return text
    }
  }
  global.global = global
  if (global.chronolog) Object.defineProperty(global.chronolog, 'jit', { configurable: true, enumerable: true, get: () => load('jit') })
  /** How long until a timer or an immediate wants to run. */
  const idle = () => queue.reduce((ms, h) => (h._done ? ms : Math.min(ms, h instanceof Timeout ? Math.max(0, h._due - now()) : 0)), Infinity)
  Object.assign(internal, { now, idle, watch, signalled, uncaught, setMain: promise => { main = promise } })

  return {
    main: args => load('main').main(args),
    resolve: (base, name) => load('modules').resolveImport(base, name),
    load: name => load('modules').moduleSource(name),
    jitCompile: (fn, argHints, general) => load('jit').compileBytecode(fn, argHints, general),
    jitCompileOsr: (fn, targetPc, general) => load('jit').compileOsr(fn, targetPc, general),
    ticks() {
      for (let i = 0; i < ticks.length; i++) {
        const [fn, args, context] = ticks[i]
        native.context(context)
        fn(...args)
        tickAt = i + 1
      }
      ticks.length = tickAt = 0
      native.context(undefined)
    },
    pending() {
      if (ticks.length) return true
      if (unhandled.size) {
        const [[promise, reason]] = unhandled
        unhandled.delete(promise)
        uncaught(reason, 'unhandledRejection')
        return true
      }
      return false
    },
    step() {
      if (step()) return true
      if (exiting) return false
      process.emit?.('beforeExit', Number(process.exitCode ?? 0))
      if (queue.some(h => !h._done && h._ref) || ticks.length || internal.reads?.()) return true
      exiting = true
      process.emit?.('exit', Number(process.exitCode ?? 0))
      return false
    },
    finish,
    uncaught(error) {
      // A callback that threw leaves the rest of its queue to run.
      if (tickAt || ticks.length) { ticks.splice(0, tickAt + 1); tickAt = 0 }
      uncaught(error)
    },
    rejection(promise, reason, handled) {
      if (handled) unhandled.delete(promise)
      else unhandled.set(promise, reason)
    },
  }
})
