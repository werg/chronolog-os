#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Build the job programs of the preinstalled image's terminal programs and of CPython, so a terminal
// can run them as foreground jobs (os/<name> exec):
//   node scripts/build-job-programs.mjs [--check | --changed]
// A terminal program is one that asks for its terminal: it imports `wasi_ext.tty_get` or
// `tty_set` (nano, sqlite3, mpg123, ...). Interpreters whose prompt reads lines are added by name
// (TERMINAL_INTERPRETERS). compileWasmContinuation lowers exception handling, so programs built
// with `wasm-eh-v1` (less, lua, gawk, ed) get job programs too; each requires its command, which
// only an OS with that profile mounts. CPython's job program is built from the interpreter the
// image ships, a dynamic main with exception handling: a job builds the side modules it loads
// (wheels' extension modules) the same way,
// unless the image has their builds (build-python-job-builds.mjs). A name two packages provide is the first one's, as
// in the image (imagePackages). Each job program is the command's own binary
// with Asyncify polls where it waits for input and after each quantum's fuel (`polls: 'io+fuel'`), so a
// runaway job runs in slices and Ctrl-C ends it at the next one. CPython's interpreter loop reaches
// its input reads through function pointers, so nearly all of it is instrumented (7 MiB -> 24 MiB
// under `io`, built in about 2.5 minutes with 1.5 GB; PROVISIONAL for `io+fuel` until rebuilt). Writes
// packages/nix-autoport/jobs/<file>.continuation.{wasm,json} and packages/nix-autoport/jobs.json.
// `--changed` keeps the job programs whose command and limits are the ones they were built from: for a refreshed
// package on the same Chronolog, whose compiler makes them. Without it all are built.
// `--check` rebuilds in memory and fails on any difference from the committed files. Each program
// is built in a child process of its own (`buildJobProgramIsolated`): binaryen's heap never shrinks,
// so one instance building every program left CPython a large, fragmented heap to fail in. A
// command or job program with a function over Chronolog's compile budget fails the build
// (JOBS_PROGRAM_TOO_COMPLEX), since every run would refuse it as wasi:module_too_complex.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { compileWasmContinuation, WASM_COMPILE_BUDGET, wasmCompileCost } from '@chronolog/peer-session/kernel'
import { IPYTHON_LIBS, JOBS_FORMAT, PYTHON_EXECUTABLE, PYTHON_FUEL, PYTHON_LIMITS, pythonEnv } from '../packages/wasm-os/src/jobs.mjs'
import { ownedTempDir } from './owned-temp-dir.mjs'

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
/** What the image's Python job program is built with: the memory a one-shot Python has. numpy loads in a job's usual 64 MiB, which leaves little for its arrays. */
export const PYTHON_JOB_LIMITS = Object.freeze({ stackMemoryBytes: PYTHON_JOB_STACK_BYTES, maxMemoryBytes: PYTHON_LIMITS.maxMemoryBytes })
const TTY_IMPORTS = new Set(['tty_get', 'tty_set'])

export function isTerminalProgram(/** @type {Uint8Array<ArrayBuffer>} */ bytes, /** @type {string} */ name) {
  if (TERMINAL_INTERPRETERS.includes(name)) return true
  return WebAssembly.Module.imports(new WebAssembly.Module(bytes)).some(i => i.module === 'wasi_ext' && TTY_IMPORTS.has(i.name))
}

// The Preview 1 functions a proc-tree process gets (Chronolog's continuation host). A command
// importing another one gets ENOSYS from it, as a one-shot run gets from an unsupported call.
export const CONTINUATION_WASI = new Set(['args_get', 'args_sizes_get', 'clock_res_get', 'clock_time_get', 'environ_get',
  'environ_sizes_get', 'fd_close', 'fd_datasync', 'fd_fdstat_get', 'fd_fdstat_set_flags', 'fd_filestat_get',
  'fd_filestat_set_times', 'fd_pread', 'fd_prestat_dir_name', 'fd_prestat_get', 'fd_read', 'fd_readdir', 'fd_seek',
  'fd_sync', 'fd_tell', 'fd_write', 'path_create_directory', 'path_filestat_get', 'path_filestat_set_times', 'path_open',
  'path_readlink', 'path_remove_directory', 'path_rename', 'path_unlink_file', 'poll_oneoff', 'proc_exit', 'random_get',
  'sched_yield'])
const ENOSYS = 52

async function withoutMissingImports(/** @type {Uint8Array} */ bytes) {
  const { default: binaryen } = await import('binaryen')
  const module = binaryen.readBinary(bytes)
  try {
    let changed = false
    for (let i = module.getNumFunctions() - 1; i >= 0; i--) {
      const fn = binaryen.getFunctionInfo(module.getFunctionByIndex(i))
      if (fn.module !== 'wasi_snapshot_preview1' || CONTINUATION_WASI.has(fn.base ?? '')) continue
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
 * Refuse, at build time, a module Chronolog would refuse to compile (`wasi:module_too_complex`):
 * one function whose locals times blocks pass WASM_COMPILE_BUDGET. Asyncify adds locals and
 * blocks to each function it instruments, so both a command and its job program are checked: a
 * build never ships what every run would refuse. `code` names the build; the error says where.
 */
export function assertCompileBudget(/** @type {Uint8Array} */ bytes, /** @type {string} */ code, /** @type {string} */ label) {
  const cost = wasmCompileCost(bytes)
  if (cost !== null) {
    throw new Error(`${code}:${label}:function_${cost.functionIndex}:locals_${cost.locals}:blocks_${cost.blocks} ` +
      `(${cost.locals * cost.blocks} pairs over the compile budget of ${WASM_COMPILE_BUDGET}; rebuild with -O2 or wasm-opt --coalesce-locals)`)
  }
}

/**
 * The job program of one command binary: Chronolog's resumable compiler, stopping where the
 * program waits and at the first fuel check after its quantum's fuel (`polls: 'io+fuel'`), so a
 * program that never waits still runs in bounded slices and takes signals between them, with its
 * default cleanup, which keeps frames small. Its memory is at most `maxMemoryBytes`.
 */
export async function buildJobProgram(/** @type {Uint8Array} */ bytes, { stackMemoryBytes = JOB_STACK_BYTES, maxMemoryBytes = JOB_MEMORY_BYTES } = {}) {
  return compileWasmContinuation(await withoutMissingImports(bytes), {
    maxMemoryBytes, stackMemoryBytes, allowWasi: true, polls: 'io+fuel',
  })
}

/**
 * `buildJobProgram` of the binary at `path`, run in a child process so it starts on a fresh
 * binaryen heap: `{ wasm, manifest }`, the same bytes and manifest as building it here.
 */
export function buildJobProgramIsolated(/** @type {string} */ path, { stackMemoryBytes = JOB_STACK_BYTES, maxMemoryBytes = JOB_MEMORY_BYTES } = {}) {
  const dir = ownedTempDir('job-program-')
  try {
    const out = join(dir, 'program')
    const child = spawnSync(process.execPath, [...process.execArgv, import.meta.filename, '--one', path, String(stackMemoryBytes), String(maxMemoryBytes), out],
      { stdio: 'inherit' })
    if (child.status !== 0) throw new Error(`JOB_PROGRAM_BUILD_FAILED:${path}:${child.signal ?? child.status}`)
    return { wasm: readFileSync(out + '.wasm'), manifest: JSON.parse(readFileSync(out + '.json', 'utf8')) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The child of `buildJobProgramIsolated`: builds one program and writes `<out>.wasm` and `<out>.json`. */
async function buildOne(/** @type {string[]} */ [path, stack, memory, out]) {
  const source = new Uint8Array(readFileSync(path))
  assertCompileBudget(source, 'JOBS_PROGRAM_TOO_COMPLEX', path)
  const { bytes, ...manifest } = await buildJobProgram(source, { stackMemoryBytes: Number(stack), maxMemoryBytes: Number(memory) })
  assertCompileBudget(bytes, 'JOBS_PROGRAM_TOO_COMPLEX', `${path} (job program)`)
  writeFileSync(out + '.wasm', bytes)
  writeFileSync(out + '.json', JSON.stringify(manifest))
}

// The Python jobs: one CPython interpreter. `python` and `python3` run it on the terminal (its REPL
// when given no script, and `input()` waits for the terminal); `ipython` is a launcher for the
// IPython session driver, and `pip`/`pip3` for the image's pip, which fetches through the owner's
// approval and so runs as a job. They run only where the image ships /pkg/python3 (and the
// library a launcher needs): each entry names the packages it requires.
export function pythonJobs(/** @type {string} */ file, /** @type {string} */ source) {
  const env = pythonEnv()
  // Each starts the interpreter by its path (PYTHON_EXECUTABLE), as argv[0].
  const python = { file, source, argv: [PYTHON_EXECUTABLE], requires: ['python3'], env, maxFuel: PYTHON_FUEL }
  const launcher = (/** @type {string[]} */ args, /** @type {readonly string[]} */ requires) => ({ aliasOf: 'python3', argv: [PYTHON_EXECUTABLE, ...args], requires: ['python3', ...requires], env, maxFuel: PYTHON_FUEL })
  return {
    python3: python,
    python: launcher([], []),
    ipython: launcher(['-m', 'chronolog_ipython'], IPYTHON_LIBS),
    pip: launcher(['-m', 'pip'], ['pip']),
    pip3: launcher(['-m', 'pip'], ['pip']),
  }
}

/** The path of the interpreter the image ships at /pkg/python3 (scripts/build-python-image.mjs puts it there). */
function pythonInterpreter() {
  const shipped = join(root, 'artifacts', 'python3', 'bin', 'python3.wasm')
  if (!existsSync(shipped)) throw new Error('JOBS_PYTHON_IMAGE_MISSING: run scripts/build-python-image.mjs first')
  return shipped
}

/**
 * The image's commands (preinstalled.json) that get job programs, in order: each terminal program,
 * with its package, binary and bytes (`readBinary(attr, binary)`). A name two packages provide is
 * the first one's, as in the image. A command built with `wasm-eh-v1` requires its program's own
 * name, so its job is offered only in an OS that mounts it: another name of it may be one the shell
 * answers itself (`awk`).
 */
export function terminalCommands(/** @type {any} preinstalled.json */ image, /** @type {(attr: string, binary: string) => Uint8Array<ArrayBuffer>} */ readBinary) {
  const seen = new Set()
  const out = []
  for (const pkg of image.packages) {
    for (const command of pkg.commands) {
      if (seen.has(command.name)) continue
      seen.add(command.name)
      const binary = command.aliasOf ?? command.name
      const bytes = readBinary(pkg.attr, binary)
      if (!isTerminalProgram(bytes, binary) && !isTerminalProgram(bytes, command.name)) continue
      out.push({ name: command.name, attr: pkg.attr, binary, bytes, ...(command.exceptions === 'wasm-eh-v1' ? { requires: [binary] } : {}) })
    }
  }
  return out
}

async function main() {
  const check = process.argv.includes('--check')
  const image = JSON.parse(readFileSync(join(root, 'preinstalled.json'), 'utf8'))
  /** @type {Record<string, { file: string, source: string, requires?: any }>} */
  const programs = {}
  const files = new Map()
  /** @type {{ file: string, source: string }[]} */
  const kept = process.argv.includes('--changed') ? Object.values(JSON.parse(readFileSync(join(root, 'jobs.json'), 'utf8')).programs) : []
  const jobProgram = (/** @type {string} */ name, /** @type {string} */ file, /** @type {string} */ path, limits = { stackMemoryBytes: JOB_STACK_BYTES, maxMemoryBytes: JOB_MEMORY_BYTES }) => {
    const bytes = readFileSync(path), source = createHash('sha256').update(bytes).digest('hex')
    if (!files.has(file)) {
      const started = Date.now()
      const built = kept.some(p => p.file === file && p.source === source) && existsSync(join(root, file))
        ? { wasm: readFileSync(join(root, file)), manifest: JSON.parse(readFileSync(join(root, file.replace(/\.wasm$/u, '.json')), 'utf8')) } : null
      const same = built !== null && Object.entries(limits).every(([name, value]) => built.manifest[name] === value)
      const { wasm, manifest } = same ? built : buildJobProgramIsolated(path, limits)
      files.set(file, { wasm, manifest })
      console.log(`${name}: ${(bytes.length / 2 ** 20).toFixed(2)} MiB -> ${(wasm.length / 2 ** 20).toFixed(2)} MiB ${same ? 'kept' : `in ${Date.now() - started} ms`}`)
    }
    return source
  }
  const binaryPath = (/** @type {string} */ attr, /** @type {string} */ binary) => join(root, 'artifacts', attr, 'bin', binary)
  for (const { name, attr, binary, requires } of terminalCommands(image, (attr, binary) => readFileSync(binaryPath(attr, binary)))) {
    const file = `jobs/${attr}-${binary}.continuation.wasm`
    programs[name] = { file, source: jobProgram(name, file, binaryPath(attr, binary)), ...(requires ? { requires } : {}) }
  }
  {
    const file = 'jobs/cpython-python3.continuation.wasm'
    Object.assign(programs, pythonJobs(file, jobProgram('python3', file, pythonInterpreter(), PYTHON_JOB_LIMITS)))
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
  console.log('next: node scripts/pack-os-image.mjs, publish the archive, and commit jobs.json with image-files.json')
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv[2] === '--one') await buildOne(process.argv.slice(3))
  else await main()
}
