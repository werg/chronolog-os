// SPDX-License-Identifier: MIT
// node:async_hooks. The engine carries one value, the context, through promises and `await`, and
// core.js through ticks and timers: a frozen map of each AsyncLocalStorage's store.
const EMPTY = new Map()
const current = () => native.context() ?? EMPTY
/** `fn` run in `context`; the one before is back however it ends. */
function within(context, fn, self, args) {
  const outside = native.context(context)
  try { return Reflect.apply(fn, self, args) } finally { native.context(outside) }
}
class AsyncLocalStorage {
  constructor({ defaultValue, name = '' } = {}) { this.name = name; this._default = defaultValue }
  static bind(fn) { return AsyncResource.bind(fn) }
  static snapshot() { const context = native.context(); return (fn, ...args) => within(context, fn, undefined, args) }
  getStore() { const context = current(); return context.has(this) ? context.get(this) : this._default }
  enterWith(store) { native.context(new Map(current()).set(this, store)) }
  run(store, fn, ...args) { return within(new Map(current()).set(this, store), fn, undefined, args) }
  exit(fn, ...args) { return this.run(undefined, fn, ...args) }
  disable() { const context = new Map(current()); context.delete(this); native.context(context) }
}
let ids = 1
class AsyncResource {
  constructor(type, options) {
    if (typeof type !== 'string') throw Object.assign(new TypeError('The "type" argument must be of type string'), { code: 'ERR_INVALID_ARG_TYPE' })
    this._id = ++ids
    this._trigger = (typeof options === 'number' ? options : options?.triggerAsyncId) ?? 1
    this._context = native.context()
  }
  static bind(fn, type, self) { return new AsyncResource(type ?? (fn.name || 'bound-anonymous-fn')).bind(fn, self) }
  bind(fn, self) {
    if (typeof fn !== 'function') throw Object.assign(new TypeError('The "fn" argument must be of type function'), { code: 'ERR_INVALID_ARG_TYPE' })
    const resource = this
    return Object.defineProperty(function (...args) { return resource.runInAsyncScope(fn, self ?? this, ...args) }, 'length', { configurable: true, value: fn.length })
  }
  runInAsyncScope(fn, self, ...args) { return within(this._context, fn, self, args) }
  emitDestroy() { return this }
  asyncId() { return this._id }
  triggerAsyncId() { return this._trigger }
}
Object.assign(exports, {
  AsyncLocalStorage, AsyncResource,
  // Nothing here has resources of the engine's to tell of
  createHook: () => ({ enable() { return this }, disable() { return this } }),
  executionAsyncId: () => 1, triggerAsyncId: () => 0, executionAsyncResource: () => ({}), asyncWrapProviders: Object.freeze({ __proto__: null, NONE: 0 }),
})
