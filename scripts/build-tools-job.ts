#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The coding tools that a terminal runs as jobs, compiled to pausable `wasi-proc-v3` programs beside the
// tools themselves (`packages/wasm-os-tools/artifacts/<name>.continuation.{wasm,json}`):
// - `chronolog-tools`, so `curl`, `wget`, `npm install` and HTTPS `git` wait for the owner's approval and
//   the signed receipt of a request;
// - `js`, so `node` has a prompt and a program can read what a person types. Its source is
//   packages/wasm-os/target/js-job.wasm, which scripts/build-quickjs-wasi.ts makes with js.wasm.
//
//   node scripts/build-tools-job.ts [--check] [chronolog-tools|js ...]

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { compileWasmContinuation } from '@chronolog/peer-session/kernel'
import { continuationFile } from '../packages/wasm-os/src/continuation-file.ts'
import { assertCompileBudget, JOB_MEMORY_BYTES } from './build-job-programs.ts'

const root = resolve(import.meta.dirname, '..')
const ARTIFACTS = resolve(root, 'packages/wasm-os-tools/artifacts')
/** `source` is the tool as a command or as its build left it for this, `memoryBytes` what the program may use. */
export const TOOL_JOBS = {
  'chronolog-tools': { source: resolve(ARTIFACTS, 'chronolog-tools.wasm'), memoryBytes: JOB_MEMORY_BYTES },
  js: { source: resolve(root, 'packages/wasm-os/target/js-job.wasm'), memoryBytes: 256 * 1024 * 1024 },
}

/** Build the job program of a tool in TOOL_JOBS, or compare it with the one that is there (`check`). */
export async function buildToolJob(name: keyof typeof TOOL_JOBS, { check = false } = {}) {
  const { source, memoryBytes } = TOOL_JOBS[name]
  const wasm = resolve(ARTIFACTS, `${name}.continuation.wasm`), json = resolve(ARTIFACTS, `${name}.continuation.json`)
  if (!existsSync(source)) throw new Error(`TOOLS_WASM_MISSING:${source}`)
  const input = new Uint8Array(readFileSync(source))
  assertCompileBudget(input, 'TOOLS_PROGRAM_TOO_COMPLEX', name)
  const started = Date.now()
  const program = await compileWasmContinuation(input, {
    maxMemoryBytes: memoryBytes, allowWasi: true, polls: 'io+fuel',
  })
  assertCompileBudget(program.bytes, 'TOOLS_PROGRAM_TOO_COMPLEX', `${name}.continuation.wasm`)
  const { wasm: bytes, manifest } = continuationFile(program)
  const text = JSON.stringify(manifest, null, 2) + '\n'
  if (check) {
    if (!existsSync(wasm) || !existsSync(json) || !readFileSync(wasm).equals(Buffer.from(bytes)) || readFileSync(json, 'utf8') !== text) {
      throw new Error(`TOOLS_CONTINUATION_STALE:${name}: run node scripts/build-tools-job.ts`)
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
    console.log(JSON.stringify(await buildToolJob(name as keyof typeof TOOL_JOBS, { check: process.argv.includes('--check') })))
  }
}
