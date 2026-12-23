// SPDX-License-Identifier: MIT
// node:vm. A context is a second set of built-ins of the engine. Its global object shows the
// sandbox's properties, and what a script adds to it is on the sandbox when the script returns.
const contexts = new WeakMap()
const invalid = (name, type) => Object.assign(new TypeError(`The "${name}" argument must be ${type}`), { code: 'ERR_INVALID_ARG_TYPE' })
const nameIn = (options, fallback) => (typeof options === 'string' ? options : options?.filename) ?? fallback
const constants = Object.freeze({ __proto__: null, USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('vm_dynamic_import_main_context_default'), DONT_CONTEXTIFY: Symbol('vm_context_no_contextify') })

function createContext(sandbox = {}) {
  if (sandbox === constants.DONT_CONTEXTIFY) sandbox = {}
  if (sandbox === null || typeof sandbox !== 'object' && typeof sandbox !== 'function') throw invalid('contextObject', 'an object')
  if (contexts.has(sandbox)) return sandbox
  const [id, global] = native.realm()
  contexts.set(sandbox, { id, global, builtin: new Set(Reflect.ownKeys(global)) })
  return sandbox
}
const isContext = value => {
  if (value === null || typeof value !== 'object') throw invalid('object', 'of type object')
  return contexts.has(value)
}
/** The sandbox's properties become the global's: read and written through, so both sides see a change. */
function show(sandbox, { global }) {
  for (const key of Reflect.ownKeys(sandbox)) {
    const now = Object.getOwnPropertyDescriptor(global, key)
    if (now && !now.configurable || now?.get?.of === sandbox) continue
    const get = () => sandbox[key]
    get.of = sandbox
    Object.defineProperty(global, key, { configurable: true, enumerable: true, get, set(value) { sandbox[key] = value } })
  }
}
function collect(sandbox, { global, builtin }) {
  for (const key of Reflect.ownKeys(global)) {
    const at = Object.getOwnPropertyDescriptor(global, key)
    if (at.get) { if (at.get.of === sandbox && !(key in sandbox)) delete global[key]; continue }
    if (!builtin.has(key)) sandbox[key] = at.value
  }
}
function runInContext(code, sandbox, options) {
  const context = contexts.get(sandbox)
  if (!context) throw invalid('contextifiedObject', 'an vm.Context')
  show(sandbox, context)
  try { return native.evalIn(context.id, String(code), nameIn(options, 'evalmachine.<anonymous>')) } finally { collect(sandbox, context) }
}
const runInNewContext = (code, sandbox, options) => runInContext(code, createContext(sandbox), options)
const runInThisContext = (code, options) => native.compile(String(code), nameIn(options, 'evalmachine.<anonymous>'))
class Script {
  constructor(code, options) {
    this._code = String(code)
    this._name = nameIn(options, 'evalmachine.<anonymous>')
    native.checkScript(this._code, this._name)
    this.cachedDataRejected = options?.cachedData ? true : undefined
  }
  runInThisContext() { return runInThisContext(this._code, this._name) }
  runInContext(context) { return runInContext(this._code, context, this._name) }
  runInNewContext(sandbox) { return runInNewContext(this._code, sandbox, this._name) }
  createCachedData() { return load('buffer').Buffer.alloc(0) }
}
function compileFunction(code, params = [], options = {}) {
  const source = `(function (${params.join(', ')}) {${code}\n})`
  return options.parsingContext ? runInContext(source, options.parsingContext, options) : runInThisContext(source, { filename: options.filename ?? '' })
}
Object.assign(exports, { createContext, isContext, runInContext, runInNewContext, runInThisContext, Script, createScript: (code, options) => new Script(code, options),
  compileFunction, constants, measureMemory: () => Promise.resolve({ total: { jsMemoryEstimate: 0, jsMemoryRange: [0, 0] } }) })
