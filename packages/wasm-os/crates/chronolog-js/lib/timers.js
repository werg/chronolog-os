// SPDX-License-Identifier: MIT
// node:timers and node:timers/promises.
const names = ['setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate']
for (const name of names) exports[name] = globalThis[name]
const wait = (make, value, options) => new Promise((resolve, reject) => {
  const signal = options?.signal
  const abort = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', cause: signal.reason })
  if (signal?.aborted) return reject(abort())
  const handle = make(() => resolve(value))
  if (options?.ref === false) handle.unref()
  signal?.addEventListener('abort', () => { handle.close(); reject(abort()) }, { once: true })
})
exports.promises = {
  setTimeout: (ms, value, options) => wait(done => setTimeout(done, ms), value, options),
  setImmediate: (value, options) => wait(done => setImmediate(done), value, options),
  async *setInterval(ms, value, options) {
    for (;;) yield await wait(done => setTimeout(done, ms), value, options)
  },
}
