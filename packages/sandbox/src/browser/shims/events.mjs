//! `node:events` for a browser bundle: the EventEmitter surface the live machine's modules use.
export class EventEmitter {
  #listeners = new Map()
  on(name, fn) { (this.#listeners.get(name) ?? this.#listeners.set(name, []).get(name)).push(fn); return this }
  addListener(name, fn) { return this.on(name, fn) }
  once(name, fn) { const once = (...a) => { this.off(name, once); fn(...a) }; once.listener = fn; return this.on(name, once) }
  off(name, fn) { const l = this.#listeners.get(name); if (l) { const i = l.findIndex(x => x === fn || x.listener === fn); if (i >= 0) l.splice(i, 1) } return this }
  removeListener(name, fn) { return this.off(name, fn) }
  removeAllListeners(name) { if (name === undefined) this.#listeners.clear(); else this.#listeners.delete(name); return this }
  emit(name, ...args) { const l = this.#listeners.get(name); if (!l || l.length === 0) return false; for (const fn of [...l]) fn(...args); return true }
  listenerCount(name) { return this.#listeners.get(name)?.length ?? 0 }
  setMaxListeners() { return this }
}
export default EventEmitter
