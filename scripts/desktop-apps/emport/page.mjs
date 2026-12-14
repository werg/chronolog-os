// SPDX-License-Identifier: MIT
// Browser host for a wrapped app. Self-contained so wrap can embed its source.
// DOM input becomes tape events; frames advance at a fixed logical rate. Wall
// time only decides when the next frame runs, never what it computes.
export async function runCapturedPage({ capture, factory, canvas, label, frameMs = 1000 / 60 }) {
  const queue = []
  const desktop = globalThis.chronologDesktop
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  canvas.after(status)
  const at = event => {
    const box = canvas.getBoundingClientRect()
    const clamp = (value, size) => Math.max(0, Math.min(size - 1, Math.round(value)))
    return { x: clamp((event.clientX - box.left) * canvas.width / box.width, canvas.width),
      y: clamp((event.clientY - box.top) * canvas.height / box.height, canvas.height) }
  }
  const key = event => ({ code: event.code, key: new TextEncoder().encode(event.key).length < 32 ? event.key : '',
    keyCode: event.keyCode, location: event.location })
  canvas.addEventListener('keydown', event => {
    queue.push({ type: 'keydown', ...key(event) })
    if ([...event.key].length === 1 && !event.ctrlKey && !event.metaKey) queue.push({ type: 'text', text: event.key })
    event.preventDefault()
  })
  canvas.addEventListener('keyup', event => { queue.push({ type: 'keyup', ...key(event) }); event.preventDefault() })
  for (const type of ['mousedown', 'mouseup']) {
    canvas.addEventListener(type, event => {
      if (type === 'mousedown') canvas.focus()
      queue.push({ type, ...at(event), button: Math.min(4, event.button) })
    })
  }
  canvas.addEventListener('mousemove', event => queue.push({ type: 'mousemove', ...at(event) }))
  canvas.addEventListener('wheel', event => {
    queue.push({ type: 'wheel', deltaX: event.deltaX, deltaY: event.deltaY, deltaMode: event.deltaMode })
    event.preventDefault()
  }, { passive: false })
  canvas.addEventListener('contextmenu', event => event.preventDefault())
  canvas.addEventListener('focus', () => queue.push({ type: 'focus' }))
  canvas.addEventListener('blur', () => queue.push({ type: 'blur' }))

  await capture.start(factory)
  let origin = performance.now(), done = capture.frameNumber, failed = false
  function step(now) {
    if (failed) return
    try {
      const due = Math.min(done + 4, Math.floor((now - origin) / frameMs))
      while (done < due) {
        const events = queue.splice(0, 1024)
        capture.frame(events)
        done++
        if (events.length) desktop?.changed()
      }
      if (capture.exited !== null) {
        status.textContent = `The program exited with status ${capture.exited}.`
        return
      }
    } catch (error) {
      failed = true
      status.textContent = String(error.message || error)
      return
    }
    requestAnimationFrame(step)
  }
  requestAnimationFrame(step)

  async function through(bytes, transform) {
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(transform)).arrayBuffer())
  }
  desktop?.register({
    mode: 'wasm',
    label: () => label,
    // The snapshot is taken synchronously between frames.
    save: () => through(capture.save(), new CompressionStream('deflate')),
    async restore(bytes) {
      capture.restore(await through(bytes, new DecompressionStream('deflate')))
      origin = performance.now() - capture.frameNumber * frameMs
      done = capture.frameNumber
      queue.length = 0
      if (failed) {
        failed = false
        status.textContent = ''
        requestAnimationFrame(step)
      }
    },
  })
}
