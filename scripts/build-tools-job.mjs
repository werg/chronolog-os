#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The coding tools that a terminal runs as jobs, compiled to pausable `wasi-proc-v3` programs beside the
// tools themselves (`packages/wasm-os-tools/artifacts/<name>.continuation.{wasm,json}`):
// - `chronolog-tools`, so `curl`, `wget`, `npm install` and HTTPS `git` wait for the owner's approval and
//   the signed receipt of a request;
// - `js`, so `node` has a prompt and a program can read what a person types. Its source is
//   packages/wasm-os/target/js-job.wasm, which scripts/build-quickjs-wasi.mjs makes with js.wasm.
//
//   node scripts/build-tools-job.mjs [--check] [chronolog-tools|js ...]

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { compileWasmContinuation } from '@chronolog/peer-session/kernel'
import { continuationFile } from '../packages/wasm-os/src/continuation-file.mjs'
import { assertCompileBudget, CONTINUATION_WASI, JOB_MEMORY_BYTES } from './build-job-programs.mjs'

const root = resolve(import.meta.dirname, '..')
const ARTIFACTS = resolve(root, 'packages/wasm-os-tools/artifacts')
const ENOSYS = 52
/** Answered by a job's host since the image's programs were built, which CONTINUATION_WASI names. */
const HOST_WASI = new Set([...CONTINUATION_WASI, 'fd_filestat_set_size', 'fd_pwrite', 'path_link'])
/**
 * `source` is the tool as a command or as its build left it for this, `refused` the calls of
 * `chronolog_proc` that only a one-shot run answers, `memoryBytes` what the program may use.
 */
export const TOOL_JOBS = {
  // Only `make` and `npm run` start programs this way, and they are one-shot runs
  'chronolog-tools': { source: resolve(ARTIFACTS, 'chronolog-tools.wasm'), refused: ['spawn', 'read_last_out'], memoryBytes: JOB_MEMORY_BYTES },
  js: { source: resolve(root, 'packages/wasm-os/target/js-job.wasm'), refused: [], memoryBytes: 256 * 1024 * 1024 },
}

async function prepareForContinuation(bytes, refused) {
  const { default: binaryen } = await import('binaryen')
  const module = binaryen.readBinary(bytes)
  try {
    let changed = false
    for (let i = module.getNumFunctions() - 1; i >= 0; i--) {
      const fn = binaryen.getFunctionInfo(module.getFunctionByIndex(i))
      const stubWasi = fn.module === 'wasi_snapshot_preview1' && !HOST_WASI.has(fn.base ?? '')
      const stubProc = fn.module === 'chronolog_proc' && refused.includes(fn.base ?? '')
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

/** Build the job program of a tool in TOOL_JOBS, or compare it with the one that is there (`check`). */
export async function buildToolJob(name, { check = false } = {}) {
  const { source, refused, memoryBytes } = TOOL_JOBS[name]
  const wasm = resolve(ARTIFACTS, `${name}.continuation.wasm`), json = resolve(ARTIFACTS, `${name}.continuation.json`)
  if (!existsSync(source)) throw new Error(`TOOLS_WASM_MISSING:${source}`)
  const input = new Uint8Array(readFileSync(source))
  assertCompileBudget(input, 'TOOLS_PROGRAM_TOO_COMPLEX', name)
  const started = Date.now()
  const program = await compileWasmContinuation(await prepareForContinuation(input, refused), {
    maxMemoryBytes: memoryBytes, allowWasi: true, polls: 'io+fuel',
  })
  assertCompileBudget(program.bytes, 'TOOLS_PROGRAM_TOO_COMPLEX', `${name}.continuation.wasm`)
  const { wasm: bytes, manifest } = continuationFile(program)
  const text = JSON.stringify(manifest, null, 2) + '\n'
  if (check) {
    if (!existsSync(wasm) || !existsSync(json) || !readFileSync(wasm).equals(Buffer.from(bytes)) || readFileSync(json, 'utf8') !== text) {
      throw new Error(`TOOLS_CONTINUATION_STALE:${name}: run node scripts/build-tools-job.mjs`)
    }
  } else {
    writeFileSync(wasm, bytes)
    writeFileSync(json, text)
  }
  return { name, checked: check, sourceBytes: input.byteLength, bytes: bytes.byteLength, ms: Date.now() - started, moduleHash: manifest.moduleHash }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const names = process.argv.slice(2).filter(arg => !arg.startsWith('--'))
  for (const name of names.length ? names : Object.keys(TOOL_JOBS)) {
    if (!Object.hasOwn(TOOL_JOBS, name)) throw new Error(`Unknown tool ${name}: ${Object.keys(TOOL_JOBS).join(', ')}`)
    console.log(JSON.stringify(await buildToolJob(name, { check: process.argv.includes('--check') })))
  }
}
