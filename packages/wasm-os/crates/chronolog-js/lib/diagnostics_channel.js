// SPDX-License-Identifier: MIT
// node:diagnostics_channel.
const channels = new Map()
class Channel {
  constructor(name) { this.name = name; this._subscribers = []; this._stores = new Map() }
  get hasSubscribers() { return this._subscribers.length > 0 || this._stores.size > 0 }
  subscribe(fn) {
    if (typeof fn !== 'function') throw Object.assign(new TypeError('The "subscription" argument must be of type function'), { code: 'ERR_INVALID_ARG_TYPE' })
    this._subscribers = [...this._subscribers, fn]
  }
  unsubscribe(fn) {
    const at = this._subscribers.indexOf(fn)
    if (at < 0) return false
    this._subscribers = this._subscribers.filter((_, i) => i !== at)
    return true
  }
  bindStore(store, transform) { this._stores.set(store, transform) }
  unbindStore(store) { return this._stores.delete(store) }
  publish(message) {
    for (const fn of this._subscribers) {
      try { fn(message, this.name) } catch (error) { process.nextTick(() => { throw error }) }
    }
  }
  runStores(message, fn, self, ...args) {
    let run = () => { this.publish(message); return Reflect.apply(fn, self, args) }
    for (const [store, transform] of this._stores) { const inner = run; run = () => store.run(transform ? transform(message) : message, inner) }
    return run()
  }
}
const channel = name => { if (!channels.has(name)) channels.set(name, new Channel(name)); return channels.get(name) }
const EVENTS = ['start', 'end', 'asyncStart', 'asyncEnd', 'error']
class TracingChannel {
  constructor(of) { for (const name of EVENTS) this[name] = typeof of === 'string' ? channel(`tracing:${of}:${name}`) : of[name] }
  get hasSubscribers() { return EVENTS.some(name => this[name].hasSubscribers) }
  subscribe(handlers) { for (const name of EVENTS) if (handlers[name]) this[name].subscribe(handlers[name]) }
  unsubscribe(handlers) { return EVENTS.every(name => !handlers[name] || this[name].unsubscribe(handlers[name])) }
  traceSync(fn, context = {}, self, ...args) {
    return this.start.runStores(context, () => {
      try { return context.result = Reflect.apply(fn, self, args) } catch (error) { context.error = error; this.error.publish(context); throw error } finally { this.end.publish(context) }
    })
  }
  tracePromise(fn, context = {}, self, ...args) {
    const settled = (key, value) => { context[key] = value; if (key === 'error') this.error.publish(context); this.asyncStart.publish(context); this.asyncEnd.publish(context) }
    return this.start.runStores(context, () => {
      try {
        return Promise.resolve(Reflect.apply(fn, self, args)).then(value => { settled('result', value); return value }, error => { settled('error', error); throw error })
      } catch (error) { context.error = error; this.error.publish(context); throw error } finally { this.end.publish(context) }
    })
  }
  traceCallback(fn, position = -1, context = {}, self, ...args) {
    const at = position < 0 ? args.length + position : position, done = args[at]
    args[at] = (error, result) => {
      if (error) { context.error = error; this.error.publish(context) } else context.result = result
      this.asyncStart.runStores(context, () => { try { return Reflect.apply(done, undefined, [error, result]) } finally { this.asyncEnd.publish(context) } })
    }
    return this.traceSync(fn, context, self, ...args)
  }
}
Object.assign(exports, { channel, Channel, hasSubscribers: name => channels.get(name)?.hasSubscribers ?? false,
  subscribe: (name, fn) => channel(name).subscribe(fn), unsubscribe: (name, fn) => channel(name).unsubscribe(fn), tracingChannel: of => new TracingChannel(of) })
