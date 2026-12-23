// SPDX-License-Identifier: MIT
// The global performance object.
const origin = internal.now()
const marks = new Map()
const performance = {
  timeOrigin: origin,
  now: () => internal.now() - origin,
  mark(name) { marks.set(name, performance.now()); return { name, startTime: marks.get(name), duration: 0 } },
  measure(name, from, to) {
    const start = marks.get(from) ?? 0
    return { name, startTime: start, duration: (marks.get(to) ?? performance.now()) - start }
  },
}
exports.performance = performance
