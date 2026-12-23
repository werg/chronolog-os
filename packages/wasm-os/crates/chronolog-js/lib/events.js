// SPDX-License-Identifier: MIT
// node:events.
const DEFAULT_MAX = 10
function EventEmitter() {
  if (!Object.hasOwn(this, '_events')) Object.defineProperty(this, '_events', { value: Object.create(null), writable: true, configurable: true })
}
const table = emitter => {
  if (!Object.hasOwn(emitter, '_events')) EventEmitter.call(emitter)
  return emitter._events
}
function add(emitter, name, listener, first) {
  if (typeof listener !== 'function') throw Object.assign(new TypeError('The "listener" argument must be of type function'), { code: 'ERR_INVALID_ARG_TYPE' })
  const events = table(emitter)
  if (events.newListener) emitter.emit('newListener', name, listener.listener ?? listener)
  const list = events[name] ??= []
  if (first) list.unshift(listener); else list.push(listener)
  emitter.listenerAdded?.(name)
  return emitter
}
function once(emitter, name, listener) {
  const wrapper = function (...args) {
    emitter.removeListener(name, wrapper)
    return listener.apply(this, args)
  }
  wrapper.listener = listener
  return wrapper
}
Object.assign(EventEmitter.prototype, {
  on(name, listener) { return add(this, name, listener, false) },
  addListener(name, listener) { return this.on(name, listener) },
  prependListener(name, listener) { return add(this, name, listener, true) },
  once(name, listener) { return this.on(name, once(this, name, listener)) },
  prependOnceListener(name, listener) { return this.prependListener(name, once(this, name, listener)) },
  removeListener(name, listener) {
    const events = table(this), list = events[name]
    if (!list) return this
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i] === listener || list[i].listener === listener) {
        list.splice(i, 1)
        if (!list.length) delete events[name]
        if (events.removeListener) this.emit('removeListener', name, listener)
        break
      }
    }
    return this
  },
  off(name, listener) { return this.removeListener(name, listener) },
  removeAllListeners(name) {
    const events = table(this)
    for (const key of name === undefined ? Reflect.ownKeys(events) : [name]) delete events[key]
    return this
  },
  emit(name, ...args) {
    const list = table(this)[name]
    if (name === 'error') for (const listener of table(this)[EventEmitter.errorMonitor] ?? []) listener.apply(this, args)
    if (!list) {
      if (name === 'error') {
        if (args[0] instanceof Error) throw args[0]
        throw Object.assign(new Error(`Unhandled error. (${load('inspect').inspect(args[0])})`), { code: 'ERR_UNHANDLED_ERROR', context: args[0] })
      }
      return false
    }
    for (const listener of [...list]) listener.apply(this, args)
    return true
  },
  listeners(name) { return (table(this)[name] ?? []).map(l => l.listener ?? l) },
  rawListeners(name) { return [...(table(this)[name] ?? [])] },
  listenerCount(name) { return table(this)[name]?.length ?? 0 },
  eventNames() { return Reflect.ownKeys(table(this)) },
  setMaxListeners(n) { this._max = n; return this },
  getMaxListeners() { return this._max ?? EventEmitter.defaultMaxListeners },
})

EventEmitter.EventEmitter = EventEmitter
EventEmitter.default = EventEmitter
EventEmitter.defaultMaxListeners = DEFAULT_MAX
EventEmitter.once = (emitter, name) => new Promise((resolve, reject) => {
  const done = (...args) => { emitter.removeListener('error', fail); resolve(args) }
  const fail = error => { emitter.removeListener(name, done); reject(error) }
  emitter.once(name, done)
  if (name !== 'error') emitter.once('error', fail)
})
/** An async iterator over a source that calls `push`, `end` and `fail`. */
EventEmitter.queue = (start, stop) => {
  const values = [], waiting = []
  let done = false, failure = null
  const settle = () => {
    while (waiting.length && (values.length || done)) {
      const { resolve, reject } = waiting.shift()
      if (values.length) resolve({ value: values.shift(), done: false })
      else if (failure) reject(failure)
      else resolve({ value: undefined, done: true })
    }
  }
  start(value => { values.push(value); settle() }, () => { done = true; settle() }, error => { failure = error; done = true; settle() })
  return {
    next: () => new Promise((resolve, reject) => { waiting.push({ resolve, reject }); settle() }),
    return() { done = true; values.length = 0; stop?.(); settle(); return Promise.resolve({ value: undefined, done: true }) },
    [Symbol.asyncIterator]() { return this },
  }
}
EventEmitter.on = (emitter, name) => {
  let listener
  return EventEmitter.queue((push, end, fail) => {
    listener = (...args) => push(args)
    emitter.on(name, listener)
    emitter.once('error', fail)
  }, () => emitter.removeListener(name, listener))
}
const targetListeners = (from, name) => typeof from.listeners === 'function' ? from.listeners(name) : from._list?.(name) ?? []
class EventEmitterAsyncResource extends EventEmitter {
  constructor(options) { super(); this.asyncResource = new (load('async_hooks').AsyncResource)(options?.name ?? new.target.name, options) }
  emit(name, ...args) { return this.asyncResource.runInAsyncScope(super.emit, this, name, ...args) }
  get asyncId() { return this.asyncResource.asyncId() }
  emitDestroy() { this.asyncResource.emitDestroy() }
}
Object.assign(EventEmitter, {
  errorMonitor: Symbol('events.errorMonitor'), captureRejectionSymbol: Symbol.for('nodejs.rejection'), captureRejections: false, usingDomains: false, EventEmitterAsyncResource,
  getEventListeners: targetListeners, listenerCount: (from, name) => targetListeners(from, name).length, getMaxListeners: from => from.getMaxListeners?.() ?? from._max ?? DEFAULT_MAX,
  setMaxListeners(n = DEFAULT_MAX, ...targets) { if (!targets.length) EventEmitter.defaultMaxListeners = n; for (const target of targets) target._max = n },
  addAbortListener(signal, listener) {
    if (signal.aborted) queueMicrotask(() => listener()); else signal.addEventListener('abort', listener, { once: true })
    return { [Symbol.dispose]() { signal.removeEventListener('abort', listener) } }
  },
})
exports.EventEmitter = EventEmitter
