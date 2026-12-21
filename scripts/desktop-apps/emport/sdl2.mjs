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
/**
 * @typedef {object} EmportAdapter
 * @property {string} name
 * @property {Record<string, string>} env
 * @property {(context?: any) => Record<string, any>} moduleOptions
 * @property {Record<string, (context: any) => (...args: any[]) => any>} imports
 * @property {(context?: any) => any} save
 * @property {(state: any, context: any) => void} restore
 * @property {(context?: any) => { width: number, height: number, rgba: any } | null} frame
 */
/** @returns {EmportAdapter} */
export function sdl2Adapter(/** @type {{ canvas?: any, width?: number, height?: number }} */ { canvas, width = 640, height = 480 } = {}) {
  let shown = null
  if (!canvas) {
    // Headless canvas for workers, tests and replay experiments.
    const context = {
      createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData() {}, drawImage() {}, fillRect() {}, clearRect() {}, save() {}, restore() {}, setTransform() {},
    }
    canvas = {
      width, height, style: {}, addEventListener() {}, removeEventListener() {}, focus() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: canvas.width, height: canvas.height }),
      getContext: kind => kind === '2d' ? context : null,
    }
  }
  // SDL2 presents with putImageData on a 2D context. WebGL contexts are
  // refused so SDL keeps its software renderer.
  const getContext = canvas.getContext.bind(canvas)
  canvas.getContext = (kind, options) => {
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
  const size = (pointer, setter, w, h) => context => (...a) => {
    const v = context.view()
    v[setter](a[pointer], w(), true)
    v[setter](a[pointer + 1], h(), true)
    return 0
  }
  const zero = (bytes, result = 0) => context => pointer => {
    context.u8().fill(0, pointer, pointer + bytes)
    return result
  }
  const constant = value => () => () => value
  return {
    name: 'sdl2',
    env: { SDL_AUDIODRIVER: 'dummy', SDL_RENDER_DRIVER: 'software' },
    moduleOptions: () => ({ canvas, createContext: target => target.getContext('2d') }),
    imports: {
      emscripten_get_canvas_element_size: size(1, 'setInt32', () => canvas.width, () => canvas.height),
      emscripten_set_canvas_element_size: () => (target, w, h) => {
        canvas.width = w
        canvas.height = h
        return 0
      },
      emscripten_get_element_css_size: size(1, 'setFloat64', () => canvas.width, () => canvas.height),
      emscripten_set_element_css_size: constant(0),
      emscripten_get_device_pixel_ratio: constant(1),
      emscripten_get_screen_size: size(0, 'setInt32', () => canvas.width, () => canvas.height),
      emscripten_get_canvas_size: context => (w, h, fullscreen) => {
        const v = context.view()
        v.setInt32(w, canvas.width, true)
        v.setInt32(h, canvas.height, true)
        v.setInt32(fullscreen, 0, true)
      },
      emscripten_set_canvas_size: () => (w, h) => { canvas.width = w; canvas.height = h },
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
    save: () => ({ width: canvas.width, height: canvas.height }),
    restore(state, context) {
      if (!state || !Number.isInteger(state.width) || !Number.isInteger(state.height) ||
        state.width < 0 || state.height < 0 || state.width > 16384 || state.height > 16384) {
        context.fail('invalid SDL2 canvas state')
      }
      canvas.width = state.width
      canvas.height = state.height
      shown = null
    },
    frame: () => shown && { width: shown.width, height: shown.height, rgba: shown.data },
  }
}

// Build-time rules for the same adapter.
export const sdl2Profile = {
  name: 'sdl2',
  provides: Object.keys(sdl2Adapter().imports),
  disable: [
    [/^((emscripten_)?gl[A-Z]|emscripten_webgl_|egl[A-Z]|emscripten_gl)/, 'SDL2 uses its software renderer: the canvas refuses WebGL'],
    [/^(alc?[A-Z]|emscripten_.*audio)/i, 'SDL_AUDIODRIVER=dummy: audio is never opened'],
  ],
  asm(body) {
    if (/AudioContext|webkitAudioContext|createScriptProcessor|audioWorklet|SDL2\.audio/.test(body)) return 'audio'
    if (/\b(Date|performance|Math\.random|navigator|fetch|XMLHttpRequest|setTimeout|setInterval|requestAnimationFrame|localStorage|location)\b/.test(body)) return null
    if (/putImageData|createImageData|SDL2\.ctx|SDL2\.image|\.style\.cursor/.test(body)) return 'display'
    return null
  },
}
