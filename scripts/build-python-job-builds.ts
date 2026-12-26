#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Make the builds a Python job takes of the extension modules it loads (numpy's, OpenBLAS's, scipy's):
//   node scripts/build-python-job-builds.ts [--jobs <n>]
// A notebook kernel or a terminal's Python is a process that stops and resumes, so each module it
// loads with dlopen is compiled for that as its interpreter is (Chronolog's compileWasmContinuationSide),
// which is long work for a large one, inside the import. These builds are made
// here, once, for the limits of the image's Python job program (build-job-programs.ts, which goes first).
// Writes packages/nix-autoport/artifacts/python-job-builds/<key>.{wasm,json} and names them in
// python.json (`jobBuilds`). The interpreter package pins them by key (`tool.builds`), a host stores
// them (`storeOsImageBuilds`), and a device fetches the ones its imports take.
// A build whose key the index has already is kept, so only new modules (or all of them, after a
// change of Chronolog's compiler or of the job's limits) are compiled, each in a child process.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { compileWasmContinuationSide, sideBuildKey } from '@chronolog/materializer'
import { ContentAddressedStore, MemoryBytesStore, putWasmContinuationProgram } from '@chronolog/peer-session/kernel'
import { continuationFile, readContinuationFile } from '../packages/wasm-os/src/continuation-file.ts'
import { extractZipEntries } from '../packages/wasm-os/src/env.ts'
import { assertCompileBudget } from './build-job-programs.ts'
import { IMAGE_DIR } from './fetch-os-image.ts'
import { ownedTempDir } from './owned-temp-dir.ts'

export const JOB_BUILDS_DIR = 'python-job-builds'
/** What one compile of a large module may hold: OpenBLAS's 7 MB took 0.8 GB. */
const COMPILE_MEMORY_BYTES = 1.5 * 2 ** 30
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

interface PythonJobBuildIndex {
  python: { dir: string; files: Record<string, string> }
  wheelhouse?: { dir: string; files: Record<string, string> }
  jobBuilds?: { programs: Record<string, { source: string; sourceSha256: string; root?: string }> }
}

/**
 * The extension modules a Python of the image in `dir` can load, the interpreter's own and the wheels':
 * `{ source, bytes }`, `source` as in python.json's `builds` (`<dir>/<path>`, `<dir>/<wheel>!<path>`).
 */
export function* extensionModules(index: PythonJobBuildIndex, dir = IMAGE_DIR) {
  const read = (part: { dir: string }, path: string) => new Uint8Array(readFileSync(join(dir, 'artifacts', part.dir, path)))
  for (const path of Object.keys(index.python.files).sort()) {
    if (path.endsWith('.so')) yield { source: `${index.python.dir}/${path}`, bytes: read(index.python, path) }
  }
  for (const wheel of Object.keys(index.wheelhouse?.files ?? {}).sort()) {
    if (!wheel.endsWith('.whl')) continue
    const modules = extractZipEntries(read(index.wheelhouse!, wheel), { select: path => path.endsWith('.so') })
    for (const path of Object.keys(modules).sort()) yield { source: `${index.wheelhouse!.dir}/${wheel}!${path}`, bytes: modules[path] }
  }
}

/** The manifest of the image's Python job program: the limits and profile its side modules are built for. */
function pythonJobManifest(dir: string) {
  const file = JSON.parse(readFileSync(join(dir, 'jobs.json'), 'utf8')).programs.python3.file
  return JSON.parse(readFileSync(join(dir, file.replace(/\.wasm$/u, '.json')), 'utf8'))
}

/** The root of a stored build, as every store names it. */
async function buildRoot(wasm: Uint8Array, manifest: Parameters<typeof readContinuationFile>[0]) {
  const ref = await putWasmContinuationProgram(new ContentAddressedStore({ store: new MemoryBytesStore() }), readContinuationFile(manifest, new Uint8Array(wasm)), 'public')
  return ref.slice('cas:sha256-'.length)
}

interface CompiledJobBuild {
  wasm: Uint8Array
  manifest: { moduleBytes: number } & Record<string, unknown>
}

/**
 * Build what `modules` of the image in `dir` lacks, up to `jobs` at a time, write the files, remove
 * those of no module, and return the index's `jobBuilds`. `compile(source, bytes)` makes one build (`continuationFile`).
 */
export async function buildPythonJobBuilds({
  dir = IMAGE_DIR,
  jobs = 1,
  compile,
  log = _line => {},
}: {
  dir?: string
  jobs?: number
  compile?: (source: string, bytes: Uint8Array) => Promise<CompiledJobBuild>
  log?: (line: string) => void
} = {}) {
  const index = JSON.parse(readFileSync(join(dir, 'python.json'), 'utf8')) as PythonJobBuildIndex
  const main = pythonJobManifest(dir)
  const out = join(dir, 'artifacts', JOB_BUILDS_DIR)
  mkdirSync(out, { recursive: true })
  const work = ownedTempDir('python-job-builds-')
  try {
    const build = compile ?? compileIsolated(work, main)
    const programs: Record<string, { source: string; sourceSha256: string; root?: string }> = {}
    const files: Record<string, string> = {}
    const missing: { key: string; source: string; bytes: Uint8Array }[] = []
    const add = (key: string, wasm: Uint8Array, manifest: Uint8Array) => { files[`${key}.wasm`] = sha256(wasm); files[`${key}.json`] = sha256(manifest) }
    for (const { source, bytes } of extensionModules(index, dir)) {
      if (!bytes) continue
      const sourceSha256 = sha256(bytes), key = sideBuildKey(main, sourceSha256)
      if (Object.hasOwn(programs, key)) continue
      const entry = { source, sourceSha256, root: index.jobBuilds?.programs[key]?.root }
      programs[key] = entry
      const keptWasm = join(out, `${key}.wasm`)
      const keptJson = join(out, `${key}.json`)
      if (entry.root !== undefined && existsSync(keptWasm) && existsSync(keptJson)) add(key, readFileSync(keptWasm), readFileSync(keptJson))
      else missing.push({ key, source, bytes })
    }
    log(`${Object.keys(programs).length} modules, ${missing.length} to build`)
    // The largest first, so none is left to run alone at the end
    missing.sort((a, b) => b.bytes.length - a.bytes.length)
    await Promise.all(Array.from({ length: jobs }, async () => {
      for (let next = missing.shift(); next !== undefined; next = missing.shift()) {
        const { key, source, bytes } = next, started = Date.now()
        const { wasm, manifest: rest } = await build(source, bytes)
        assertCompileBudget(wasm.subarray(0, rest.moduleBytes), 'PYTHON_IMAGE_TOO_COMPLEX', `${source} (job build)`)
        const manifest = Buffer.from(JSON.stringify(rest))
        const prog = programs[key]
        if (prog) prog.root = await buildRoot(wasm, rest as unknown as Parameters<typeof buildRoot>[1])
        writeFileSync(join(out, `${key}.wasm`), wasm)
        writeFileSync(join(out, `${key}.json`), manifest)
        add(key, wasm, manifest)
        log(`${source}: ${(bytes.length / 2 ** 20).toFixed(2)} MiB -> ${(wasm.length / 2 ** 20).toFixed(2)} MiB in ${((Date.now() - started) / 1000).toFixed(0)} s`)
      }
    }))
    for (const file of readdirSync(out)) if (!Object.hasOwn(files, file)) rmSync(join(out, file))
    const sorted = <T>(entries: Record<string, T>) => Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a < b ? -1 : 1))
    return { dir: JOB_BUILDS_DIR, programs: sorted(programs), files: sorted(files) }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** Compiles in a child process: one process uses one core. */
function compileIsolated(work: string, main: unknown): (source: string, bytes: Uint8Array) => Promise<CompiledJobBuild> {
  let n = 0
  writeFileSync(join(work, 'main.json'), JSON.stringify(main))
  return async (source: string, bytes: Uint8Array): Promise<CompiledJobBuild> => {
    const base = join(work, String(n++))
    writeFileSync(base + '.so', bytes)
    const child = spawn(process.execPath, [...process.execArgv, import.meta.filename, '--one', join(work, 'main.json'), base], { stdio: 'inherit' })
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (status, signal) => resolve(signal ?? status)) })
    if (code !== 0) throw new Error(`PYTHON_JOB_BUILD_FAILED:${source}:${code}`)
    const built = { manifest: JSON.parse(readFileSync(base + '.json', 'utf8')), wasm: new Uint8Array(readFileSync(base + '.wasm')) }
    for (const type of ['so', 'json', 'wasm']) rmSync(`${base}.${type}`)
    return built
  }
}

/** The child of `compileIsolated`: compiles `<base>.so` for the job in `main`. */
function compileOne(main: string, base: string) {
  const { wasm, manifest } = continuationFile(compileWasmContinuationSide(JSON.parse(readFileSync(main, 'utf8')), new Uint8Array(readFileSync(base + '.so'))))
  writeFileSync(base + '.wasm', wasm)
  writeFileSync(base + '.json', JSON.stringify(manifest))
}

/** Name the builds `buildPythonJobBuilds` makes in python.json. */
export async function refreshPythonJobBuilds({ dir = IMAGE_DIR, ...options }: Parameters<typeof buildPythonJobBuilds>[0] = {}) {
  const jobBuilds = await buildPythonJobBuilds({ dir, ...options })
  const path = join(dir, 'python.json')
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), jobBuilds }, null, 1) + '\n')
  return jobBuilds
}

/** How many compile at once: `--jobs`, else as many as there are cores and memory free for them. */
export const compileJobs = (asked: string | undefined) => asked !== undefined ? Number(asked)
  : Math.max(1, Math.min(availableParallelism(), Math.floor(process.availableMemory() / COMPILE_MEMORY_BYTES)))

if (process.argv[1] === import.meta.filename) {
  if (process.argv[2] === '--one') {
    const mainArg = process.argv[3]
    const baseArg = process.argv[4]
    if (!mainArg || !baseArg) throw new Error('Expected main and base arguments for --one')
    compileOne(mainArg, baseArg)
  }
  else {
    const { values } = parseArgs({ options: { jobs: { type: 'string' } } })
    await refreshPythonJobBuilds({ jobs: compileJobs(values.jobs), log: line => console.log(line) })
    console.log('next: node scripts/pack-os-image.ts, publish the archive, and commit python.json with image-files.json')
  }
}
