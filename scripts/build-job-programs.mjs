#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Build the job programs of the preinstalled image's terminal programs and of CPython, so a terminal
// can run them as foreground jobs (os/<name> exec):
//   node scripts/build-job-programs.mjs [--check]
// A terminal program is one that asks for its terminal: it imports `wasi_ext.tty_get` or
// `tty_set` (nano, sqlite3, mpg123, ...). Interpreters whose prompt reads lines are added by name
// (TERMINAL_INTERPRETERS). Programs built with `wasm-eh-v1` (less, lua, gawk, ed) are left out:
// proc-tree refuses exception-handling modules. Each job program is the command's own binary
// with Asyncify polls where it waits for input and after each quantum's fuel (`polls: 'io+fuel'`), so a
// runaway job runs in slices and Ctrl-C ends it at the next one. CPython's interpreter loop reaches
// its input reads through function pointers, so nearly all of it is instrumented (7 MiB -> 24 MiB
// under `io`, built in about 2.5 minutes with 1.5 GB; PROVISIONAL for `io+fuel` until rebuilt). Writes
// packages/nix-autoport/jobs/<file>.continuation.{wasm,json} and packages/nix-autoport/jobs.json.
// `--check` rebuilds in memory and fails on any difference from the committed files.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { compileWasmContinuation } from '@chronolog/peer-session/kernel'
import { IPYTHON_LIBS, JOBS_FORMAT, PYTHON_EXECUTABLE, PYTHON_FUEL, pythonEnv } from '../packages/wasm-os/src/jobs.mjs'

const root = resolve(import.meta.dirname, '../packages/nix-autoport')
export const TERMINAL_INTERPRETERS = Object.freeze(['bc'])
export const JOB_MEMORY_BYTES = 64 * 1024 * 1024
/**
 * The Asyncify stack of a job: the frames between its entry and the wait it stops at, all saved
 * in each checkpoint. The compiler's 256 KiB holds a command's; CPython's are deeper (its REPL
 * and input() wait under the interpreter loop, imports and IPython's prompt). PROVISIONAL until
 * measured: the first u32 of a checkpoint's stackRoot blob is the stack a stop used.
 */
export const JOB_STACK_BYTES = 256 * 1024
export const PYTHON_JOB_STACK_BYTES = 1024 * 1024
const TTY_IMPORTS = new Set(['tty_get', 'tty_set'])

export function isTerminalProgram(bytes, name) {
  if (TERMINAL_INTERPRETERS.includes(name)) return true
  return WebAssembly.Module.imports(new WebAssembly.Module(bytes)).some(i => i.module === 'wasi_ext' && TTY_IMPORTS.has(i.name))
}

// The Preview 1 functions a proc-tree process gets (Chronolog's continuation host). A command
// importing another one gets ENOSYS from it, as a one-shot run gets from an unsupported call.
export const CONTINUATION_WASI = new Set(['args_get', 'args_sizes_get', 'clock_res_get', 'clock_time_get', 'environ_get',
  'environ_sizes_get', 'fd_close', 'fd_datasync', 'fd_fdstat_get', 'fd_fdstat_set_flags', 'fd_filestat_get',
  'fd_filestat_set_times', 'fd_pread', 'fd_prestat_dir_name', 'fd_prestat_get', 'fd_read', 'fd_readdir', 'fd_seek',
  'fd_sync', 'fd_tell', 'fd_write', 'path_create_directory', 'path_filestat_get', 'path_filestat_set_times', 'path_open',
  'path_readlink', 'path_unlink_file', 'poll_oneoff', 'proc_exit', 'random_get', 'sched_yield'])
const ENOSYS = 52

async function withoutMissingImports(bytes) {
  const { default: binaryen } = await import('binaryen')
  const module = binaryen.readBinary(bytes)
  try {
    let changed = false
    for (let i = module.getNumFunctions() - 1; i >= 0; i--) {
      const fn = binaryen.getFunctionInfo(module.getFunctionByIndex(i))
      if (fn.module !== 'wasi_snapshot_preview1' || CONTINUATION_WASI.has(fn.base)) continue
      if (fn.results !== binaryen.i32) throw new Error(`JOB_IMPORT_UNSUPPORTED:${fn.base}`)
      module.removeFunction(fn.name)
      module.addFunction(fn.name, fn.params, fn.results, [], module.i32.const(ENOSYS))
      changed = true
    }
    return changed ? module.emitBinary() : bytes
  } finally {
    module.dispose()
  }
}

/**
 * The job program of one command binary: Chronolog's resumable compiler, stopping where the
 * program waits and at the first fuel check after its quantum's fuel (`polls: 'io+fuel'`), so a
 * program that never waits still runs in bounded slices and takes signals between them, with its
 * default cleanup, which keeps frames small.
 */
export async function buildJobProgram(bytes, { stackMemoryBytes = JOB_STACK_BYTES } = {}) {
  return compileWasmContinuation(await withoutMissingImports(bytes), {
    maxMemoryBytes: JOB_MEMORY_BYTES, stackMemoryBytes, allowWasi: true, polls: 'io+fuel',
  })
}

// The Python jobs: one CPython interpreter. `python` and `python3` run it on the terminal (its REPL
// when given no script, and `input()` waits for the terminal); `ipython` is a launcher for the
// IPython session driver, and `pip`/`pip3` for the image's pip, which fetches through the owner's
// approval and so runs as a job. They run only where the image ships /pkg/python3 (and the
// library a launcher needs): each entry names the packages it requires.
export function pythonJobs(file, source) {
  const env = pythonEnv()
  // Each starts the interpreter by its path (PYTHON_EXECUTABLE), as argv[0].
  const python = { file, source, argv: [PYTHON_EXECUTABLE], requires: ['python3'], env, maxFuel: PYTHON_FUEL }
  const launcher = (args, requires) => ({ aliasOf: 'python3', argv: [PYTHON_EXECUTABLE, ...args], requires: ['python3', ...requires], env, maxFuel: PYTHON_FUEL })
  return {
    python3: python,
    python: launcher([], []),
    ipython: launcher(['-m', 'chronolog_ipython'], IPYTHON_LIBS),
    pip: launcher(['-m', 'pip'], ['pip']),
    pip3: launcher(['-m', 'pip'], ['pip']),
  }
}

/** The interpreter the image ships at /pkg/python3 (scripts/build-python-image.mjs puts it there). */
function pythonInterpreter() {
  const shipped = join(root, 'artifacts', 'python3', 'bin', 'python3.wasm')
  if (!existsSync(shipped)) throw new Error('JOBS_PYTHON_IMAGE_MISSING: run scripts/build-python-image.mjs first')
  // A job cannot run an exception-handling module (see above); such an interpreter runs one-shot only.
  if (JSON.parse(readFileSync(join(root, 'python.json'), 'utf8')).python.exceptions) throw new Error('JOBS_PYTHON_EXCEPTIONS')
  return readFileSync(shipped)
}

async function main() {
  const check = process.argv.includes('--check')
  const image = JSON.parse(readFileSync(join(root, 'preinstalled.json'), 'utf8'))
  const programs = {}
  const files = new Map()
  for (const pkg of image.packages) {
    for (const command of pkg.commands) {
      if (command.exceptions === 'wasm-eh-v1') continue
      const binary = command.aliasOf ?? command.name
      const path = join(root, 'artifacts', pkg.attr, 'bin', binary)
      const bytes = readFileSync(path)
      if (!isTerminalProgram(bytes, binary) && !isTerminalProgram(bytes, command.name)) continue
      const file = `jobs/${pkg.attr}-${binary}.continuation.wasm`
      if (!files.has(file)) {
        const started = Date.now()
        const program = await buildJobProgram(new Uint8Array(bytes))
        const { bytes: wasm, ...manifest } = program
        files.set(file, { wasm, manifest })
        console.log(`${command.name}: ${(bytes.length / 2 ** 20).toFixed(2)} MiB -> ${(wasm.length / 2 ** 20).toFixed(2)} MiB in ${Date.now() - started} ms`)
      }
      programs[command.name] = { file, source: createHash('sha256').update(bytes).digest('hex') }
    }
  }
  {
    const bytes = pythonInterpreter()
    const file = 'jobs/cpython-python3.continuation.wasm'
    const started = Date.now()
    const { bytes: wasm, ...manifest } = await buildJobProgram(new Uint8Array(bytes), { stackMemoryBytes: PYTHON_JOB_STACK_BYTES })
    files.set(file, { wasm, manifest })
    console.log(`python3: ${(bytes.length / 2 ** 20).toFixed(2)} MiB -> ${(wasm.length / 2 ** 20).toFixed(2)} MiB in ${Date.now() - started} ms`)
    Object.assign(programs, pythonJobs(file, createHash('sha256').update(bytes).digest('hex')))
  }
  const index = { format: JOBS_FORMAT, programs: Object.fromEntries(Object.entries(programs).sort(([a], [b]) => a.localeCompare(b))) }
  const total = [...files.values()].reduce((n, f) => n + f.wasm.length, 0)
  console.log(`${Object.keys(programs).length} commands, ${files.size} job programs, ${(total / 2 ** 20).toFixed(1)} MiB`)
  if (check) {
    const committed = JSON.parse(readFileSync(join(root, 'jobs.json'), 'utf8'))
    if (JSON.stringify(committed) !== JSON.stringify(index)) throw new Error('JOBS_INDEX_DRIFT')
    for (const [file, { wasm }] of files) {
      if (!readFileSync(join(root, file)).equals(Buffer.from(wasm))) throw new Error(`JOB_PROGRAM_DRIFT:${file}`)
    }
    console.log('job programs match')
    return
  }
  rmSync(join(root, 'jobs'), { recursive: true, force: true })
  mkdirSync(join(root, 'jobs'))
  for (const [file, { wasm, manifest }] of files) {
    writeFileSync(join(root, file), wasm)
    writeFileSync(join(root, file.replace(/\.wasm$/u, '.json')), JSON.stringify(manifest, null, 2) + '\n')
  }
  writeFileSync(join(root, 'jobs.json'), JSON.stringify(index, null, 2) + '\n')
}

if (process.argv[1] === import.meta.filename) await main()
