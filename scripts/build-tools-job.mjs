#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Compile `packages/wasm-os-tools/artifacts/chronolog-tools.wasm` into a pausable
// `wasi-proc-v3` Asyncify continuation (`chronolog-tools.continuation.{wasm,json}`)
// so external-effect invocations (`curl`, `wget`, `npm install`, `git clone/fetch/push https://...`)
// can suspend cleanly on `/dev/chronolog` HTTP waits and receive owner-approved signed receipts.
//
// Usage:
//   node scripts/build-tools-job.mjs [--check]

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { compileWasmContinuation } from '@chronolog/peer-session/kernel'
import { assertCompileBudget, CONTINUATION_WASI, JOB_MEMORY_BYTES, JOB_STACK_BYTES } from './build-job-programs.mjs'

const ARTIFACTS = resolve(import.meta.dirname, '../packages/wasm-os-tools/artifacts')
const SRC_WASM = resolve(ARTIFACTS, 'chronolog-tools.wasm')
const OUT_WASM = resolve(ARTIFACTS, 'chronolog-tools.continuation.wasm')
const OUT_JSON = resolve(ARTIFACTS, 'chronolog-tools.continuation.json')
const ENOSYS = 52
// One-shot shell spawn imports are only used by `make` / `npm run` (which stay on the oneshot lane),
// never by HTTP effect commands (`curl`, `wget`, `npm install`, `git-https`).
const ONESHOT_ONLY_PROC_IMPORTS = new Set(['spawn', 'read_last_out'])

async function prepareForContinuation(bytes) {
  const { default: binaryen } = await import('binaryen')
  const module = binaryen.readBinary(bytes)
  try {
    let changed = false
    for (let i = module.getNumFunctions() - 1; i >= 0; i--) {
      const fn = binaryen.getFunctionInfo(module.getFunctionByIndex(i))
      const stubWasi = fn.module === 'wasi_snapshot_preview1' && !CONTINUATION_WASI.has(fn.base ?? '')
      const stubProc = fn.module === 'chronolog_proc' && ONESHOT_ONLY_PROC_IMPORTS.has(fn.base ?? '')
      if (!stubWasi && !stubProc) continue
      if (fn.results !== binaryen.i32) throw new Error(`TOOLS_JOB_IMPORT_UNSUPPORTED:${fn.module}.${fn.base}`)
      module.removeFunction(fn.name)
      module.addFunction(fn.name, fn.params, fn.results, [], module.i32.const(stubWasi ? ENOSYS : -1))
      changed = true
    }
    return changed ? module.emitBinary() : bytes
  } finally {
    module.dispose()
  }
}

export async function buildToolsContinuation({ check = false } = {}) {
  if (!existsSync(SRC_WASM)) throw new Error(`TOOLS_WASM_MISSING:${SRC_WASM}`)
  const source = new Uint8Array(readFileSync(SRC_WASM))
  assertCompileBudget(source, 'TOOLS_PROGRAM_TOO_COMPLEX', 'chronolog-tools.wasm')
  const t0 = Date.now()
  const prepared = await prepareForContinuation(source)
  const { bytes, ...manifest } = await compileWasmContinuation(prepared, {
    maxMemoryBytes: JOB_MEMORY_BYTES,
    stackMemoryBytes: JOB_STACK_BYTES,
    allowWasi: true,
    polls: 'io+fuel',
    optimize: 'fast',
  })
  assertCompileBudget(bytes, 'TOOLS_PROGRAM_TOO_COMPLEX', 'chronolog-tools.continuation.wasm')
  const jsonText = JSON.stringify(manifest, null, 2) + '\n'
  if (check) {
    const existingWasm = existsSync(OUT_WASM) ? readFileSync(OUT_WASM) : null
    const existingJson = existsSync(OUT_JSON) ? readFileSync(OUT_JSON, 'utf8') : null
    if (!existingWasm || !Buffer.from(bytes).equals(existingWasm) || existingJson !== jsonText) {
      throw new Error('TOOLS_CONTINUATION_STALE: run node scripts/build-tools-job.mjs')
    }
    return { checked: true, bytes: bytes.byteLength, ms: Date.now() - t0 }
  }
  writeFileSync(OUT_WASM, bytes)
  writeFileSync(OUT_JSON, jsonText)
  return { checked: false, sourceBytes: source.byteLength, bytes: bytes.byteLength, ms: Date.now() - t0, moduleHash: manifest.moduleHash }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const report = await buildToolsContinuation({ check: process.argv.includes('--check') })
  console.log(JSON.stringify(report))
}
