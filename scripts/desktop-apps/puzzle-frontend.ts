// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { mountHistory } from './history.ts'
import { puzzleCheckpoint } from './puzzle-checkpoint.ts'
import { puzzleTrace } from './puzzle-trace.ts'
import { classifyModule, formatReport } from './emport/classify.ts'
import { exposeWasmGlobals, wasmCheckpoint } from './emport/wasm.ts'

function replaceOnce(source: string, marker: string, replacement: string) {
  const at = source.indexOf(marker)
  if (at < 0 || source.indexOf(marker, at + marker.length) >= 0) {
    throw new Error(`Unexpected upstream puzzle frontend marker ${marker}`)
  }
  return source.slice(0, at) + replacement + source.slice(at + marker.length)
}

const frontendHooks = String.raw`
var puzzleBuild, puzzleGlobalDescriptors;
var puzzleCanSave, capturePosition;
var puzzleChanged = false, puzzleChangeQueued = false, puzzleBridgeRegistered = false;
var puzzleInput, puzzleTracing, puzzleHint = { kind: 'move' };
const puzzleMenuActions = { 5: 'new', 6: 'restart', 7: 'undo', 8: 'redo', 9: 'solve' };
const puzzleContextOptions = { alpha: false, willReadFrequently: globalThis.chronologDesktop?.connected === true };

function puzzleFlushChanges() {
    if (!puzzleBridgeRegistered || !puzzleChanged || puzzleChangeQueued) return;
    puzzleChangeQueued = true;
    queueMicrotask(() => {
        puzzleChangeQueued = false;
        if (!puzzleCanSave()) return;
        puzzleChanged = false;
        if (puzzleTracing.commit(puzzleHint)) {
            globalThis.chronologDesktop.changed();
            globalThis.chronologDesktop.announce?.(puzzleTracing.spoken(statusbar?.textContent));
        }
    });
}

function puzzleMarkChanged(code = 0) {
    if (!puzzleBridgeRegistered) return;
    if (puzzleMenuActions[code]) puzzleHint = { kind: 'menu', action: puzzleMenuActions[code] };
    if (code === 2 || code === 12) puzzleHint = { kind: 'settings', summary: 'Change game type or ID', command: 'configure' };
    if (code === 11) puzzleHint = { kind: 'settings', summary: 'Update game preferences', command: 'preferences' };
    if (code === 13) puzzleHint = { kind: 'settings', summary: 'Load a saved game', command: 'load' };
    if (code === 14) puzzleHint = { kind: 'settings', summary: 'Resize the puzzle', command: 'resize' };
    puzzleChanged = true;
    puzzleFlushChanges();
}

function puzzleStartTimer(debt = 0) {
    timer_reference = performance.now() - debt;
    const frame = now => {
        timer = window.requestAnimationFrame(frame);
        timer_callback((now - timer_reference) / 1000);
        timer_reference = now;
    };
    timer = window.requestAnimationFrame(frame);
}

function puzzleStopTimer() {
    window.cancelAnimationFrame(timer);
    timer = null;
}

function puzzleDisplay() {
    const image = (id, canvas) => {
        const { width, height } = canvas;
        const pixels = canvas.getContext('2d', puzzleContextOptions).getImageData(0, 0, width, height).data;
        return { id, width, height, pixels };
    };
    return {
        status: statusbar?.textContent ?? '',
        undo: undo_button?.disabled === false, redo: redo_button?.disabled === false,
        desc: permalink_desc?.getAttribute('href') ?? '', seed: permalink_seed?.getAttribute('href') ?? '',
        seedHidden: permalink_seed?.style.display === 'none',
        preset: menuform.elements.preset?.value ?? '',
        timer: timer == null ? null : Math.max(0, performance.now() - timer_reference),
        scale: fe_scale, colors: colours.slice(),
        surfaces: [image(-1, onscreen_canvas), image(-2, offscreen_canvas),
          ...Array.from(blitters, ([id, canvas]) => image(id, canvas))],
    };
}

function puzzleRestoreDisplay(state, surfaces) {
    puzzleStopTimer();
    blitters.clear();
    for (const { id, width, height, pixels } of surfaces) {
        const canvas = id === -1 ? onscreen_canvas : id === -2 ? offscreen_canvas : document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', puzzleContextOptions);
        const image = context.createImageData(width, height);
        image.data.set(pixels);
        context.putImageData(image, 0, 0);
        if (id >= 0) blitters.set(id, canvas);
    }
    const dpr = window.devicePixelRatio || 1;
    if (resizable_div !== null) resizable_div.style.width = onscreen_canvas.width / dpr + 'px';
    else {
        onscreen_canvas.style.width = onscreen_canvas.width / dpr + 'px';
        onscreen_canvas.style.height = onscreen_canvas.height / dpr + 'px';
    }
    fe_scale = state.scale;
    ctx.setTransform(fe_scale, 0, 0, fe_scale, 0, 0);
    colours = state.colors;
    document.documentElement.style.setProperty('--puzzle-background', colours[0]);
    if (statusbar) statusbar.textContent = state.status;
    disable_menu_item(undo_button, !state.undo);
    disable_menu_item(redo_button, !state.redo);
    if (permalink_desc) permalink_desc.setAttribute('href', state.desc);
    if (permalink_seed) {
        permalink_seed.setAttribute('href', state.seed);
        permalink_seed.style.display = state.seedHidden ? 'none' : '';
    }
    if (menuform.elements.preset) menuform.elements.preset.value = state.preset;
    if (state.timer !== null) puzzleStartTimer(state.timer);
    onscreen_canvas.focus();
}

function puzzleRegisterBridge() {
    const bridge = globalThis.chronologDesktop;
    if (bridge?.connected !== true || puzzleBridgeRegistered) return;
    const wasm = (${wasmCheckpoint})(wasmMemory, wasmExports, puzzleGlobalDescriptors, updateMemoryViews);
    const name = document.querySelector('h1')?.textContent ?? 'Puzzle';
    puzzleTracing = (${puzzleTrace})({
        name, ready: puzzleCanSave,
        read(fifteen) {
            // The upstream serializers allocate and use their C stack. Preserve
            // the live machine around these observational reads.
            const snapshot = wasm.save();
            try { return puzzleInput.read(fifteen); }
            finally { wasm.restore(snapshot.memory, snapshot.globals); }
        },
        click(x, y, button, width, height) {
            if (width && height) {
                x = Math.floor((x + 1) * onscreen_canvas.width / (fe_scale * (width + 1)));
                y = Math.floor((y + 1) * onscreen_canvas.height / (fe_scale * (height + 1)));
            }
            puzzleHint = { kind: 'pointer', x, y, button, drag: false };
            puzzleInput.mousedown(x, y, button);
            puzzleInput.mouseup(x, y, button);
        },
        menu(action) { command(Number(Object.keys(puzzleMenuActions).find(code => puzzleMenuActions[code] === action))); },
        key(key, location, shift, ctrl) {
            puzzleHint = { kind: 'key', key, location, shift, ctrl };
            puzzleInput.key(0, key, '', location, shift, ctrl);
        },
    });
    puzzleTracing.reset();
    puzzleTracing.hear(statusbar?.textContent);
    bridge.register((${puzzleCheckpoint})({
        build: puzzleBuild, wasm, ready: puzzleCanSave, display: puzzleDisplay,
        restoreDisplay(state, surfaces) {
            puzzleRestoreDisplay(state, surfaces);
            puzzleTracing.reset(true);
            puzzleTracing.hear(statusbar?.textContent);
        },
        label: () => name, describe: puzzleTracing.describe, observe: puzzleTracing.observe, perform: puzzleTracing.perform,
    }));
    puzzleBridgeRegistered = true;
    puzzleChanged = false;
}
`

const standaloneHistory = String.raw`
    if (globalThis.chronologDesktop?.connected !== true) {
        capturePosition = (${mountHistory})({
            container: document.querySelector('.game-nav'),
            ready: () => puzzleCanSave(),
            identity: value => value.replace(/^(TIME|UI) *:.*$/gm, ''),
            save() {
                const ptr = get_save_file();
                try { return UTF8ToString(ptr); } finally { free_save_file(ptr); }
            },
            restore(value) {
                const bytes = new TextEncoder().encode(value);
                let pos = 0;
                savefile_read_callback = (buf, len) => {
                    if (pos + len > bytes.length) return false;
                    writeArrayToMemory(bytes.subarray(pos, pos + len), buf);
                    pos += len;
                    return true;
                };
                try { load_game(); } finally { savefile_read_callback = null; }
            },
        });
    }
`

export async function patchPuzzleFrontend(source: string) {
  const pre = join(source, 'emccpre.js')
  const lib = join(source, 'emcclib.js')
  const engine = join(source, 'emcc.c')
  let [frontend, library, c] = await Promise.all([readFile(pre, 'utf8'), readFile(lib, 'utf8'), readFile(engine, 'utf8')])
  const load = "var load_game = Module.cwrap('load_game', 'void', []);"
  frontend = replaceOnce(frontend, load, load + String.raw`
    puzzleInput = { mousedown, mouseup, key, read(fifteen) {
        const savePointer = get_save_file();
        const textPointer = fifteen ? Module._get_text_format() : 0;
        try {
            return { save: UTF8ToString(savePointer), text: textPointer ? UTF8ToString(textPointer) : '' };
        } finally {
            if (textPointer) Module._free_text_format(textPointer);
            free_save_file(savePointer);
        }
    } };
` + standaloneHistory)
  const down = 'if (mousedown(xy.x, xy.y, logbutton))'
  frontend = replaceOnce(frontend, down, 'puzzleHint = { kind: "pointer", x: Math.trunc(xy.x), y: Math.trunc(xy.y), button: logbutton, drag: false };\n        ' + down)
  const drag = 'if (mousemove(xy.x, xy.y, down))'
  frontend = replaceOnce(frontend, drag, 'if (puzzleHint.kind === "pointer") puzzleHint.drag = true;\n            ' + drag)
  frontend = replaceOnce(frontend, 'button_phys2log[event.button] = null;',
    'button_phys2log[event.button] = null;\n            puzzleFlushChanges();')
  const keydown = 'if (key(event.keyCode, event.key, event.char, event.location,'
  frontend = replaceOnce(frontend, keydown, 'puzzleHint = { kind: "key", key: event.key, location: event.location, shift: event.shiftKey, ctrl: event.ctrlKey };\n        ' + keydown)
  frontend = replaceOnce(frontend, 'resize_ybase = null;\n                onscreen_canvas.focus()',
    'resize_ybase = null;\n                puzzleMarkChanged(14);\n                onscreen_canvas.focus()')
  frontend = replaceOnce(frontend, 'restore_puzzle_size();\n                    onscreen_canvas.focus()',
    'restore_puzzle_size();\n                    puzzleMarkChanged(14);\n                    onscreen_canvas.focus()')
  const post = '\n}\n\nfunction post_init() {'
  frontend = replaceOnce(frontend, post, '\n    puzzleCanSave = () => dlg_dimmer === null && !buttons_down() && resize_xbase == null && !restore_pending;' + post)
  const show = 'document.getElementById("puzzle").style.display = "";'
  frontend = replaceOnce(frontend, show, show + '\n    queueMicrotask(puzzleRegisterBridge);')

  const moved = 'js_enable_undo_redo: function(undo, redo) {'
  library = replaceOnce(library, moved, 'js_chronolog_changed: function(code) { puzzleMarkChanged(code); },\n    ' + moved +
    '\n        if (capturePosition) capturePosition();')
  const timerRegion = /js_activate_timer: function\(\) \{[\s\S]*?js_deactivate_timer: function\(\) \{[\s\S]*?\n    \},/
  const timer = library.match(timerRegion)?.[0]
  if (!timer) throw new Error('Upstream puzzle timer API changed')
  library = replaceOnce(library, timer, 'js_activate_timer: function() { puzzleStartTimer(); },\n    js_deactivate_timer: function() { puzzleStopTimer(); },')
  const savePrefs = 'js_save_prefs: function(buf) {'
  library = replaceOnce(library, savePrefs, savePrefs + '\n        if (globalThis.chronologDesktop?.connected === true) return;')
  const loadPrefs = '// Load saved preferences if they exist.'
  library = replaceOnce(library, loadPrefs, loadPrefs + '\n        if (globalThis.chronologDesktop?.connected === true) return;')

  const declare = 'static void save_prefs(midend *me);'
  c = replaceOnce(c, declare, declare + '\nextern void js_chronolog_changed(int code);')
  const pointer = 'handled = midend_process_key(me, x, y, button) != PKR_UNUSED;'
  if (c.split(pointer).length !== 4) throw new Error('Upstream puzzle pointer API changed')
  c = c.replaceAll(pointer, 'const int result = midend_process_key(me, x, y, button);\n' +
    '    if (result == PKR_SOME_EFFECT) js_chronolog_changed(0);\n    handled = result != PKR_UNUSED;')
  const key = 'process_key_result = midend_process_key(me, 0, 0, keyevent);'
  c = replaceOnce(c, key, key + '\n        if (process_key_result == PKR_SOME_EFFECT) js_chronolog_changed(0);')
  c = replaceOnce(c, 'save_prefs(me);\n        } else {', 'save_prefs(me);\n            js_chronolog_changed(11);\n        } else {')
  c = replaceOnce(c, 'js_dialog_cleanup();\n        }\n    } else {', 'js_dialog_cleanup();\n            js_chronolog_changed(12);\n        }\n    } else {')
  const start = c.indexOf('void command(int n)\n{')
  const end = c.indexOf('char *get_text_format(void)\n{')
  if (start < 0 || end <= start) throw new Error('Upstream puzzle command API changed')
  c = c.slice(0, start) + c.slice(start, end).replaceAll('post_move();',
    'if (n != 3 && n != 4) js_chronolog_changed(n);\n        post_move();') + c.slice(end)
  c = replaceOnce(c, 'update_permalinks();\n        post_move();\n    }\n}',
    'update_permalinks();\n        post_move();\n        js_chronolog_changed(13);\n    }\n}')
  const context = "getContext('2d', { alpha: false })"
  const frequent = "getContext('2d', puzzleContextOptions)"
  await Promise.all([
    writeFile(pre, frontendHooks + frontend.replaceAll(context, frequent)),
    writeFile(lib, library.replaceAll(context, frequent)),
    writeFile(engine, c),
  ])
}

// The puzzle adapter saves what the frontend's js_* library touches. Any
// other import must be one the capture knows, or the build stops.
const puzzleFrontend = { name: 'puzzle-frontend', keep: [[/^js_/, 'Puzzle frontend: the adapter saves canvases, timer and controls'] as [RegExp, string]] }

export function embedPuzzleExecutable(js: string, wasm: Uint8Array) {
  const { binary, globals } = exposeWasmGlobals(wasm)
  const report = classifyModule({ wasm: binary, glue: js, adapters: [puzzleFrontend] })
  if (report.blockers.length || report.guarded.length) {
    throw new Error(`Unclassified puzzle imports\n${formatReport(report)}`)
  }
  const build = createHash('sha256').update(binary).update(js).digest('hex')
  const runtime = `var wasmBinary = Uint8Array.from(atob('${binary.toString('base64')}'), byte => byte.charCodeAt(0));\n` +
    `puzzleBuild = '${build}'; puzzleGlobalDescriptors = ${JSON.stringify(globals)};`
  return replaceOnce(js, 'var wasmBinary;', runtime)
}
