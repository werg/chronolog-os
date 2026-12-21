// SPDX-License-Identifier: MIT
// Joins a MODULARIZE + EXPORT_ES6 Emscripten glue file, its checkpointable
// Wasm and the capture runtime into one self-contained module text.
import { createHash } from 'node:crypto'
import { emscriptenCapture } from './capture.mjs'
import { classifyModule, formatReport } from './classify.mjs'
import { exposeWasmGlobals } from './wasm.mjs'

// runtimes: self-contained adapter factories embedded by source text.
// profiles: their build-time classification rules.
/**
 * @typedef {object} CaptureModuleOptions
 * @property {any} [glue]
 * @property {any} [wasm]
 * @property {string} [name]
 * @property {any[]} [runtimes]
 * @property {any[]} [profiles]
 * @property {boolean} [allowTraps]
 */
export function captureModule(/** @type {CaptureModuleOptions} */ { glue, wasm, name = 'capturedModule', runtimes = [], profiles = [], allowTraps = false }) {
  if (typeof glue !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(name)) throw new Error('emport: invalid glue or module name')
  const { binary, globals } = exposeWasmGlobals(wasm)
  const report = classifyModule({ wasm: binary, glue, adapters: profiles })
  if (report.verdict === 'not convertible' || (report.verdict === 'guarded' && !allowTraps)) {
    throw new Error(`emport: the module is ${report.verdict}\n${formatReport(report)}`)
  }
  const build = createHash('sha256').update(binary).digest('hex')
  const text = [
    glue,
    String(emscriptenCapture),
    ...runtimes.map(String),
    `const ${name} = Object.freeze({ build: '${build}', globals: ${JSON.stringify(globals)}, plan: ${JSON.stringify(report.plan)},`,
    `  binary: Uint8Array.from(atob('${Buffer.from(binary).toString('base64')}'), c => c.charCodeAt(0)) })`,
    '',
  ].join('\n')
  return { text, build, report }
}
