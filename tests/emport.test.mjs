import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import binaryen from 'binaryen'
import { emscriptenCapture } from '../scripts/desktop-apps/emport/capture.mjs'
import { asmConsts, classifyAsm, classifyModule, exportNames, formatReport, importNames } from '../scripts/desktop-apps/emport/classify.mjs'
import { emscriptenInstances } from '../scripts/desktop-apps/emport/process.mjs'
import { sdl2Adapter, sdl2Profile } from '../scripts/desktop-apps/emport/sdl2.mjs'
import { exposeWasmGlobals } from '../scripts/desktop-apps/emport/wasm.mjs'
import { replayableProcess } from '../packages/wasm-os/src/interaction.mjs'
import { runCapturedPage } from '../scripts/desktop-apps/emport/page.mjs'
import { present } from './present.mjs'

// A small program shaped like Emscripten output: main() registers input
// handlers and a main loop, and each frame reads the clock and randomness.
// Frame 5 grows memory. missiles() calls an import nobody classified.
const wat = `(module
  (import "env" "emscripten_get_now" (func $now (result f64)))
  (import "wasi_snapshot_preview1" "random_get" (func $random (param i32 i32) (result i32)))
  (import "env" "emscripten_set_main_loop" (func $loop (param i32 i32 i32)))
  (import "env" "emscripten_set_keydown_callback_on_thread" (func $onKey (param i32 i32 i32 i32 i32) (result i32)))
  (import "env" "emscripten_set_mousedown_callback_on_thread" (func $onMouse (param i32 i32 i32 i32 i32) (result i32)))
  (import "env" "emscripten_resize_heap" (func $resize (param i32) (result i32)))
  (import "env" "launch_missiles" (func $missiles))
  (memory (export "memory") 1 100)
  (table (export "__indirect_function_table") 4 funcref)
  (elem (i32.const 1) $frame $key $mouse)
  (global $sp (mut i32) (i32.const 4096))
  (global $count (mut i32) (i32.const 0))
  (global $acc (mut i64) (i64.const 0))
  (func (export "main") (result i32)
    (drop (call $onKey (i32.const 2) (i32.const 7) (i32.const 0) (i32.const 2) (i32.const 0)))
    (drop (call $onMouse (i32.const 0) (i32.const 9) (i32.const 0) (i32.const 3) (i32.const 0)))
    (call $loop (i32.const 1) (i32.const 0) (i32.const 1))
    (i32.const 0))
  (func $frame
    (global.set $count (i32.add (global.get $count) (i32.const 1)))
    (f64.store (i32.const 8192) (call $now))
    (drop (call $random (i32.const 8200) (i32.const 4)))
    (global.set $acc (i64.add (i64.mul (global.get $acc) (i64.const 31))
      (i64.extend_i32_u (i32.add (i32.load (i32.const 8200)) (i32.load (i32.const 8204))))))
    (if (i32.eq (global.get $count) (i32.const 5)) (then
      (drop (memory.grow (i32.const 1)))
      (i32.store (i32.const 65540) (i32.const 77)))))
  (func $key (param i32 i32 i32) (result i32)
    (i32.store (i32.const 8204) (i32.add (i32.load (i32.const 8204)) (i32.load offset=24 (local.get 1))))
    (i32.const 1))
  (func $mouse (param i32 i32 i32) (result i32)
    (i32.store (i32.const 8208) (i32.add (i32.load (i32.const 8208)) (i32.load offset=40 (local.get 1))))
    (i32.const 1))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "missiles") (call $missiles)))`
const source = (() => {
  const module = binaryen.parseText(wat)
  try { return Buffer.from(module.emitBinary()) } finally { module.dispose() }
})()
const { binary, globals } = exposeWasmGlobals(source)
const report = classifyModule({ wasm: binary })
const build = createHash('sha256').update(binary).digest('hex')

// Stands in for Emscripten glue: wall-clock and crypto imports, the
// instantiateWasm hook, preRun and main().
async function fakeGlue(Module) {
  const nondeterministic = {
    emscripten_get_now: () => performance.now(),
    random_get: (pointer, length) => { crypto.getRandomValues(new Uint8Array(exports.memory.buffer, pointer, length)); return 0 },
    emscripten_set_main_loop: () => { throw new Error('the browser main loop must not run') },
    emscripten_resize_heap: () => 0,
    launch_missiles: () => {},
  }
  /** @type {any} */ // the instance's exports, set by instantiateWasm below
  let exports
  Module.refreshes = 0
  await new Promise((/** @type {(value?: unknown) => void} */ resolve) => Module.instantiateWasm({ env: nondeterministic, wasi_snapshot_preview1: nondeterministic },
    instance => { exports = instance.exports; Module.refreshes++; resolve() }))
  for (const hook of [Module.preRun ?? []].flat()) hook(Module)
  try { exports.main() } catch (error) { if (error !== 'unwind') throw error }
  return Module
}

async function boot({ seed = 7, plan = report.plan } = {}) {
  const capture = emscriptenCapture({ build, binary, globals, plan, seed, frameMs: 20, callStepMs: 0.5 })
  const Module = await capture.start(fakeGlue)
  return { capture, Module, memory: () => new DataView(capture.exports.memory.buffer) }
}
const script = [
  [{ type: 'keydown', code: 'KeyA', key: 'a' }],
  [{ type: 'mousedown', x: 10, y: 4, button: 0 }],
  [{ type: 'keyup', code: 'KeyA', key: 'a' }, { type: 'keydown', code: 'KeyB', key: 'b' }],
  [], [], [{ type: 'mousedown', x: 3, y: 1 }], [], [],
]

test('a captured module replays its tape and resumes from a checkpoint in a fresh instance', async () => {
  const a = await boot()
  let early, late
  for (const [index, events] of script.entries()) {
    if (index === 3) early = a.capture.save()
    if (index === 6) late = a.capture.save()
    a.capture.frame(events)
    assert.equal(a.memory().getFloat64(8192, true), (index + 1) * 20 + 0.5, 'clock comes from the frame number')
  }
  assert.equal(a.memory().getUint32(8204, true), 65 + 66)
  assert.equal(a.memory().getUint32(8208, true), 13)
  assert.equal(a.memory().getUint32(65540, true), 77)
  const final = await a.capture.stateDigest()
  assert.match(final, /^[0-9a-f]{64}$/)

  const replayed = await boot()
  for (const { events } of a.capture.tape) replayed.capture.frame(events)
  assert.equal(await replayed.capture.stateDigest(), final, 'the input tape reproduces the state')

  const resumed = await boot()
  assert.equal(resumed.capture.restore(early), null)
  assert.equal(resumed.capture.frameNumber, 3)
  for (const events of script.slice(3)) resumed.capture.frame(events)
  assert.equal(await resumed.capture.stateDigest(), final, 'a fresh instance resumes from the checkpoint')

  const grown = await boot()
  const refreshes = grown.Module.refreshes
  grown.capture.restore(late)
  assert.equal(grown.capture.exports.memory.buffer.byteLength, 2 * 65536)
  assert.equal(grown.Module.refreshes, refreshes + 1, 'the glue refreshes its heap views after growth')
  assert.equal(grown.memory().getUint32(65540, true), 77)
  assert.deepEqual(grown.capture.save(), late)
  for (const events of script.slice(6)) grown.capture.frame(events)
  assert.equal(await grown.capture.stateDigest(), final)

  const other = await boot({ seed: 8 })
  for (const events of script) other.capture.frame(events)
  assert.notEqual(await other.capture.stateDigest(), final, 'randomness comes from the saved seed')
})

test('rejected checkpoints, events and traps leave a recoverable instance', async () => {
  const a = await boot()
  a.capture.frame(script[0])
  const saved = a.capture.save({ note: 'first' })
  a.capture.frame(script[1])
  const before = await a.capture.stateDigest()
  const foreign = saved.slice()
  const at = new TextDecoder().decode(foreign.subarray(0, 512)).indexOf('"build":"') + 9
  foreign[at] = foreign[at] === 48 ? 49 : 48
  assert.throws(() => a.capture.restore(foreign), /different build/, 'a checkpoint from another build is refused')
  assert.throws(() => a.capture.restore(saved.subarray(0, saved.length - 1)), /truncated checkpoint|trailing/)
  assert.throws(() => a.capture.restore(saved, app => { if (app.note !== 'other') throw new Error('wrong app state') }), /wrong app state/)
  assert.throws(() => a.capture.frame([{ type: 'keydown', code: 'K'.repeat(40) }]), /at most 31 bytes/)
  assert.throws(() => a.capture.frame([{ type: 'touchstart' }]), /unsupported input event/)
  assert.equal(a.capture.frameNumber, 2)
  assert.equal(await a.capture.stateDigest(), before, 'rejected input changes nothing')

  assert.throws(() => a.capture.frame([], () => a.capture.save()), /inside a frame/)
  assert.throws(() => a.capture.frame([]), /earlier frame failed/, 'a failed frame stops the instance')
  assert.deepEqual(a.capture.restore(saved), { note: 'first' })
  assert.throws(() => a.capture.frame([], () => a.capture.exports.missiles()), /env\.launch_missiles \(unknown\) was called/,
    'an unclassified import traps when called')
  assert.throws(() => a.capture.save(), /earlier frame failed/)
  a.capture.restore(saved)
  a.capture.frame(script[1])
  assert.equal(await a.capture.stateDigest(), before, 'a checkpoint replaces the failed state')
})

test('the convertibility check names every import and refuses shared state', () => {
  assert.equal(report.verdict, 'guarded')
  const category = Object.fromEntries(report.imports.map(entry => [entry.name, entry.category]))
  assert.deepEqual(category, {
    'env.emscripten_get_now': 'clock', 'wasi_snapshot_preview1.random_get': 'random',
    'env.emscripten_set_main_loop': 'mainloop', 'env.emscripten_set_keydown_callback_on_thread': 'html5',
    'env.emscripten_set_mousedown_callback_on_thread': 'html5', 'env.emscripten_resize_heap': 'memory',
    'env.launch_missiles': 'unknown',
  })
  assert.match(formatReport(report), /traps if called: env\.launch_missiles\nverdict: guarded$/)

  const threaded = binaryen.parseText('(module (import "env" "memory" (memory 1 1 shared)) (func (export "f")))')
  threaded.setFeatures(binaryen.Features.All)
  const shared = classifyModule({ wasm: threaded.emitBinary() })
  threaded.dispose()
  assert.equal(shared.verdict, 'not convertible')
  assert.match(shared.blockers.join('\n'), /env\.memory \(memory\)/)

  const glue = 'function assignWasmExports(wasmExports){_main=Module["_main"]=wasmExports["ra"];' +
    '__emscripten_stack_alloc=wasmExports["ta"];memory=wasmMemory=wasmExports["Y"];__indirect_function_table=wasmExports["_"]}' +
    'var wasmImports={a:___assert_fail,b:_emscripten_get_now,c:_js_canvas_draw};' +
    'var ASM_CONSTS={1024:($0)=>{var s="}{,";SDL2.ctx.putImageData(SDL2.image,0,0)},2048:()=>{return Date.now()},' +
    '3072:($0,$1)=>{return HEAPU8[$0]+$1},4096:()=>{SDL2.audioContext=new AudioContext}};'
  assert.deepEqual(importNames(glue), { a: '__assert_fail', b: 'emscripten_get_now', c: 'js_canvas_draw' })
  assert.deepEqual(exportNames(glue), { main: 'ra', _emscripten_stack_alloc: 'ta', memory: 'Y', __indirect_function_table: '_' })
  const blocks = asmConsts(glue)
  assert.deepEqual(Object.keys(blocks), ['1024', '2048', '3072', '4096'])
  assert.equal(blocks[1024], '($0)=>{var s="}{,";SDL2.ctx.putImageData(SDL2.image,0,0)}')
  assert.deepEqual(Object.values(blocks).map(body => classifyAsm(body, [sdl2Profile])), ['display', 'impure', 'pure', 'audio'])
  assert.equal(classifyAsm('()=>{document.body.remove()}'), 'review')
})

test('the SDL2 adapter owns canvas queries, refuses WebGL and shows the presented frame', () => {
  const adapter = sdl2Adapter({ width: 8, height: 6 })
  const memory = new WebAssembly.Memory({ initial: 1 })
  const context = { view: () => new DataView(memory.buffer), u8: () => new Uint8Array(memory.buffer), fail: message => { throw new Error(message) } }
  const { canvas } = adapter.moduleOptions(context)
  assert.equal(canvas.getContext('webgl2'), null)
  adapter.imports.emscripten_set_canvas_element_size(context)(0, 320, 200)
  assert.equal(adapter.imports.emscripten_get_canvas_element_size(context)(0, 16, 20), 0)
  assert.deepEqual([context.view().getInt32(16, true), context.view().getInt32(20, true)], [320, 200])
  adapter.imports.emscripten_get_element_css_size(context)(0, 24, 32)
  assert.equal(context.view().getFloat64(32, true), 200)
  assert.equal(adapter.frame(context), null)
  const draw = canvas.getContext('2d')
  const image = draw.createImageData(2, 1)
  image.data.set([1, 2, 3, 255, 4, 5, 6, 255])
  draw.putImageData(image, 0, 0)
  assert.deepEqual([...present(adapter.frame(context)).rgba], [1, 2, 3, 255, 4, 5, 6, 255])
  assert.deepEqual(adapter.save(context), { width: 320, height: 200 })
  assert.throws(() => adapter.restore({ width: -1, height: 2 }, context), /invalid SDL2 canvas state/)
  adapter.restore({ width: 64, height: 48 }, context)
  assert.deepEqual([canvas.width, canvas.height, adapter.frame(context)], [64, 48, null])
  const gl = classifyModule({ wasm: binaryen.parseText('(module (import "env" "glDrawArrays" (func (param i32 i32 i32))) (memory (export "memory") 1))').emitBinary(), adapters: [sdl2Profile] })
  assert.deepEqual(gl.imports.map(entry => [entry.category, entry.action]), [['disabled', 'disabled']])
  assert.equal(gl.verdict, 'convertible')
})

test('replay experiments open fresh captured instances that rest without effects', async () => {
  const opened = []
  const process = replayableProcess({
    build, surface: 'emport-fixture',
    open: emscriptenInstances(async () => {
      const instance = await boot()
      opened.push(instance)
      return { capture: instance.capture }
    }, { maxFrames: 10 }),
  })
  const start = await boot()
  start.capture.frame(script[0])
  const checkpoint = { build, state: start.capture.save() }
  const idle = await process.experiment({ checkpoint, actions: [{ frames: 2 }, { frames: 2 }], swap: true })
  assert.equal(idle.outcome, 'matched')
  assert.equal(idle.cost, 8)
  const keys = await process.experiment({ checkpoint, swap: true, actions: [
    { events: [{ type: 'keydown', code: 'KeyC', key: 'c' }] }, { events: [{ type: 'keydown', code: 'KeyD', key: 'd' }] }] })
  assert.equal(keys.outcome, 'different', 'key order reaches the accumulated state')
  await assert.rejects(process.experiment({ checkpoint, actions: [{ frames: 11 }] }), /a command is/)
  assert.equal(opened.length, 5)
})

test('a restored window shows its point and runs frames again only after local input', async () => {
  const listeners = {}
  const canvas = { width: 320, height: 200, after() {}, focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 200 }),
    addEventListener: (type, fn) => { listeners[type] = fn } }
  let clock = 0, callbacks = []
  const tick = (ms = 1000 / 60) => { clock += ms; const due = callbacks; callbacks = []; for (const fn of due) fn(clock) }
  const frames = []
  const capture = { frameNumber: 0, exited: null, start: async () => {}, save: () => new Uint8Array([1]),
    frame(events) { capture.frameNumber++; frames.push(events.map(e => e.type)) },
    restore(bytes) { capture.frameNumber = 100 + bytes[0] } }
  /** @type {any} */ // the page's host, set by register below
  let registered
  const saved = { document: globalThis.document, raf: globalThis.requestAnimationFrame, now: performance.now, desktop: globalThis.chronologDesktop }
  globalThis.document = /** @type {any} */ ({ createElement: () => ({ setAttribute() {}, textContent: '' }) }) // a stub: only createElement
  globalThis.requestAnimationFrame = fn => callbacks.push(fn)
  performance.now = () => clock
  globalThis.chronologDesktop = { register: host => { registered = host }, changed() {} }
  try {
    await runCapturedPage({ capture, factory: null, canvas, label: 'test' })
    for (let i = 0; i < 3; i++) tick()
    assert.equal(frames.length, 3, 'the program runs for the device that opened it')
    const deflated = new Uint8Array(await new Response(new Blob([new Uint8Array([7])]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer())
    await registered.restore(deflated)
    assert.equal(capture.frameNumber, 107)
    for (let i = 0; i < 30; i++) tick()
    assert.equal(frames.length, 3, 'a restored point is shown, not run')
    assert.equal(callbacks.length, 0, 'and no frame loop is left waiting')
    listeners.mousemove({ clientX: 5, clientY: 5 })
    tick()
    assert.equal(frames.length, 3, 'a pointer passing over is not input')
    listeners.keydown({ code: 'KeyA', key: 'a', keyCode: 65, location: 0, preventDefault() {} })
    listeners.keydown({ code: 'KeyB', key: 'b', keyCode: 66, location: 0, preventDefault() {} })
    assert.equal(callbacks.length, 1, 'input schedules one frame loop')
    tick()
    assert.deepEqual(frames[3], ['mousemove', 'keydown', 'text', 'keydown', 'text'], 'the next frame takes the queued input')
    assert.equal(frames.length, 4, 'from the restored frame, without a burst of missed frames')
    for (let i = 0; i < 2; i++) tick()
    assert.equal(frames.length, 6)
  } finally {
    globalThis.document = saved.document
    globalThis.requestAnimationFrame = saved.raf
    performance.now = saved.now
    globalThis.chronologDesktop = saved.desktop
  }
})
