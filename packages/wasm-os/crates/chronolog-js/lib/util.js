// SPDX-License-Identifier: MIT
// node:util.
const { inspect, format } = load('inspect')
const equal = load('equal')
const tag = v => Object.prototype.toString.call(v).slice(8, -1)
const types = {
  isDate: v => tag(v) === 'Date', isRegExp: v => tag(v) === 'RegExp', isMap: v => tag(v) === 'Map', isSet: v => tag(v) === 'Set',
  isWeakMap: v => tag(v) === 'WeakMap', isWeakSet: v => tag(v) === 'WeakSet', isPromise: v => v instanceof Promise,
  isTypedArray: v => ArrayBuffer.isView(v) && tag(v) !== 'DataView', isUint8Array: v => tag(v) === 'Uint8Array', isArrayBuffer: v => tag(v) === 'ArrayBuffer',
  isAnyArrayBuffer: v => tag(v) === 'ArrayBuffer' || tag(v) === 'SharedArrayBuffer', isArrayBufferView: v => ArrayBuffer.isView(v),
  isAsyncFunction: v => tag(v) === 'AsyncFunction' || tag(v) === 'AsyncGeneratorFunction', isGeneratorFunction: v => tag(v).endsWith('GeneratorFunction'),
  isNativeError: v => v instanceof Error, isBoxedPrimitive: v => typeof v === 'object' && v !== null && /^(Number|String|Boolean|Symbol|BigInt)$/.test(tag(v)),
}
const promisified = Symbol.for('nodejs.util.promisify.custom')
function promisify(fn) {
  if (typeof fn !== 'function') throw Object.assign(new TypeError('The "original" argument must be of type function'), { code: 'ERR_INVALID_ARG_TYPE' })
  if (fn[promisified]) return fn[promisified]
  return Object.defineProperties(function (...args) {
    return new Promise((resolve, reject) => {
      fn.call(this, ...args, (error, value) => error ? reject(error) : resolve(value))
    })
  }, { name: { value: fn.name, configurable: true } })
}
promisify.custom = promisified
const warned = new Set()
Object.assign(exports, {
  inspect, format, promisify, types,
  formatWithOptions: (options, ...args) => format(...args),
  callbackify: fn => (...args) => { const done = args.pop(); fn(...args).then(v => process.nextTick(done, null, v), e => process.nextTick(done, e)) },
  deprecate: (fn, message, code) => function (...args) {
    if (!warned.has(code ?? message)) { warned.add(code ?? message); process.emitWarning(message) }
    return fn.apply(this, args)
  },
  inherits(ctor, parent) {
    Object.defineProperty(ctor, 'super_', { value: parent, writable: true, configurable: true })
    Object.setPrototypeOf(ctor.prototype, parent.prototype)
  },
  isDeepStrictEqual: (a, b) => equal.deep(a, b, true),
  isArray: Array.isArray, isError: v => v instanceof Error, isFunction: v => typeof v === 'function', isString: v => typeof v === 'string',
  isNumber: v => typeof v === 'number', isBoolean: v => typeof v === 'boolean', isUndefined: v => v === undefined, isNull: v => v === null,
  isObject: v => v !== null && typeof v === 'object', isPrimitive: v => v === null || typeof v !== 'object' && typeof v !== 'function',
  toUSVString: s => s.toWellFormed(),
  styleText: (style, text) => text,
  stripVTControlCharacters: s => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''),
  debuglog: () => Object.assign(() => {}, { enabled: false }),
  TextEncoder: globalThis.TextEncoder, TextDecoder: globalThis.TextDecoder,
  parseArgs(config = {}) {
    const { args = process.argv.slice(2), options = {}, strict = true, allowPositionals = !strict } = config
    const values = Object.create(null), positionals = []
    const fail = (code, message) => { throw Object.assign(new TypeError(message), { code }) }
    const set = (name, value) => { if (options[name]?.multiple) (values[name] ??= []).push(value); else values[name] = value }
    const byShort = short => Object.keys(options).find(name => options[name].short === short) ?? short
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (arg === '--') {
        if (args.length > i + 1 && !allowPositionals) fail('ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL', `Unexpected argument '${args[i + 1]}'. This command does not take positional arguments`)
        positionals.push(...args.slice(i + 1))
        break
      }
      let name, inline
      if (arg.startsWith('--')) [, name, inline] = /^--([^=]*)(?:=([\s\S]*))?$/.exec(arg)
      else if (arg.startsWith('-') && arg.length > 1) {
        name = byShort(arg[1])
        if (arg.length > 2) {
          if (options[name]?.type === 'string') inline = arg.slice(2)
          else { args.splice(i + 1, 0, ...[...arg.slice(2)].map(c => '-' + c)) }
        }
      } else {
        if (!allowPositionals) fail('ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL', `Unexpected argument '${arg}'. This command does not take positional arguments`)
        positionals.push(arg)
        continue
      }
      const option = options[name]
      if (!option && strict) fail('ERR_PARSE_ARGS_UNKNOWN_OPTION', `Unknown option '${arg.startsWith('--') ? '--' + name : '-' + name}'`)
      if (option?.type === 'string' || !option && inline !== undefined) {
        const value = inline ?? args[++i]
        if (value === undefined && strict) fail('ERR_PARSE_ARGS_INVALID_OPTION_VALUE', `Option '--${name} <value>' argument missing`)
        set(name, value)
      } else {
        if (inline !== undefined && strict) fail('ERR_PARSE_ARGS_INVALID_OPTION_VALUE', `Option '--${name}' does not take an argument`)
        set(name, true)
      }
    }
    for (const [name, option] of Object.entries(options)) if (option.default !== undefined && values[name] === undefined) values[name] = option.default
    return { values, positionals }
  },
})
