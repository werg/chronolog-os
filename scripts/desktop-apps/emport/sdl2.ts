// SPDX-License-Identifier: MIT
// Runtime-family adapter for Emscripten's SDL2 port with its software
// renderer. sdl2Adapter is self-contained so builds can embed its source.
//
// An adapter supplies:
//   name           key of its state in the checkpoint
//   env            environment entries for the fixed environment
//   moduleOptions  Module fields set before the glue runs (canvas, hooks)
//   imports        { emscriptenName: context => function } for imports it owns
//   attach, afterFrame(context)   optional hooks after start and each frame
//   save(context) -> JSON, restore(state, context)   its host state
//   frame(context) -> { width, height, rgba } | null  the presented picture
// and a build-time profile with the same import names (provides), imports
// its configuration never reaches (disable) and an inline-JavaScript rule (asm).
import type { AdapterProfile } from './classify.ts'

export interface AdapterContext {
  view: () => DataView
  u8: () => Uint8Array
  fail: (message: string) => never
}
export interface EmportAdapter {
  name: string
  env: Record<string, string>
  moduleOptions: (context?: AdapterContext) => Record<string, unknown>
  imports: Record<string, (context: AdapterContext) => (...args: number[]) => number | void>
  attach?: (context: AdapterContext) => void
  afterFrame?: (context: AdapterContext) => void
  save: (context?: AdapterContext) => Record<string, unknown>
  restore: (state: unknown, context: AdapterContext) => void
  frame: (context?: AdapterContext) => { width: number, height: number, rgba: Uint8ClampedArray } | null
}
interface Sdl2Canvas {
  width: number
  height: number
  style: Record<string, unknown>
  addEventListener: (...args: unknown[]) => void
  removeEventListener: (...args: unknown[]) => void
  focus: () => void
  getBoundingClientRect: () => { left: number, top: number, width: number, height: number }
  getContext: (kind: string, options?: unknown) => Sdl2Context2D | null
}
interface Sdl2Context2D {
  chronologPresent?: boolean
  createImageData: (w: number, h: number) => { width: number, height: number, data: Uint8ClampedArray }
  putImageData: (image: { width: number, height: number, data: Uint8ClampedArray }, ...rest: unknown[]) => void
  drawImage: (...args: unknown[]) => void
  fillRect: (...args: unknown[]) => void
  clearRect: (...args: unknown[]) => void
  save: () => void
  restore: () => void
  setTransform: (...args: unknown[]) => void
}
export function sdl2Adapter({ canvas, width = 640, height = 480 }: { canvas?: Sdl2Canvas, width?: number, height?: number } = {}): EmportAdapter {
  let shown: { width: number, height: number, data: Uint8ClampedArray } | null = null
  if (!canvas) {
    // Headless canvas for workers, tests and replay experiments.
    const context: Sdl2Context2D = {
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData() {}, drawImage() {}, fillRect() {}, clearRect() {}, save() {}, restore() {}, setTransform() {},
    }
    const headless: Sdl2Canvas = {
      width, height, style: {}, addEventListener() {}, removeEventListener() {}, focus() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: headless.width, height: headless.height }),
      getContext: (kind: string) => kind === '2d' ? context : null,
    }
    canvas = headless
  }
  const target = canvas
  // SDL2 presents with putImageData on a 2D context. WebGL contexts are
  // refused so SDL keeps its software renderer.
  const getContext = target.getContext.bind(target)
  target.getContext = (kind: string, options?: unknown) => {
    if (kind !== '2d') return null
    const context = getContext(kind, options)
    if (context && !context.chronologPresent) {
      const put = context.putImageData.bind(context)
      context.chronologPresent = true
      context.putImageData = (image, ...rest) => {
        shown = image
        return put(image, ...rest)
      }
    }
    return context
  }
  const size = (pointer: number, setter: 'setInt32' | 'setFloat64', w: () => number, h: () => number) => (context: AdapterContext) => (...a: number[]) => {
    const v = context.view()
    v[setter](a[pointer] ?? 0, w(), true)
    v[setter](a[pointer + 1] ?? 0, h(), true)
    return 0
  }
  const zero = (bytes: number, result = 0) => (context: AdapterContext) => (pointer: number) => {
    context.u8().fill(0, pointer, pointer + bytes)
    return result
  }
  const constant = (value: number | undefined) => () => () => value
  return {
    name: 'sdl2',
    env: { SDL_AUDIODRIVER: 'dummy', SDL_RENDER_DRIVER: 'software' },
    moduleOptions: () => ({ canvas: target, createContext: (c: Sdl2Canvas) => c.getContext('2d') }),
    imports: {
      emscripten_get_canvas_element_size: size(1, 'setInt32', () => target.width, () => target.height),
      emscripten_set_canvas_element_size: () => (_t: number, w: number, h: number) => {
        target.width = w
        target.height = h
        return 0
      },
      emscripten_get_element_css_size: size(1, 'setFloat64', () => target.width, () => target.height),
      emscripten_set_element_css_size: constant(0),
      emscripten_get_device_pixel_ratio: constant(1),
      emscripten_get_screen_size: size(0, 'setInt32', () => target.width, () => target.height),
      emscripten_get_canvas_size: (context: AdapterContext) => (w: number, h: number, fullscreen: number) => {
        const v = context.view()
        v.setInt32(w, target.width, true)
        v.setInt32(h, target.height, true)
        v.setInt32(fullscreen, 0, true)
      },
      emscripten_set_canvas_size: () => (w: number, h: number) => { target.width = w; target.height = h },
      emscripten_get_fullscreen_status: zero(276),
      emscripten_get_pointerlock_status: zero(260),
      emscripten_request_fullscreen: constant(-1),
      emscripten_request_fullscreen_strategy: constant(-1),
      emscripten_enter_soft_fullscreen: constant(-1),
      emscripten_exit_fullscreen: constant(0),
      emscripten_exit_soft_fullscreen: constant(0),
      emscripten_request_pointerlock: constant(-1),
      emscripten_exit_pointerlock: constant(0),
      emscripten_hide_mouse: constant(undefined),
      emscripten_set_window_title: constant(undefined),
    },
    save: () => ({ width: target.width, height: target.height }),
    restore(state: unknown, context: AdapterContext) {
      const s = state as { width?: unknown, height?: unknown } | null
      if (!s || !Number.isInteger(s.width) || !Number.isInteger(s.height) ||
        (s.width as number) < 0 || (s.height as number) < 0 || (s.width as number) > 16384 || (s.height as number) > 16384) {
        context.fail('invalid SDL2 canvas state')
      }
      target.width = s.width as number
      target.height = s.height as number
      shown = null
    },
    frame: () => shown && { width: shown.width, height: shown.height, rgba: shown.data },
  }
}

// Build-time rules for the same adapter.
export const sdl2Profile: AdapterProfile = {
  name: 'sdl2',
  provides: Object.keys(sdl2Adapter().imports),
  disable: [
    [/^((emscripten_)?gl[A-Z]|emscripten_webgl_|egl[A-Z]|emscripten_gl)/, 'SDL2 uses its software renderer: the canvas refuses WebGL'],
    [/^(alc?[A-Z]|emscripten_.*audio)/i, 'SDL_AUDIODRIVER=dummy: audio is never opened'],
  ],
  asm(body: string) {
    if (/AudioContext|webkitAudioContext|createScriptProcessor|audioWorklet|SDL2\.audio/.test(body)) return 'audio'
    if (/\b(Date|performance|Math\.random|navigator|fetch|XMLHttpRequest|setTimeout|setInterval|requestAnimationFrame|localStorage|location)\b/.test(body)) return null
    if (/putImageData|createImageData|SDL2\.ctx|SDL2\.image|\.style\.cursor/.test(body)) return 'display'
    return null
  },
}
