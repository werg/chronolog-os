// SPDX-License-Identifier: MIT
// Build-time convertibility check. Every import of an Emscripten module gets
// one category; the runtime (capture.ts) implements or traps each category.
import { parseWasm } from './wasm.ts'

// Categories the capture keeps, replaces or traps. A trap stops the program
// with a diagnostic only if the import is actually called.
export const categories = {
  pure: ['keep', 'Deterministic Emscripten runtime helper'],
  output: ['keep', 'Writes to the console only'],
  memory: ['keep', 'Grows or copies linear memory'],
  fs: ['keep', 'Emscripten MEMFS; files and open descriptors are checkpointed, stat times are hidden'],
  clock: ['shim', 'Logical clock derived from the frame number'],
  random: ['shim', 'Seeded generator saved in the checkpoint'],
  environment: ['shim', 'Fixed environment and arguments'],
  mainloop: ['shim', 'Main loop, timers and animation frames run only at host frames'],
  html5: ['shim', 'Input callbacks are recorded and fed from the input tape'],
  asm: ['shim', 'Inline JavaScript checked per code block'],
  adapter: ['shim', 'Supplied by a runtime-family adapter'],
  frontend: ['keep', 'Application frontend import; its adapter saves the host state it touches'],
  disabled: ['disabled', 'Unreachable under the adapter configuration; traps if called'],
  display: ['trap', 'Canvas and window queries need a runtime-family adapter'],
  gl: ['trap', 'WebGL objects live outside linear memory and cannot be checkpointed'],
  audio: ['trap', 'Audio runs on a host clock'],
  network: ['trap', 'Network access is an external effect'],
  threads: ['trap', 'Threads share memory with another agent'],
  async: ['trap', 'Asyncify or host waits suspend the Wasm stack'],
  storage: ['trap', 'Persistent browser storage is an external effect'],
  'host-object': ['trap', 'JavaScript object handles are not part of linear memory'],
  'dynamic-link': ['trap', 'Dynamically loaded code is not part of the build'],
  timer: ['trap', 'Host timers fire on wall-clock time'],
  unknown: ['trap', 'Not classified; add a rule or an adapter before relying on it'],
}

const exact = {
  clock: ['emscripten_get_now', 'emscripten_date_now', 'emscripten_get_now_res', '_emscripten_get_now_is_monotonic',
    'emscripten_get_now_is_monotonic', 'clock_time_get', 'clock_res_get', '_tzset_js', '_localtime_js', '_gmtime_js',
    '_mktime_js', '_timegm_js'],
  random: ['random_get', 'getentropy', 'emscripten_random'],
  environment: ['environ_get', 'environ_sizes_get', 'args_get', 'args_sizes_get'],
  mainloop: ['emscripten_set_main_loop', 'emscripten_set_main_loop_arg', 'emscripten_cancel_main_loop',
    'emscripten_pause_main_loop', 'emscripten_resume_main_loop', 'emscripten_set_main_loop_timing',
    'emscripten_get_main_loop_timing', 'emscripten_set_timeout', 'emscripten_set_timeout_loop', 'emscripten_set_interval',
    'emscripten_set_immediate', 'emscripten_set_immediate_loop', 'emscripten_async_call', 'emscripten_request_animation_frame',
    'emscripten_request_animation_frame_loop', 'emscripten_clear_timeout', 'emscripten_clear_interval',
    'emscripten_clear_immediate', 'emscripten_cancel_animation_frame'],
  html5: ['emscripten_html5_remove_all_event_listeners', 'emscripten_get_num_gamepads', 'emscripten_sample_gamepad_data',
    'emscripten_get_gamepad_status'],
  memory: ['emscripten_resize_heap', 'emscripten_get_heap_max', 'emscripten_memcpy_js', '_emscripten_memcpy_js',
    'emscripten_memcpy_big', 'emscripten_notify_memory_growth'],
  pure: ['abort', '_abort_js', '__assert_fail', 'exit', 'proc_exit', '_emscripten_throw_longjmp', 'emscripten_throw_longjmp',
    '__resumeException', 'llvm_eh_typeid_for', '_emscripten_runtime_keepalive_clear', '_emscripten_system',
    '__handle_stack_overflow', '__call_sighandler', '_emscripten_fs_load_embedded_files', 'emscripten_exit_with_live_runtime',
    'emscripten_force_exit', 'sched_yield', '_emscripten_get_progname', 'emscripten_has_asyncify', 'segfault', 'alignfault',
    'emscripten_get_compiler_setting'],
  output: ['emscripten_console_log', 'emscripten_console_warn', 'emscripten_console_error', 'emscripten_console_trace',
    '_emscripten_out', '_emscripten_err', '_emscripten_dbg', 'emscripten_out', 'emscripten_err', 'emscripten_dbg',
    'emscripten_log'],
  display: ['emscripten_get_canvas_element_size', 'emscripten_set_canvas_element_size', 'emscripten_get_element_css_size',
    'emscripten_set_element_css_size', 'emscripten_get_device_pixel_ratio', 'emscripten_get_screen_size',
    'emscripten_get_fullscreen_status', 'emscripten_request_fullscreen', 'emscripten_request_fullscreen_strategy',
    'emscripten_enter_soft_fullscreen', 'emscripten_exit_fullscreen', 'emscripten_exit_soft_fullscreen',
    'emscripten_request_pointerlock', 'emscripten_exit_pointerlock', 'emscripten_get_pointerlock_status',
    'emscripten_hide_mouse', 'emscripten_set_window_title', 'emscripten_get_window_title', 'emscripten_get_canvas_size',
    'emscripten_set_canvas_size'],
  timer: ['_setitimer_js'],
}
const byName = new Map(Object.entries(exact).flatMap(([category, names]) => names.map(name => [name, category])))
const html5Events = /^emscripten_set_(keypress|keydown|keyup|click|mousedown|mouseup|dblclick|mousemove|wheel|resize|scroll|blur|focus|focusin|focusout|mouseenter|mouseleave|mouseover|mouseout|touchstart|touchend|touchmove|touchcancel|gamepadconnected|gamepaddisconnected|pointerlockchange|pointerlockerror|fullscreenchange|visibilitychange|beforeunload|orientationchange|devicemotion|deviceorientation|batterychargingchange|batterylevelchange|webglcontextlost|webglcontextrestored)_callback_on_thread$/
const rules: [RegExp, string][] = [
  [/^invoke_/, 'pure'],
  [/^(__cxa_|_Unwind_)/, 'pure'],
  [/^_embind_/, 'pure'],
  [/^_emval_/, 'host-object'],
  [/^__syscall_(socket|connect|bind|listen|accept4|getsockname|getpeername|sendto|recvfrom|getsockopt|setsockopt|shutdown|socketpair|sendmsg|recvmsg)$/, 'network'],
  [/^(__syscall_|fd_|_mmap_js$|_munmap_js$|_msync_js$)/, 'fs'],
  [/^emscripten_asm_const_/, 'asm'],
  [/^((emscripten_)?gl[A-Z]|emscripten_webgl_|egl[A-Z]|emscripten_gl)/, 'gl'],
  [/^(alc?[A-Z]|emscripten_.*audio)/i, 'audio'],
  [/^(emscripten_websocket_|_?emscripten_fetch|_emscripten_lookup_name|getaddrinfo|gethostbyname|emscripten_wget)/, 'network'],
  [/pthread|_emscripten_thread|futex|atomics_wait|notify_mailbox|_emscripten_init_main_thread_js|_emscripten_receive_on_main_thread_js|emscripten_check_blocking_allowed/, 'threads'],
  [/^(emscripten_(sleep|scan_registers|async_wget|async_load_script)|__asyncjs__)/, 'async'],
  [/^emscripten_idb_/, 'storage'],
  [/dlopen|dlsym|_dlinit|_emscripten_dlopen/, 'dynamic-link'],
]

export interface AdapterProfile {
  name: string
  provides?: string[]
  keep?: [RegExp, string][]
  disable?: [RegExp, string][]
  asm?: (body: string) => string | null | undefined
}
export interface ClassifiedImport {
  name: string
  category: string
  action: string
  reason: string
  signature?: string | null
}
export interface ClassifyReport {
  verdict: 'convertible' | 'guarded' | 'not convertible'
  blockers: string[]
  requirements: string[]
  guarded: ClassifiedImport[]
  imports: ClassifiedImport[]
  blocks: { code: number, verdict: string, body: string }[]
  plan: Record<string, string>
}

// Name-based category for one import before adapters apply.
export function classifyImport(name: string): string {
  if (html5Events.test(name)) return 'html5'
  return byName.get(name) ?? rules.find(([pattern]) => pattern.test(name))?.[1] ?? 'unknown'
}

// Maps import fields to Emscripten library names. Optimized builds rename
// imports (a.a, a.b, ...); the glue's wasmImports table keeps the real names.
export function importNames(glue: string): Record<string, string> {
  const names: Record<string, string> = {}
  const table = /var\s+wasmImports\s*=\s*\{([^}]*)\}/.exec(glue)
  if (!table?.[1]) return names
  for (const entry of table[1].split(',')) {
    const pair = /^\s*["']?([\w$]+)["']?\s*:\s*([\w$]+)\s*$/.exec(entry)
    if (pair?.[1] && pair[2]) names[pair[1]] = pair[2].replace(/^_/, '')
  }
  return names
}

// Maps Emscripten export names to the module's (possibly renamed) fields.
export function exportNames(glue: string): Record<string, string> {
  const names: Record<string, string> = {}
  for (const [, first, field] of glue.matchAll(/([\w$]+)=(?:[\w$]+(?:\[["'][\w$]+["']\])?=)*wasmExports\[["']([\w$]+)["']\]/g)) {
    if (!first || !field) continue
    const name = first === 'memory' || first === 'wasmMemory' ? 'memory'
      : first === '__indirect_function_table' ? first : first.replace(/^_/, '')
    names[name] = field
  }
  return names
}

// Inline JavaScript blocks (EM_ASM, EM_JS) from minified or plain glue.
export function asmConsts(glue: string): Record<string, string> {
  const found: Record<string, string> = {}
  const start = /var\s+ASM_CONSTS\s*=\s*\{/.exec(glue)
  if (!start) return found
  let at = start.index + start[0].length
  const skipString = (quote: string) => {
    for (at++; at < glue.length; at++) {
      if (glue[at] === '\\') at++
      else if (glue[at] === quote) return
    }
  }
  while (at < glue.length) {
    while (at < glue.length && /[\s,]/.test(glue[at] ?? '')) at++
    if (glue[at] === '}') break
    const key = /^(\d+)\s*:\s*/.exec(glue.slice(at, at + 32))
    if (!key?.[1]) throw new Error('Unrecognized ASM_CONSTS entry')
    at += key[0].length
    const begin = at
    let depth = 0
    for (; at < glue.length; at++) {
      const c = glue[at]
      if (c === '"' || c === "'" || c === '`') skipString(c)
      else if (c === '(' || c === '{' || c === '[') depth++
      else if (c === ')' || c === '}' || c === ']') {
        if (!depth) break
        depth--
      } else if (c === ',' && !depth) break
    }
    found[key[1]] = glue.slice(begin, at).trim()
  }
  return found
}

const impure = /\b(Date|performance|Math\.random|crypto|fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB|navigator|setTimeout|setInterval|requestAnimationFrame|AudioContext|webkitAudioContext|prompt|alert|confirm|location|history)\b/
const drawing = /putImageData|createImageData|getContext|\.style\.cursor|document\.title|Module\[["']canvas["']\]/
const ambient = /\b(document|window|globalThis|self|eval|Function)\b/

// Classifies one inline JavaScript block, adapters first.
export function classifyAsm(body: string, adapters: readonly AdapterProfile[] = []) {
  for (const adapter of adapters) {
    const verdict = adapter.asm?.(body)
    if (verdict) return verdict
  }
  if (impure.test(body)) return 'impure'
  if (drawing.test(body)) return 'display'
  if (ambient.test(body)) return 'review'
  return 'pure'
}

// Adapter profiles: { name, provides: [import names], keep: [[RegExp, reason]],
// disable: [[RegExp, reason]], asm(body) }. keep marks an application's own
// JavaScript library; disable marks imports the adapter configuration avoids.
export function classifyModule({ wasm, glue = '', adapters = [] }: { wasm: Uint8Array, glue?: string, adapters?: AdapterProfile[] }): ClassifyReport {
  const parsed = parseWasm(wasm)
  const blockers: string[] = []
  const fields = exportNames(glue)
  const exported = new Set(parsed.exports.map(({ name }) => name))
  for (const [name, field] of Object.entries(fields)) if (exported.has(field)) exported.add(name)
  const nonFunction = parsed.imports.filter(({ kind }) => kind !== 'function')
  if (nonFunction.length) {
    blockers.push(`imports ${nonFunction.map(i => `${i.module}.${i.name} (${i.kind})`).join(', ')}; ` +
      'checkpoints need module-owned memory, table and globals (no -pthread, no dynamic linking)')
  }
  if (parsed.memory?.shared) blockers.push('shared memory means threads')
  if (parsed.memory?.memory64) blockers.push('64-bit memory is not supported')
  if (!parsed.exports.some(({ kind, name }) => kind === 'memory' && (name === 'memory' || name === fields.memory))) {
    blockers.push('the module does not export its memory')
  }
  if (parsed.exports.some(({ name }) => name.startsWith('asyncify_'))) blockers.push('Asyncify suspends the Wasm stack across frames')
  if (parsed.globals.some(({ mutable, type }) => mutable && !['i32', 'i64', 'f32', 'f64'].includes(type))) {
    blockers.push('a mutable reference or vector global cannot be checkpointed')
  }
  const plan: Record<string, string> = {}
  const imports: ClassifiedImport[] = []
  const real = importNames(glue)
  const categoryTable = categories as unknown as Record<string, [string, string]>
  for (const entry of parsed.imports.filter(({ kind }) => kind === 'function')) {
    const name = real[entry.name] ?? entry.name
    const qualified = `${entry.module}.${entry.name}`
    if (name !== entry.name) plan[`name:${qualified}`] = name
    let category = classifyImport(name)
    let reason = categoryTable[category]?.[1] ?? ''
    const match = (field: 'keep' | 'disable') => adapters.map(adapter => adapter[field]?.find(([pattern]) => pattern.test(name))).find(Boolean)
    const provider = adapters.find(adapter => adapter.provides?.includes(name))
    const kept = match('keep'), disabled = match('disable')
    if (provider) { category = 'adapter'; reason = `${provider.name}: ${categories.adapter[1]}` }
    else if (kept && category === 'unknown') { category = 'frontend'; reason = kept[1] }
    else if (disabled && categoryTable[category]?.[0] === 'trap') { category = 'disabled'; reason = disabled[1] }
    // Without BigInt integration, i64 time values are split and the shims would misread them.
    const fnType = typeof entry.type === 'object' ? entry.type : null
    if (category === 'clock' && /^_(mktime|timegm)_js$/.test(name) && fnType?.results[0] !== 'i64') {
      category = 'unknown'
      reason = 'Build with -sWASM_BIGINT so 64-bit times cross the boundary intact'
    }
    plan[qualified] = category
    imports.push({ name: name === entry.name ? qualified : `${qualified} (${name})`, category, action: categoryTable[category]?.[0] ?? 'trap', reason,
      signature: fnType ? `(${fnType.params.join(',')})->(${fnType.results.join(',')})` : null })
  }
  const blocks = Object.entries(asmConsts(glue)).map(([code, body]) => {
    const verdict = classifyAsm(body, adapters)
    plan[`asm:${code}`] = verdict
    return { code: Number(code), verdict, body: body.length > 160 ? body.slice(0, 157) + '...' : body }
  })
  const needsBlocks = imports.some(({ category }) => category === 'asm')
  const guarded: { name: string, category: string, action: string, reason: string, signature?: string | null }[] = imports.filter(({ action }) => action === 'trap')
    .concat(needsBlocks ? blocks.filter(({ verdict }) => !['pure', 'display'].includes(verdict)).map(block =>
      ({ name: `asm:${block.code}`, category: block.verdict, action: 'trap', reason: block.body })) : [])
  const requirements: string[] = []
  if (glue) {
    if (!/Module\[["']instantiateWasm["']\]/.test(glue)) requirements.push('glue must honor Module.instantiateWasm')
    if (!/export\s+default\s+[\w$]+/.test(glue)) requirements.push('rebuild with -sMODULARIZE=1 -sEXPORT_ES6=1')
    if (imports.some(({ category }) => category === 'fs') && !/Module\[["']FS["']\]\s*=/.test(glue)) {
      requirements.push('export the filesystem with -sEXPORTED_RUNTIME_METHODS=FS')
    }
  }
  for (const [name, field] of Object.entries(fields)) if (name !== field) plan[`export:${name}`] = field
  const callbacks = imports.some(({ category }) => category === 'mainloop' || category === 'html5')
  if (callbacks && !exported.has('__indirect_function_table')) requirements.push('callbacks need the exported function table')
  if (imports.some(({ category }) => category === 'html5') && !exported.has('malloc') &&
    !['_emscripten_stack_alloc', '_emscripten_stack_restore', 'emscripten_stack_get_current'].every(name => exported.has(name))) {
    requirements.push('input events need exported stack allocation or malloc')
  }
  const verdict = blockers.length || requirements.length ? 'not convertible' : guarded.length ? 'guarded' : 'convertible'
  return { verdict, blockers, requirements, guarded, imports, blocks, plan }
}

export function formatReport(report: ClassifyReport) {
  const lines: string[] = []
  const width = Math.max(...report.imports.map(({ name }) => name.length), 10)
  for (const { name, category, action, reason } of report.imports) {
    lines.push(`${name.padEnd(width)}  ${category.padEnd(12)} ${action.padEnd(8)} ${reason}`)
  }
  for (const { code, verdict, body } of report.blocks) lines.push(`asm:${String(code).padEnd(width - 4)}  ${verdict.padEnd(12)} ${body}`)
  for (const blocker of report.blockers) lines.push(`blocker: ${blocker}`)
  for (const requirement of report.requirements) lines.push(`requirement: ${requirement}`)
  if (report.guarded.length) lines.push(`traps if called: ${report.guarded.map(({ name }) => name).join(', ')}`)
  lines.push(`verdict: ${report.verdict}`)
  return lines.join('\n')
}
