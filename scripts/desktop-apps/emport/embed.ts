// SPDX-License-Identifier: MIT
// Joins a MODULARIZE + EXPORT_ES6 Emscripten glue file, its checkpointable
// Wasm and the capture runtime into one self-contained module text.
import { createHash } from 'node:crypto'
import { emscriptenCapture } from './capture.ts'
import { classifyModule, formatReport } from './classify.ts'
import type { AdapterProfile } from './classify.ts'
import { exposeWasmGlobals } from './wasm.ts'

// runtimes: self-contained adapter factories embedded by source text.
// profiles: their build-time classification rules.
export interface CaptureModuleOptions {
  glue: string
  wasm: Uint8Array
  name?: string
  runtimes?: { name: string, toString: () => string }[]
  profiles?: AdapterProfile[]
  allowTraps?: boolean
}
export function captureModule({ glue, wasm, name = 'capturedModule', runtimes = [], profiles = [], allowTraps = false }: CaptureModuleOptions) {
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
