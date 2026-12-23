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
  isNativeError: v => v instanceof Error, isSharedArrayBuffer: v => tag(v) === 'SharedArrayBuffer', isDataView: v => tag(v) === 'DataView', isProxy: () => false, isExternal: () => false, isModuleNamespaceObject: v => tag(v) === 'Module',
  isArgumentsObject: v => tag(v) === 'Arguments', isGeneratorObject: v => tag(v) === 'Generator', isMapIterator: v => tag(v) === 'Map Iterator', isSetIterator: v => tag(v) === 'Set Iterator', isWeakRef: v => tag(v) === 'WeakRef',
  isSymbolObject: v => typeof v === 'object' && tag(v) === 'Symbol', isNumberObject: v => typeof v === 'object' && tag(v) === 'Number', isStringObject: v => typeof v === 'object' && tag(v) === 'String', isBooleanObject: v => typeof v === 'object' && tag(v) === 'Boolean', isBigIntObject: v => typeof v === 'object' && tag(v) === 'BigInt',
  isKeyObject: v => v instanceof load('crypto').KeyObject, isCryptoKey: () => false, isEventTarget: v => v instanceof load('abort').EventTarget,
  ...Object.fromEntries(['Uint8Clamped', 'Uint16', 'Uint32', 'Int8', 'Int16', 'Int32', 'Float32', 'Float64', 'BigInt64', 'BigUint64'].map(kind => [`is${kind}Array`, v => tag(v) === kind + 'Array'])), isBoxedPrimitive: v => typeof v === 'object' && v !== null && /^(Number|String|Boolean|Symbol|BigInt)$/.test(tag(v)),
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
inspect.colors ??= Object.fromEntries(Object.entries({ reset: [0, 0], bold: [1, 22], dim: [2, 22], italic: [3, 23], underline: [4, 24], blink: [5, 25], inverse: [7, 27], hidden: [8, 28], strikethrough: [9, 29], doubleunderline: [21, 24],
  black: [30, 39], red: [31, 39], green: [32, 39], yellow: [33, 39], blue: [34, 39], magenta: [35, 39], cyan: [36, 39], white: [37, 39], bgBlack: [40, 49], bgRed: [41, 49], bgGreen: [42, 49], bgYellow: [43, 49], bgBlue: [44, 49], bgMagenta: [45, 49],
  bgCyan: [46, 49], bgWhite: [47, 49], framed: [51, 54], overlined: [53, 55], gray: [90, 39], grey: [90, 39], redBright: [91, 39], greenBright: [92, 39], yellowBright: [93, 39], blueBright: [94, 39], magentaBright: [95, 39], cyanBright: [96, 39],
  whiteBright: [97, 39], bgGray: [100, 49], bgRedBright: [101, 49], bgGreenBright: [102, 49], bgYellowBright: [103, 49], bgBlueBright: [104, 49], bgMagentaBright: [105, 49], bgCyanBright: [106, 49], bgWhiteBright: [107, 49] }))
inspect.styles ??= { special: 'cyan', number: 'yellow', bigint: 'yellow', boolean: 'yellow', undefined: 'grey', null: 'bold', string: 'green', symbol: 'green', date: 'magenta', regexp: 'red', module: 'underline' }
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
  styleText(style, text, { validateStream = true, stream = process.stdout } = {}) {
    const styles = [style].flat()
    for (const name of styles) if (!inspect.colors[name]) throw Object.assign(new TypeError(`The argument 'format' must be one of: ${Object.keys(inspect.colors).map(c => `'${c}'`).join(', ')}. Received '${name}'`), { code: 'ERR_INVALID_ARG_VALUE' })
    if (validateStream && !stream?.isTTY) return text
    return styles.reduceRight((out, name) => { const [on, off] = inspect.colors[name]; return `\x1b[${on}m${out}\x1b[${off}m` }, text)
  },
  stripVTControlCharacters: s => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''),
  debuglog(set) {
    const wanted = (process.env.NODE_DEBUG ?? '').split(',').some(name => new RegExp('^' + name.trim().replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replaceAll('*', '.*') + '$', 'i').test(set) && name.trim())
    return Object.assign(wanted ? (...args) => { native.write(2, `${String(set).toUpperCase()} ${process.pid}: ${format(...args)}\n`) } : () => {}, { enabled: wanted })
  },
  getSystemErrorName: number => Object.entries(load('os').constants.errno).find(([, n]) => n === -number)?.[0],
  getSystemErrorMap: () => new Map(Object.entries(load('os').constants.errno).map(([name, n]) => [-n, [name, name]])),
  getSystemErrorMessage: number => exports.getSystemErrorName(number),
  aborted: signal => signal.aborted ? Promise.resolve() : new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
  transferableAbortSignal: signal => signal, transferableAbortController: () => new AbortController(), getCallSites: () => [], setTraceSigInt() {},
  convertProcessSignalToExitCode: name => 128 + load('os').constants.signals[name],
  parseEnv(text) {
    const out = {}
    for (const [, key, double, single, back, bare] of text.replace(/\r\n?/g, '\n').matchAll(/^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([^\n]*))/gm)) out[key] = double !== undefined ? double.replaceAll('\\n', '\n') : single ?? back ?? (bare ?? '').replace(/#.*$/, '').trim()
    return out
  },
  MIMEType: class MIMEType {
    constructor(text) {
      const [, type, subtype, rest] = /^\s*([^/\s;]+)\/([^;\s]+)\s*(;.*)?$/s.exec(text) ?? []
      if (!type) throw Object.assign(new TypeError(`The MIME syntax for a type in "${text}" is invalid`), { code: 'ERR_INVALID_MIME_SYNTAX' })
      this.type = type.toLowerCase(); this.subtype = subtype.toLowerCase(); this.params = new Map()
      for (const [, key, quoted, bare] of (rest ?? '').matchAll(/;\s*([^=;\s]+)=(?:"((?:[^"\\]|\\.)*)"|([^;]*))/g)) if (!this.params.has(key.toLowerCase())) this.params.set(key.toLowerCase(), quoted?.replace(/\\(.)/g, '$1') ?? bare.trim())
    }
    get essence() { return `${this.type}/${this.subtype}` }
    toString() { return [this.essence, ...[...this.params].map(([k, v]) => `${k}=${/^[\w!#$%&'*+.^`|~-]+$/.test(v) ? v : JSON.stringify(v)}`)].join(';') }
    toJSON() { return String(this) }
  },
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
exports.debug = exports.debuglog
exports._extend = (target, more) => Object.assign(target, more)
