// SPDX-License-Identifier: MIT
// Browser host for a wrapped app. Self-contained so wrap can embed its source.
// DOM input becomes tape events; frames advance at a fixed logical rate. Wall
// time only decides when the next frame runs, never what it computes.
// Lazy: a restored point shows as saved (its author ran it). Frames run here
// again only after local input.
import type { DesktopBridgeApi } from '../bridge.ts'

interface PageCapture {
  start: (factory: unknown) => Promise<unknown>
  frame: (events: Record<string, unknown>[]) => unknown
  save: () => Uint8Array<ArrayBuffer>
  restore: (bytes: Uint8Array) => unknown
  frameNumber: number
  exited: number | null
}
export interface RunCapturedPageOptions {
  capture: PageCapture
  factory: unknown
  canvas: HTMLCanvasElement
  label: string
  frameMs?: number
}
export async function runCapturedPage({ capture, factory, canvas, label, frameMs = 1000 / 60 }: RunCapturedPageOptions) {
  const queue: Record<string, unknown>[] = []
  let paused = false
  // Input wakes a paused program; frames then continue from the restored one.
  const input = (event: Record<string, unknown>) => {
    queue.push(event)
    // Half a frame back, so the next animation frame runs exactly one frame
    if (paused && !failed) { paused = false; origin = performance.now() - (done + 0.5) * frameMs; schedule() }
  }
  const desktop = (globalThis as typeof globalThis & { chronologDesktop?: DesktopBridgeApi }).chronologDesktop
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  canvas.after(status)
  const at = (event: MouseEvent) => {
    const box = canvas.getBoundingClientRect()
    const clamp = (value: number, size: number) => Math.max(0, Math.min(size - 1, Math.round(value)))
    return { x: clamp((event.clientX - box.left) * canvas.width / box.width, canvas.width),
      y: clamp((event.clientY - box.top) * canvas.height / box.height, canvas.height) }
  }
  const key = (event: KeyboardEvent) => ({ code: event.code, key: new TextEncoder().encode(event.key).length < 32 ? event.key : '',
    keyCode: event.keyCode, location: event.location })
  canvas.addEventListener('keydown', event => {
    input({ type: 'keydown', ...key(event) })
    if ([...event.key].length === 1 && !event.ctrlKey && !event.metaKey) input({ type: 'text', text: event.key })
    event.preventDefault()
  })
  canvas.addEventListener('keyup', event => { input({ type: 'keyup', ...key(event) }); event.preventDefault() })
  for (const type of ['mousedown', 'mouseup'] as const) {
    canvas.addEventListener(type, (event: MouseEvent) => {
      if (type === 'mousedown') canvas.focus()
      input({ type, ...at(event), button: Math.min(4, event.button) })
    })
  }
  // A pointer passing over a paused program is not input; it is queued for the next frame.
  canvas.addEventListener('mousemove', event => queue.push({ type: 'mousemove', ...at(event) }))
  canvas.addEventListener('wheel', event => {
    input({ type: 'wheel', deltaX: event.deltaX, deltaY: event.deltaY, deltaMode: event.deltaMode })
    event.preventDefault()
  }, { passive: false })
  canvas.addEventListener('contextmenu', event => event.preventDefault())
  canvas.addEventListener('focus', () => input({ type: 'focus' }))
  canvas.addEventListener('blur', () => queue.push({ type: 'blur' }))

  await capture.start(factory)
  let origin = performance.now(), done = capture.frameNumber, failed = false, scheduled = false
  function schedule() {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(now => { scheduled = false; step(now) })
  }
  function step(now: number) {
    if (failed || paused) return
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
      status.textContent = String((error as Error).message || error)
      return
    }
    schedule()
  }
  schedule()

  async function through(bytes: Uint8Array<ArrayBuffer>, transform: CompressionStream | DecompressionStream) {
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(transform)).arrayBuffer())
  }
  desktop?.register({
    mode: 'wasm',
    label: () => label,
    // The snapshot is taken synchronously between frames.
    save: () => through(capture.save(), new CompressionStream('deflate')),
    async restore(bytes: Uint8Array) {
      capture.restore(await through(new Uint8Array(bytes), new DecompressionStream('deflate')))
      origin = performance.now() - capture.frameNumber * frameMs
      done = capture.frameNumber
      queue.length = 0
      if (failed) status.textContent = ''
      failed = false
      paused = true
    },
  })
}
