//! Ephemeral WebGPU scanout presenter for `virtio-gpu` 2D and browser graphical UI channels.
//!
//! Architectural boundary:
//! - Strictly consumes anchored `ephemeral-shared` / `ephemeral-local` `framebuffer` channels
//!   (processed by Chronolog's self-sovereign `EphemeralTopicEngine` — never persisted to durable history).
//! - NEVER executes inside deterministic consensus reducers.
//! - Falls back transparently to Canvas2D when WebGPU (`navigator.gpu`) is absent.

const FULLSCREEN_WGSL = /* wgsl */ `
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  var pos = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -3.0),
    vec2<f32>( 3.0,  1.0),
    vec2<f32>(-1.0,  1.0),
  );
  return vec4<f32>(pos[idx], 0.0, 1.0);
}

@group(0) @binding(0) var fb_sampler: sampler;
@group(0) @binding(1) var fb_tex: texture_2d<f32>;

@fragment
fn fs_main(@builtin(position) frag_coord: vec4<f32>) -> @location(0) vec4<f32> {
  let dims = vec2<f32>(textureDimensions(fb_tex));
  let uv = frag_coord.xy / max(dims, vec2<f32>(1.0, 1.0));
  return textureSample(fb_tex, fb_sampler, uv);
}
`

/** Probe host WebGPU support matching `@chronolog/kernel`'s `WebGpuCapability` contract. */
export async function detectWebGpuCapability(navigatorObj = globalThis.navigator) {
  const gpu = navigatorObj?.gpu
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    return { available: false }
  }
  try {
    const adapter = await gpu.requestAdapter()
    if (!adapter) return { available: false }
    const preferredFormat = typeof gpu.getPreferredCanvasFormat === 'function'
      ? gpu.getPreferredCanvasFormat()
      : 'bgra8unorm'
    const adapterName = adapter.info?.device || adapter.info?.description || 'webgpu-adapter'
    const maxBufferSize = typeof adapter.limits?.maxBufferSize === 'number'
      ? adapter.limits.maxBufferSize
      : undefined
    return {
      available: true,
      adapterName,
      preferredFormat,
      ...(maxBufferSize !== undefined ? { maxBufferSize } : {}),
    }
  } catch {
    return { available: false }
  }
}

/**
 * Create a WebGPU-accelerated (with automatic Canvas2D/headless fallback) framebuffer presenter
 * for `virtio-gpu` BGRA/RGBA scanouts arriving over a Chronolog `framebuffer` channel.
 */
export async function createFramebufferPresenter(canvas, { navigatorObj = globalThis.navigator } = {}) {
  let backend = 'headless'
  let gpuDevice = null
  let gpuCtx = null
  let gpuPipeline = null
  let gpuSampler = null
  let gpuTex = null
  let texW = 0
  let texH = 0
  let ctx2d = null
  let framesPresented = 0
  let lastFrame = null

  const cap = await detectWebGpuCapability(navigatorObj)
  if (cap.available && canvas && typeof canvas.getContext === 'function') {
    try {
      const adapter = await navigatorObj.gpu.requestAdapter()
      gpuDevice = await adapter.requestDevice()
      gpuCtx = canvas.getContext('webgpu')
      const format = cap.preferredFormat ?? 'bgra8unorm'
      gpuCtx.configure({ device: gpuDevice, format, alphaMode: 'opaque' })
      const module = gpuDevice.createShaderModule({ code: FULLSCREEN_WGSL })
      gpuPipeline = gpuDevice.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs_main' },
        fragment: { module, entryPoint: 'fs_main', targets: [{ format }] },
        primitive: { topology: 'triangle-list' },
      })
      gpuSampler = gpuDevice.createSampler({ magFilter: 'nearest', minFilter: 'nearest' })
      backend = 'webgpu'
    } catch {
      gpuDevice = null
      gpuCtx = null
    }
  }

  if (backend !== 'webgpu' && canvas && typeof canvas.getContext === 'function') {
    ctx2d = canvas.getContext('2d')
    if (ctx2d) backend = 'canvas2d'
  }

  return {
    backend,
    capability: cap,
    get framesPresented() { return framesPresented },
    get lastFrame() { return lastFrame },

    /** Present one `{ width, height, format?: 'bgra8' | 'rgba8', pixels: Uint8Array }` scanout frame. */
    present(frame) {
      const { width, height, pixels, format = 'bgra8' } = frame
      if (!width || !height || !pixels || pixels.byteLength < width * height * 4) return false
      lastFrame = { width, height, format, byteLength: pixels.byteLength }
      framesPresented += 1

      if (backend === 'webgpu' && gpuDevice && gpuCtx) {
        if (canvas.width !== width) canvas.width = width
        if (canvas.height !== height) canvas.height = height
        if (!gpuTex || texW !== width || texH !== height) {
          gpuTex?.destroy?.()
          gpuTex = gpuDevice.createTexture({
            size: [width, height, 1],
            format: format === 'rgba8' ? 'rgba8unorm' : 'bgra8unorm',
            usage: 0x04 | 0x02, // TEXTURE_BINDING | COPY_DST
          })
          texW = width
          texH = height
        }
        gpuDevice.queue.writeTexture(
          { texture: gpuTex },
          pixels,
          { bytesPerRow: width * 4, rowsPerImage: height },
          [width, height, 1],
        )
        const bindGroup = gpuDevice.createBindGroup({
          layout: gpuPipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: gpuSampler },
            { binding: 1, resource: gpuTex.createView() },
          ],
        })
        const encoder = gpuDevice.createCommandEncoder()
        const pass = encoder.beginRenderPass({
          colorAttachments: [{
            view: gpuCtx.getCurrentTexture().createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          }],
        })
        pass.setPipeline(gpuPipeline)
        pass.setBindGroup(0, bindGroup)
        pass.draw(3, 1, 0, 0)
        pass.end()
        gpuDevice.queue.submit([encoder.finish()])
        return true
      }

      if (backend === 'canvas2d' && ctx2d) {
        if (canvas.width !== width) canvas.width = width
        if (canvas.height !== height) canvas.height = height
        const img = ctx2d.createImageData(width, height)
        if (format === 'bgra8') {
          for (let i = 0; i < width * height * 4; i += 4) {
            img.data[i] = pixels[i + 2]
            img.data[i + 1] = pixels[i + 1]
            img.data[i + 2] = pixels[i]
            img.data[i + 3] = pixels[i + 3]
          }
        } else {
          img.data.set(pixels.subarray(0, width * height * 4))
        }
        ctx2d.putImageData(img, 0, 0)
        return true
      }

      return true
    },

    destroy() {
      gpuTex?.destroy?.()
      gpuDevice?.destroy?.()
    },
  }
}
