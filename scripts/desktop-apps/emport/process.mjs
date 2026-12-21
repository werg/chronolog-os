// SPDX-License-Identifier: MIT
// Disposable instances for replayableProcess (packages/wasm-os/src/interaction.mjs).
// open() boots a fresh module and returns { capture, close }. A command is
// { frames, events }: the events enter the first frame and every frame ends
// at an idle stack. Effectful imports trap, so a finished command has no
// external effects. Cost counts frames; the capture does not meter instructions.
export function emscriptenInstances(open, { maxFrames = 3600, observe = capture => capture.stateDigest() } = {}) {
  if (typeof open !== 'function' || !Number.isSafeInteger(maxFrames) || maxFrames < 1 || typeof observe !== 'function') {
    throw new Error('emport: invalid process')
  }
  return async options => {
    const { capture, close } = await open(options)
    return {
      async restore(state) {
        capture.restore(state)
        return { rest: true, effects: [], cost: 0 }
      },
      async apply(command, /** @type {{ signal?: any, remaining?: any }} */ { signal, remaining = maxFrames } = {}) {
        const frames = command?.frames ?? 1
        const events = command?.events ?? []
        if (!command || typeof command !== 'object' || !Number.isSafeInteger(frames) || frames < 1 || frames > maxFrames ||
          !Array.isArray(events)) throw new Error('emport: a command is { frames, events }')
        if (frames > remaining) throw new Error('replay: budget exceeded')
        for (let i = 0; i < frames; i++) {
          signal?.throwIfAborted()
          capture.frame(i ? [] : events)
        }
        return { rest: true, effects: [], cost: frames }
      },
      observe: () => observe(capture),
      async checkpoint() { return capture.save() },
      async close() { await close?.() },
    }
  }
}
