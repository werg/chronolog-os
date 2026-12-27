#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Build the job programs of the preinstalled image's terminal programs and of CPython, so a terminal
// can run them as foreground jobs (os/<name> exec):
//   node scripts/build-job-programs.ts [--check | --changed]
// A terminal program is one that asks for its terminal: it imports `wasi_ext.tty_get` or
// `tty_set` (nano, sqlite3, mpg123, ...). Interpreters whose prompt reads lines are added by name
// (TERMINAL_INTERPRETERS). compileWasmContinuation lowers exception handling, so programs built
// with it (less, lua, gawk, ed) get job programs too. CPython's job program is built from the interpreter the
// image ships, a dynamic main with exception handling: a job builds the side modules it loads
// (wheels' extension modules) the same way,
// unless the image has their builds (build-python-job-builds.ts). A name two packages provide is the first one's, as
// in the image (imagePackages). Each job program is the command's own binary
// compiled to stop where it waits for input and after each quantum's fuel (`polls: 'io+fuel'`), so a
// runaway job runs in slices and Ctrl-C ends it at the next one. Writes
// packages/nix-autoport/jobs/<file>.continuation.{wasm,json} and packages/nix-autoport/jobs.json.
// `--changed` keeps the job programs built from the same command, with the same limits, by this
// Chronolog's compiler. Without it all are built.
// `--check` rebuilds in memory and fails on any difference from the committed files. Each program
// is built in a child process of its own (`buildJobProgramIsolated`): what compiling one
// leaves in memory does not add up. A
// command or job program with a function over Chronolog's compile budget fails the build
// (JOBS_PROGRAM_TOO_COMPLEX), since every run would refuse it as wasi:module_too_complex.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { isContinuationBuildOf } from '@chronolog/materializer'
import { compileWasmContinuation, WASM_COMPILE_BUDGET, wasmCompileCost } from '@chronolog/peer-session/kernel'
import { JOBS_FORMAT, PYTHON_EXECUTABLE, PYTHON_FUEL, PYTHON_LIMITS, pythonEnv } from '../packages/wasm-os/src/jobs.ts'
import { continuationFile, readContinuationFile } from '../packages/wasm-os/src/continuation-file.ts'
import { SHELL_LIMITS } from '../packages/wasm-os/src/os-browser.ts'
import { SHELL_WASM_PATH } from '../packages/wasm-os/src/os.ts'
import { NODE_PROGRAM, nodeImageIndex, type NodeImageIndex } from '../packages/wasm-os/src/node-image.ts'
import { ownedTempDir } from './owned-temp-dir.ts'

const root = resolve(import.meta.dirname, '../packages/nix-autoport')
export const TERMINAL_INTERPRETERS = Object.freeze(['bc'])
export const JOB_MEMORY_BYTES = 64 * 1024 * 1024
/** What the image's Python job program is built with: the memory a one-shot Python has. numpy loads in a job's usual 64 MiB, which leaves little for its arrays. */
export const PYTHON_JOB_LIMITS = Object.freeze({ maxMemoryBytes: PYTHON_LIMITS.maxMemoryBytes })
const TTY_IMPORTS = new Set(['tty_get', 'tty_set'])

export function isTerminalProgram(bytes: Uint8Array<ArrayBuffer>, name: string) {
  if (TERMINAL_INTERPRETERS.includes(name)) return true
  return WebAssembly.Module.imports(new WebAssembly.Module(bytes)).some(i => i.module === 'wasi_ext' && TTY_IMPORTS.has(i.name))
}

/**
 * Refuse, at build time, a module Chronolog would refuse to compile (`wasi:module_too_complex`):
 * one function whose locals times blocks pass WASM_COMPILE_BUDGET. The compiler adds locals and
 * blocks to a function that may stop, so both a command and its job program are checked: a
 * build never ships what every run would refuse. `code` names the build; the error says where.
 */
export function assertCompileBudget(bytes: Uint8Array, code: string, label: string) {
  const cost = wasmCompileCost(bytes)
  if (cost !== null) {
    throw new Error(`${code}:${label}:function_${cost.functionIndex}:locals_${cost.locals}:blocks_${cost.blocks} ` +
      `(${cost.locals * cost.blocks} pairs over the compile budget of ${WASM_COMPILE_BUDGET}; rebuild with -O2 or wasm-opt --coalesce-locals)`)
  }
}

/**
 * The job program of one command binary: Chronolog's resumable compiler, stopping where the
 * program waits and at the first fuel check after its quantum's fuel (`polls: 'io+fuel'`), so a
 * program that never waits still runs in bounded slices and takes signals between them. Its memory is at most `maxMemoryBytes`.
 * With `residency`, as everything a job compiles itself: a step then reads only the pages it touches, small ones are noted
 * instead of saved, and the program can run live. Without it each step reads the whole memory again once that is over 128 MiB.
 */
export async function buildJobProgram(bytes: Uint8Array, { maxMemoryBytes = JOB_MEMORY_BYTES } = {}) {
  return compileWasmContinuation(bytes, compileOptions({ maxMemoryBytes }))
}
const compileOptions = (limits: { maxMemoryBytes: number }) => ({ ...limits, allowWasi: true, residency: true, polls: ('io+fuel' as const) })

/**
 * `buildJobProgram` of the binary at `path`, run in a child process of its own: `{ wasm, manifest }`, the same bytes and manifest as building it here.
 */
export function buildJobProgramIsolated(path: string, { maxMemoryBytes = JOB_MEMORY_BYTES } = {}) {
  const dir = ownedTempDir('job-program-')
  try {
    const out = join(dir, 'program')
    const child = spawnSync(process.execPath, [...process.execArgv, import.meta.filename, '--one', path, String(maxMemoryBytes), out],
      { stdio: 'inherit' })
    if (child.status !== 0) throw new Error(`JOB_PROGRAM_BUILD_FAILED:${path}:${child.signal ?? child.status}`)
    return { wasm: readFileSync(out + '.wasm'), manifest: JSON.parse(readFileSync(out + '.json', 'utf8')) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The child of `buildJobProgramIsolated`: builds one program and writes `<out>.wasm` and `<out>.json`. */
async function buildOne([path, memory, out]: string[]) {
  if (!path || !out) throw new Error('usage: build-job-programs --one <path> <memory> <out>')
  const source = new Uint8Array(readFileSync(path))
  assertCompileBudget(source, 'JOBS_PROGRAM_TOO_COMPLEX', path)
  const program = await buildJobProgram(source, { maxMemoryBytes: Number(memory) })
  assertCompileBudget(program.bytes, 'JOBS_PROGRAM_TOO_COMPLEX', `${path} (job program)`)
  const { wasm, manifest } = continuationFile(program)
  writeFileSync(out + '.wasm', wasm)
  writeFileSync(out + '.json', JSON.stringify(manifest))
}

// The Python jobs: one CPython interpreter. `python` and `python3` run it on the terminal (its REPL
// when given no script, and `input()` waits for the terminal); `ipython` is a launcher for the
// IPython session driver, and `pip`/`pip3` for the image's pip, which fetches through the owner's
// approval and so runs as a job.
export function pythonJobs(file: string, source: string) {
  const env = pythonEnv()
  // Each starts the interpreter by its path (PYTHON_EXECUTABLE), as argv[0].
  const python = { file, source, argv: [PYTHON_EXECUTABLE], env, maxFuel: PYTHON_FUEL }
  const launcher = (...args: string[]) => ({ aliasOf: 'python3', argv: [PYTHON_EXECUTABLE, ...args], env, maxFuel: PYTHON_FUEL })
  return {
    python3: python,
    python: launcher(),
    ipython: launcher('-m', 'chronolog_ipython'),
    pip: launcher('-m', 'pip'),
    pip3: launcher('-m', 'pip'),
  }
}

/** Node.js on the terminal, and npm and npx: the same program, which goes by the name it is started under. */
export function nodeJobs(file: string, source: string) {
  const alias = (name: string) => ({ aliasOf: 'node', argv: [name], maxFuel: PYTHON_FUEL })
  return { node: { file, source, argv: ['node'], maxFuel: PYTHON_FUEL }, npm: alias('npm'), npx: alias('npx') }
}

/** The OS's shell on the terminal, as `sh` and `bash`: its prompt, and whatever a line of it starts. */
export function shellJobs(file: string, source: string) {
  return { sh: { file, source, argv: ['sh'], maxFuel: PYTHON_FUEL }, bash: { aliasOf: 'sh', argv: ['bash'], maxFuel: PYTHON_FUEL } }
}

/** The path of the interpreter the image ships at /pkg/python3 (scripts/build-python-image.ts puts it there). */
function pythonInterpreter() {
  const shipped = join(root, 'artifacts', 'python3', 'bin', 'python3.wasm')
  if (!existsSync(shipped)) throw new Error('JOBS_PYTHON_IMAGE_MISSING: run scripts/build-python-image.ts first')
  return shipped
}

/**
 * The image's commands (preinstalled.json) that get job programs, in order: each terminal program,
 * with its package, binary and bytes (`readBinary(attr, binary)`). A name two packages provide is
 * the first one's, as in the image.
 */
export interface TerminalCommandImage {
  packages: {
    attr: string
    commands: { name: string; aliasOf?: string }[]
  }[]
}

export function terminalCommands(image: TerminalCommandImage, readBinary: (attr: string, binary: string) => Uint8Array<ArrayBuffer>) {
  const seen = new Set()
  const out: { name: string, attr: string, binary: string, bytes: Uint8Array }[] = []
  for (const pkg of image.packages) {
    for (const command of pkg.commands) {
      if (seen.has(command.name)) continue
      seen.add(command.name)
      const binary = command.aliasOf ?? command.name
      const bytes = readBinary(pkg.attr, binary)
      if (!isTerminalProgram(bytes, binary) && !isTerminalProgram(bytes, command.name)) continue
      out.push({ name: command.name, attr: pkg.attr, binary, bytes })
    }
  }
  return out
}

async function main() {
  const check = process.argv.includes('--check')
  const image = JSON.parse(readFileSync(join(root, 'preinstalled.json'), 'utf8'))
  const programs: Record<string, { file: string, source: string }> = {}
  const files = new Map()
  const kept: { file: string, source: string }[] = process.argv.includes('--changed') ? Object.values(JSON.parse(readFileSync(join(root, 'jobs.json'), 'utf8')).programs) : []
  const jobProgram = (name: string, file: string, path: string, limits = { maxMemoryBytes: JOB_MEMORY_BYTES }) => {
    const bytes = readFileSync(path), source = createHash('sha256').update(bytes).digest('hex')
    if (!files.has(file)) {
      const started = Date.now()
      const built = kept.some(p => p.file === file && p.source === source) && existsSync(join(root, file))
        ? { wasm: readFileSync(join(root, file)), manifest: JSON.parse(readFileSync(join(root, file.replace(/\.wasm$/u, '.json')), 'utf8')) } : null
      const same = built?.manifest.moduleBytes !== undefined && isContinuationBuildOf(readContinuationFile(built.manifest, built.wasm, file), built.manifest.sourceHash, compileOptions(limits))
      const { wasm, manifest } = same ? built : buildJobProgramIsolated(path, limits)
      files.set(file, { wasm, manifest })
      console.log(`${name}: ${(bytes.length / 2 ** 20).toFixed(2)} MiB -> ${(wasm.length / 2 ** 20).toFixed(2)} MiB ${same ? 'kept' : `in ${Date.now() - started} ms`}`)
    }
    return source
  }
  const binaryPath = (attr: string, binary: string) => join(root, 'artifacts', attr, 'bin', binary)
  for (const { name, attr, binary } of terminalCommands(image, (attr, binary) => readFileSync(binaryPath(attr, binary)))) {
    const file = `jobs/${attr}-${binary}.continuation.wasm`
    programs[name] = { file, source: jobProgram(name, file, binaryPath(attr, binary)) }
  }
  {
    const file = 'jobs/cpython-python3.continuation.wasm'
    Object.assign(programs, pythonJobs(file, jobProgram('python3', file, pythonInterpreter(), PYTHON_JOB_LIMITS)))
  }
  // One that reads its terminal: an earlier shell runs lines only
  if (isTerminalProgram(new Uint8Array(readFileSync(SHELL_WASM_PATH)), 'sh')) {
    const file = 'jobs/sh.continuation.wasm'
    Object.assign(programs, shellJobs(file, jobProgram('sh', file, SHELL_WASM_PATH, SHELL_LIMITS)))
  }
  if (existsSync(join(root, 'node.json'))) {
    const node = nodeImageIndex(JSON.parse(readFileSync(join(root, 'node.json'), 'utf8')) as NodeImageIndex), file = 'jobs/node.continuation.wasm'
    Object.assign(programs, nodeJobs(file, jobProgram('node', file, join(root, 'artifacts', node.dir, NODE_PROGRAM), { maxMemoryBytes: node.limits.maxMemoryBytes ?? JOB_MEMORY_BYTES })))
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
  console.log('next: node scripts/pack-os-image.ts, publish the archive, and commit jobs.json with image-files.json')
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv[2] === '--one') await buildOne(process.argv.slice(3))
  else await main()
}
