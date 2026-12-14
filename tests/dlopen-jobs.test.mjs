// SPDX-License-Identifier: MIT
// Shared libraries in foreground jobs: a C main (tests/fixtures/dlopen-job, built with wasi-sdk 34
// and the flags of the OS's cc) runs as a resumable process and loads a side module that was written
// to the drive after it started. The process waits for input inside the library, forks there, and
// both copies resume with their own input and the library's own data; a missing file and a file
// that is not a library fail the dlopen and the process goes on; replicas that execute or trust the
// steps reach the same processes.
// Needs the Chronolog pin with demo-flagship eb5a0549 and abe05d85 (compileWasmContinuation, and
// dlopen in resident processes that builds side modules from their bytes), the job builder ported to
// it (scripts/build-job-programs.mjs), and the fixture builds (tests/fixtures/dlopen-job/build.sh).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runPromptJob } from './dlopen-helpers.mjs'

const fixture = name => new Uint8Array(readFileSync(new URL(`./fixtures/dlopen-job/${name}`, import.meta.url)))

test('the fixtures are a dynamic main and a side module', () => {
  const main = new WebAssembly.Module(fixture('main.wasm'))
  const imports = WebAssembly.Module.imports(main).filter(i => i.module === 'env').map(i => i.name).sort()
  assert.deepEqual(imports, ['dlerror', 'dlopen', 'dlsym'], 'the dl calls are imports from env, not libc stubs')
  const exports = new Set(WebAssembly.Module.exports(main).map(e => e.name))
  for (const name of ['memory', '__indirect_function_table', '__stack_pointer', '__heap_base', 'aligned_alloc', 'read', 'write', 'strlen']) {
    assert.ok(exports.has(name), name)
  }
  const lib = new WebAssembly.Module(fixture('libprompt.so'))
  assert.ok(WebAssembly.Module.customSections(lib, 'dylink.0').length === 1, 'a side module carries dylink.0')
  const libExports = WebAssembly.Module.exports(lib).map(e => e.name)
  assert.ok(libExports.includes('ask') && libExports.includes('__wasm_call_ctors'), libExports.join(' '))
  assert.ok(WebAssembly.Module.imports(lib).every(i => ['env', 'GOT.mem', 'GOT.func'].includes(i.module)), 'it imports only from the main')
})

test('a C job loads a library written after it started, waits inside it, forks there, and both copies resume', { timeout: 300_000 }, async t => {
  await runPromptJob(t, { main: fixture('main.wasm'), lib: fixture('libprompt.so') })
})
