// SPDX-License-Identifier: MIT
import { readScanout } from './scanout.mjs'

// A display consumes completed frames only. Device state, input, and metering
// never depend on which frames the browser actually presents.
export async function createDisplay(canvas, { gpu = globalThis.navigator?.gpu, onLost = () => {} } = {}) {
  let device
  try {
    const adapter = await gpu?.requestAdapter()
    device = await adapter?.requestDevice()
  } catch { /* A denied or unavailable GPU can still use the CPU display. */ }
  const context = device && canvas.getContext('webgpu')
  if (!context) { device?.destroy(); device = null }
  const cpu = context ? null : canvas.getContext('2d', { alpha: false })
  if (!context && !cpu) throw Error('DISPLAY_UNAVAILABLE')
  let pending = null
  let ticket = null
  let closed = false
  let image
  if (device) {
    context.configure({
      device, format: 'bgra8unorm', alphaMode: 'opaque',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    device.lost.then(info => {
      if (!closed) { destroy(); onLost(info) }
    })
  }
  function draw() {
    ticket = null
    const { width, height, pixels } = pending
    pending = null
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    if (device) {
      device.queue.writeTexture({ texture: context.getCurrentTexture() }, pixels,
        { bytesPerRow: width * 4 }, { width, height })
    } else {
      if (image?.width !== width || image.height !== height) image = cpu.createImageData(width, height)
      for (let i = 0; i < pixels.length; i += 4) {
        image.data[i] = pixels[i + 2]
        image.data[i + 1] = pixels[i + 1]
        image.data[i + 2] = pixels[i]
        image.data[i + 3] = 255
      }
      cpu.putImageData(image, 0, 0)
    }
  }
  function present(frame) {
    if (closed) throw Error('DISPLAY_CLOSED')
    const {width, height, pixels} = frame
    if (![width,height].every(n => Number.isInteger(n) && n > 0 && n <= 4096) ||
        !(pixels instanceof Uint8Array) || pixels.length !== width * height * 4)
      throw Error('DISPLAY_INVALID_FRAME')
    pending = frame
    if (ticket === null) ticket = requestAnimationFrame(draw)
  }
  function destroy() {
    closed = true
    if (ticket !== null) cancelAnimationFrame(ticket)
    ticket = pending = null
    context?.unconfigure()
    device?.destroy()
  }
  return {
    backend: device ? 'webgpu' : 'canvas2d',
    present, destroy,
    snapshot(bytes) {
      const frame = readScanout(bytes)
      if (!frame) return null
      present(frame)
      return frame.sequence
    },
  }
}
