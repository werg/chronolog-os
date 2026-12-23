// SPDX-License-Identifier: MIT
// Event, EventTarget, AbortController and AbortSignal.
class Event {
  constructor(type, init = {}) { this.type = String(type); this.cancelable = !!init.cancelable; this.bubbles = !!init.bubbles; this.defaultPrevented = false; this.target = null; this.currentTarget = null; this.timeStamp = Date.now() }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true }
  stopPropagation() {}
  stopImmediatePropagation() { this.stopped = true }
}
class EventTarget {
  #listeners = new Map()
  addEventListener(type, listener, options) {
    if (!listener) return
    const list = this.#listeners.get(type) ?? []
    if (!list.some(e => e.listener === listener)) list.push({ listener, once: !!options?.once })
    this.#listeners.set(type, list)
  }
  removeEventListener(type, listener) { this.#listeners.set(type, (this.#listeners.get(type) ?? []).filter(e => e.listener !== listener)) }
  dispatchEvent(event) {
    event.target = event.currentTarget = this
    for (const entry of [...(this.#listeners.get(event.type) ?? [])]) {
      if (entry.once) this.removeEventListener(event.type, entry.listener)
      if (typeof entry.listener === 'function') entry.listener.call(this, event)
      else entry.listener.handleEvent(event)
      if (event.stopped) break
    }
    this['on' + event.type]?.(event)
    return !event.defaultPrevented
  }
}
const error = (name, message) => Object.assign(new Error(message), { name })
class AbortSignal extends EventTarget {
  aborted = false
  reason = undefined
  onabort = null
  throwIfAborted() { if (this.aborted) throw this.reason }
  _abort(reason) {
    if (this.aborted) return
    this.aborted = true
    this.reason = reason === undefined ? error('AbortError', 'This operation was aborted') : reason
    this.dispatchEvent(new Event('abort'))
  }
  static abort(reason) { const s = new AbortSignal(); s._abort(reason); return s }
  static timeout(ms) {
    const s = new AbortSignal()
    setTimeout(() => s._abort(error('TimeoutError', 'The operation was aborted due to timeout')), ms).unref()
    return s
  }
  static any(signals) {
    const s = new AbortSignal()
    for (const other of signals) {
      if (other.aborted) s._abort(other.reason)
      else other.addEventListener('abort', () => s._abort(other.reason))
    }
    return s
  }
}
class AbortController {
  signal = new AbortSignal()
  abort(reason) { this.signal._abort(reason) }
}
Object.assign(exports, { Event, EventTarget, AbortController, AbortSignal })
