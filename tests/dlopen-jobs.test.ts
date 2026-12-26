// SPDX-License-Identifier: MIT
// Shared libraries in foreground jobs: a C main (tests/fixtures/dlopen-job, built with wasi-sdk 34
// and the flags of the OS's cc) runs as a resumable process and loads a side module that was written
// to the drive after it started. The process waits for input inside the library, forks there, and
// both copies resume with their own input and the library's own data; a missing file and a file
// that is not a library fail the dlopen and the process goes on; replicas that execute or trust the
// steps reach the same processes.
// Needs the Chronolog pin with demo-flagship eb5a0549 and abe05d85 (compileWasmContinuation, and
// dlopen in resident processes that builds side modules from their bytes), the job builder ported to
// it (scripts/build-job-programs.ts), and the fixture builds (tests/fixtures/dlopen-job/build.sh).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runPromptJob } from './dlopen-helpers.ts'

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/dlopen-job/${name}`, import.meta.url)))

test('a C job loads a library written after it started, waits inside it, forks there, and both copies resume', { timeout: 300_000 }, async t => {
  await runPromptJob(t, { main: fixture('main.wasm'), lib: fixture('libprompt.so') })
})
