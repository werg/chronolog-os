// SPDX-License-Identifier: MIT
// The global performance object.
const origin = internal.now()
const entries = [], observers = new Set()
class PerformanceEntry {
  constructor(name, entryType, startTime, duration, detail) { Object.assign(this, { name: String(name), entryType, startTime, duration, detail }) }
  toJSON() { return { ...this } }
}
class PerformanceMark extends PerformanceEntry { constructor(name, startTime, duration, detail) { super(name, 'mark', startTime, duration ?? 0, detail) } }
class PerformanceMeasure extends PerformanceEntry { constructor(name, startTime, duration, detail) { super(name, 'measure', startTime, duration, detail) } }
const keep = entry => { entries.push(entry); for (const observer of observers) observer._take(entry); return entry }
const drop = (type, name) => { for (let i = entries.length - 1; i >= 0; i--) if (entries[i].entryType === type && (name === undefined || entries[i].name === name)) entries.splice(i, 1) }
const performance = {
  timeOrigin: origin,
  now: () => internal.now() - origin,
  mark(name, { startTime = performance.now(), detail = null } = {}) { return keep(new PerformanceMark(name, startTime, 0, detail)) },
  measure(name, from, to) {
    const at = (mark, fallback) => {
      if (mark === undefined) return fallback
      if (typeof mark === 'number') return mark
      const found = entries.findLast(e => e.entryType === 'mark' && e.name === mark)
      if (!found) throw new DOMException(`The "${mark}" performance mark has not been set`, 'SyntaxError')
      return found.startTime
    }
    const options = typeof from === 'object' && from !== null ? from : { start: from, end: to }
    const start = options.start === undefined && options.duration !== undefined ? at(options.end) - options.duration : at(options.start, 0)
    const end = options.end === undefined && options.duration !== undefined ? start + options.duration : at(options.end, performance.now())
    return keep(new PerformanceMeasure(name, start, end - start, options.detail ?? null))
  },
  clearMarks(name) { drop('mark', name) }, clearMeasures(name) { drop('measure', name) }, clearResourceTimings() {}, setResourceTimingBufferSize() {}, markResourceTiming() {},
  getEntries: () => [...entries], getEntriesByName: (name, type) => entries.filter(e => e.name === name && (!type || e.entryType === type)), getEntriesByType: type => entries.filter(e => e.entryType === type),
  timerify: fn => fn, eventLoopUtilization: () => ({ idle: 0, active: 0, utilization: 0 }), toJSON() { return { timeOrigin: origin, nodeTiming: performance.nodeTiming, eventLoopUtilization: performance.eventLoopUtilization() } },
  nodeTiming: { name: 'node', entryType: 'node', startTime: 0, duration: 0, nodeStart: 0, v8Start: 0, environment: 0, bootstrapComplete: 0, loopStart: 0, loopExit: -1, idleTime: 0 },
}
class PerformanceObserver {
  static supportedEntryTypes = ['mark', 'measure']
  constructor(callback) { this._callback = callback; this._records = [] }
  observe({ type, entryTypes = [type], buffered } = {}) { this._types = entryTypes; observers.add(this); if (buffered) for (const e of entries) this._take(e) }
  _take(entry) {
    if (!this._types.includes(entry.entryType)) return
    this._records.push(entry)
    if (this._records.length === 1) setImmediate(() => { const list = this.takeRecords(); if (list.length) this._callback({ getEntries: () => list, getEntriesByName: name => list.filter(e => e.name === name), getEntriesByType: kind => list.filter(e => e.entryType === kind) }, this) })
  }
  takeRecords() { return this._records.splice(0) }
  disconnect() { observers.delete(this); this._records = [] }
}
const createHistogram = () => {
  const all = []
  const at = p => { const sorted = [...all].sort((a, b) => a - b); return sorted[Math.max(0, Math.ceil(sorted.length * p / 100) - 1)] ?? 0 }
  const mean = () => all.length ? all.reduce((a, b) => a + b, 0) / all.length : NaN
  return { record(value) { all.push(Number(value)) }, recordDelta() {}, reset() { all.length = 0 }, enable: () => true, disable: () => true, percentile: at, get count() { return all.length }, get min() { return all.length ? Math.min(...all) : 9223372036854776000 }, get max() { return all.length ? Math.max(...all) : 0 },
    get mean() { return mean() }, get stddev() { const m = mean(); return all.length ? Math.sqrt(all.reduce((s, v) => s + (v - m) ** 2, 0) / all.length) : NaN }, get exceeds() { return 0 }, get percentiles() { return new Map([50, 75, 100].map(p => [p, at(p)])) } }
}
Object.assign(exports, { performance, PerformanceEntry, PerformanceMark, PerformanceMeasure, PerformanceObserver, createHistogram, monitorEventLoopDelay: createHistogram, eventLoopUtilization: performance.eventLoopUtilization, timerify: performance.timerify, constants: { NODE_PERFORMANCE_GC_MAJOR: 4, NODE_PERFORMANCE_GC_MINOR: 1 } })
