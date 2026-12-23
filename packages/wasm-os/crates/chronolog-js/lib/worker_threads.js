// SPDX-License-Identifier: MIT
// node:worker_threads: the one thread there is, and message channels inside it.
const { EventEmitter } = load('events')
const { structuredClone } = load('clone')
const { Event } = load('abort')
const coded = (code, message, Type = Error) => Object.assign(new Type(message), { code })

class MessageEvent extends Event {
  constructor(type, init = {}) { super(type, init); this.data = init.data ?? null; this.ports = init.ports ?? []; this.origin = init.origin ?? '' }
}
class MessagePort extends EventEmitter {
  constructor() { super(); this._queue = []; this._peer = null; this._started = this._closed = false; this._timer = null; this._ref = false; this._web = new Map() }
  postMessage(message, transfer) {
    const list = Array.isArray(transfer) ? transfer : transfer?.transfer ?? []
    const copy = list.some(item => item instanceof MessagePort) ? message : structuredClone(message)
    const to = this._peer
    if (!to || to._closed) return
    to._queue.push(copy)
    to._deliver()
  }
  _deliver() {
    if (!this._started || this._timer || !this._queue.length) return
    this._timer = setImmediate(() => {
      this._timer = null
      if (!this._queue.length) return
      const data = this._queue.shift()
      this._deliver()
      this.emit('message', data)
      this.onmessage?.(new MessageEvent('message', { data }))
    })
  }
  listenerAdded(name) { if (name === 'message') this.start() }
  get onmessage() { return this._handler ?? null }
  set onmessage(fn) { this._handler = typeof fn === 'function' ? fn : null; if (this._handler) this.start() }
  addEventListener(name, listener, options) {
    const call = data => { const event = new MessageEvent(name, { data }); event.target = event.currentTarget = this; typeof listener === 'function' ? listener.call(this, event) : listener.handleEvent(event) }
    this._web.set(listener, call)
    this[options?.once ? 'once' : 'on'](name, call)
  }
  removeEventListener(name, listener) { const call = this._web.get(listener); if (call) { this.off(name, call); this._web.delete(listener) } }
  start() { this._started = true; this._deliver() }
  close() {
    if (this._closed) return
    this._closed = true
    setImmediate(() => { this.emit('close'); this._peer?.close() })
  }
  ref() { return this }
  unref() { return this }
  hasRef() { return this._started }
}
class MessageChannel {
  constructor() { this.port1 = new MessagePort(); this.port2 = new MessagePort(); this.port1._peer = this.port2; this.port2._peer = this.port1 }
}
const rooms = new Map()
class BroadcastChannel extends MessagePort {
  constructor(name) { super(); this.name = String(name); if (!rooms.has(this.name)) rooms.set(this.name, new Set()); rooms.get(this.name).add(this) }
  postMessage(message) {
    if (this._closed) throw coded('ERR_INVALID_STATE', 'BroadcastChannel is closed.')
    for (const other of rooms.get(this.name)) if (other !== this) { other._queue.push(structuredClone(message)); other._deliver() }
  }
  close() { rooms.get(this.name).delete(this); super.close() }
}
const environment = new Map()
Object.assign(exports, {
  isMainThread: true, parentPort: null, workerData: null, threadId: 0, threadName: '', resourceLimits: {}, SHARE_ENV: Symbol.for('nodejs.worker_threads.SHARE_ENV'),
  isInternalThread: false,
  Worker: class Worker extends EventEmitter {
    constructor() { super(); throw coded('ERR_WORKER_INIT_FAILED', 'This sandbox has one thread: run the work in the program itself, or in a child process') }
  },
  MessageChannel, MessagePort, BroadcastChannel, MessageEvent,
  getEnvironmentData: key => environment.get(key), setEnvironmentData: (key, value) => { if (value === undefined) environment.delete(key); else environment.set(key, value) },
  markAsUntransferable() {}, isMarkedAsUntransferable: () => false, markAsUncloneable() {}, moveMessagePortToContext: port => port,
  receiveMessageOnPort: port => port._queue.length ? { message: port._queue.shift() } : undefined,
})
