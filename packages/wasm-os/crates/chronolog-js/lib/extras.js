// SPDX-License-Identifier: MIT
// What of `process` few programs ask for, and node:v8 and node:console.
const coded = (code, message, Type = Error) => Object.assign(new Type(message), { code })
const { signals } = load('os').constants
const usage = () => { const user = Math.round(globalThis.performance.now() * 1000); return { user, system: 0 } }
exports.process = {
  release: { name: 'node', lts: 'Krypton' },
  config: { target_defaults: {}, variables: { napi_build_version: '10' } },
  features: { inspector: false, debug: false, uv: true, ipv6: true, tls_alpn: false, tls_sni: false, tls_ocsp: false, tls: false, cached_builtins: true, require_module: true, typescript: false },
  allowedNodeEnvironmentFlags: new Set(),
  cpuUsage: before => { const now = usage(); return before ? { user: now.user - before.user, system: 0 } : now },
  threadCpuUsage: () => usage(),
  resourceUsage: () => ({ userCPUTime: usage().user, systemCPUTime: 0, maxRSS: 0, sharedMemorySize: 0, unsharedDataSize: 0, unsharedStackSize: 0, minorPageFault: 0, majorPageFault: 0, swappedOut: 0, fsRead: 0, fsWrite: 0, ipcSent: 0, ipcReceived: 0, signalsCount: 0, voluntaryContextSwitches: 0, involuntaryContextSwitches: 0 }),
  constrainedMemory: () => 232 * 1024 * 1024, availableMemory: () => 232 * 1024 * 1024,
  getgroups: () => [process.getgid()], getActiveResourcesInfo: () => [],
  getBuiltinModule: name => { const { builtinName, BUILTINS } = load('modules'); const found = builtinName(name); return found ? BUILTINS[found]() : undefined },
  binding: name => { throw coded('ERR_INVALID_MODULE', `No such module: ${name}`) },
  dlopen: () => { throw coded('ERR_DLOPEN_FAILED', 'This sandbox cannot load native add-ons (.node files): use the package\'s WebAssembly or JavaScript build') },
  loadEnvFile(file = '.env') { for (const [key, value] of Object.entries(load('util').parseEnv(load('fs').readFileSync(file, 'utf8')))) process.env[key] ??= value },
  kill(pid, signal = 'SIGTERM') {
    const number = typeof signal === 'number' ? signal : signals[signal]
    if (number === undefined) throw coded('ERR_UNKNOWN_SIGNAL', `Unknown signal: ${signal}`, TypeError)
    if (Number(pid) !== process.pid) throw Object.assign(coded('ESRCH', 'kill ESRCH'), { errno: -3, syscall: 'kill' })
    if (!number) return true
    const name = typeof signal === 'string' ? signal : Object.keys(signals).find(key => signals[key] === signal)
    if (process.listenerCount(name)) setImmediate(() => process.emit(name, name, number)); else native.exit(128 + number)
    return true
  },
  abort() { native.write(2, 'Aborted\n'); native.exit(134) },
  reallyExit: code => native.exit(Number(code ?? 0)),
  setUncaughtExceptionCaptureCallback(fn) { process._capture = fn }, hasUncaughtExceptionCaptureCallback: () => Boolean(process._capture),
  setSourceMapsEnabled() {}, sourceMapsEnabled: false, debugPort: 9229, moduleLoadList: [], report: { getReport: () => ({}), writeReport: () => '', directory: '', filename: '' },
  finalization: { register() {}, registerBeforeExit() {}, unregister() {} }, ref(handle) { handle?.ref?.() }, unref(handle) { handle?.unref?.() },
}

// v8.serialize: this runtime's own form, read back by its deserialize and nothing else.
function pack(value) {
  const seen = new Map()
  const { Buffer } = load('buffer')
  const walk = v => {
    if (v === undefined) return ['u']
    if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0) ? v : ['n', Object.is(v, -0) ? '-0' : String(v)]
    if (typeof v === 'bigint') return ['b', String(v)]
    if (v === null || typeof v !== 'object' && typeof v !== 'function' && typeof v !== 'symbol') return v
    if (typeof v !== 'object') throw Object.assign(new Error(`${String(v)} could not be cloned.`), { name: 'DataCloneError', code: 25 })
    if (seen.has(v)) return ['r', seen.get(v)]
    seen.set(v, seen.size)
    const type = Object.prototype.toString.call(v).slice(8, -1)
    if (Array.isArray(v)) return ['a', v.length, Object.keys(v).map(key => [key, walk(v[key])])]
    if (type === 'Date') return ['d', v.getTime()]
    if (type === 'RegExp') return ['x', v.source, v.flags]
    if (type === 'Map') return ['m', [...v].map(([key, item]) => [walk(key), walk(item)])]
    if (type === 'Set') return ['s', [...v].map(walk)]
    if (type === 'Error') return ['e', v.name, v.message, String(v.stack)]
    if (ArrayBuffer.isView(v)) return ['t', Buffer.isBuffer(v) ? 'Buffer' : type, Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64')]
    if (type === 'ArrayBuffer') return ['t', type, Buffer.from(v).toString('base64')]
    return ['o', Object.keys(v).map(key => [key, walk(v[key])])]
  }
  return JSON.stringify(walk(value))
}
function unpack(text) {
  const { Buffer } = load('buffer')
  const seen = []
  const walk = v => {
    if (!Array.isArray(v)) return v
    const [kind, a, b, c] = v
    const keep = made => { seen.push(made); return made }
    switch (kind) {
      case 'u': return undefined
      case 'n': return Number(a)
      case 'b': return BigInt(a)
      case 'r': return seen[a]
      case 'a': { const out = keep(new Array(a)); for (const [key, item] of b) out[key] = walk(item); return out }
      case 'd': return keep(new Date(a))
      case 'x': return keep(new RegExp(a, b))
      case 'm': { const out = keep(new Map()); for (const [key, item] of a) out.set(walk(key), walk(item)); return out }
      case 's': { const out = keep(new Set()); for (const item of a) out.add(walk(item)); return out }
      case 'e': return keep(Object.assign(new ({ EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError }[a] ?? Error)(b), { stack: c }))
      case 't': { const bytes = Buffer.from(b, 'base64'); if (a === 'Buffer') return keep(bytes); const own = Uint8Array.from(bytes).buffer; return keep(a === 'ArrayBuffer' ? own : new globalThis[a](own)) }
      default: { const out = keep({}); for (const [key, item] of a) out[key] = walk(item); return out }
    }
  }
  return walk(JSON.parse(text))
}
const heap = { total_heap_size: 0, total_heap_size_executable: 0, total_physical_size: 0, total_available_size: 232 * 1024 * 1024, used_heap_size: 0, heap_size_limit: 232 * 1024 * 1024, malloced_memory: 0, peak_malloced_memory: 0, does_zap_garbage: 0, number_of_native_contexts: 1, number_of_detached_contexts: 0, total_global_handles_size: 0, used_global_handles_size: 0, external_memory: 0 }
exports.v8 = {
  startupSnapshot: { isBuildingSnapshot: () => false, addSerializeCallback() {}, addDeserializeCallback() {}, setDeserializeMainFunction() {} }, setFlagsFromString() {}, cachedDataVersionTag: () => 0,
  serialize: value => load('buffer').Buffer.from(pack(value)), deserialize: bytes => unpack(load('buffer').Buffer.from(bytes).toString()),
  getHeapStatistics: () => ({ ...heap }), getHeapSpaceStatistics: () => [], getHeapCodeStatistics: () => ({}), takeCoverage() {}, stopCoverage() {}, setHeapSnapshotNearHeapLimit() {},
  promiseHooks: { createHook: () => () => {}, onInit: () => () => {}, onBefore: () => () => {}, onAfter: () => () => {}, onSettled: () => () => {} },
}

class Console {
  constructor(options, stderr) {
    const { stdout, stderr: errors = stdout, inspectOptions } = options?.stdout ? options : { stdout: options, stderr }
    if (typeof stdout?.write !== 'function') throw coded('ERR_CONSOLE_WRITABLE_STREAM', 'Console expects a writable stream instance for stdout', TypeError)
    let indent = ''
    const counts = new Map(), timers = new Map()
    const { format, inspect } = load('inspect')
    const to = stream => (...args) => { const text = format(...args); stream.write((indent ? indent + text.replaceAll('\n', '\n' + indent) : text) + '\n') }
    const out = to(stdout), err = to(errors ?? stdout)
    Object.assign(this, { log: out, info: out, debug: out, dirxml: out, error: err, warn: err, trace: (...args) => err('Trace' + (args.length ? ': ' + format(...args) : '')),
      assert(value, ...args) { if (!value) err(args.length ? 'Assertion failed: ' + format(...args) : 'Assertion failed') }, dir: (value, more) => out(inspect(value, { ...inspectOptions, ...more })),
      group(...args) { if (args.length) out(...args); indent += '  ' }, groupEnd() { indent = indent.slice(2) }, table: (data, columns) => stdout.write(load('table').table(data, columns)),
      count(label = 'default') { counts.set(label, (counts.get(label) ?? 0) + 1); out(`${label}: ${counts.get(label)}`) }, countReset(label = 'default') { counts.delete(label) },
      time(label = 'default') { timers.set(label, internal.now()) }, timeLog(label = 'default', ...args) { out(`${label}: ${(internal.now() - timers.get(label)).toFixed(3)}ms`, ...args) }, timeEnd(label = 'default') { this.timeLog(label); timers.delete(label) } })
    this.groupCollapsed = this.group
  }
}
exports.Console = Console
exports.console = Object.assign(globalThis.console, { Console })
