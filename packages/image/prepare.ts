// SPDX-License-Identifier: MIT
// Makes the forms the image has its programs in, as packages/image/default.nix runs it for each of them:
//   node prepare.ts package <package> <out>            a converted package: $out/index.json, what the indexes say of it, and $out/jobs/,
//                                                      each of its terminal programs as a job, which stops where it waits and goes on
//   node prepare.ts job <program> <limits> <out>       one program as a job: $out/{wasm,json}
//   node prepare.ts tool <program> <limits> <out>      one program ready to run once: $out/{wasm,json}
//   node prepare.ts interpreter <image> <out>          the Python interpreter of an interpreter image as it ships: $out/python3.wasm
//   node prepare.ts modules <folder> <job.json> <out>  the extension modules below a folder: ready to load in $out/builds/, and for the job in $out/job-builds/;
//                                                      $out/index.json says what each was made of
// `limits` is a name in LIMITS. A form follows from the program, this file with what it imports, and Chronolog's compiler, and from nothing else.
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { compileWasmContinuationSide, sideBuildKey, wasiProcV3BuildKey, wasiProcV3BuildSource } from '@chronolog/materializer'
import { compileWasmContinuation, ContentAddressedStore, MemoryBytesStore, putBlobDag, putWasmContinuationProgram, wasiProcV3Build, WASM_COMPILE_BUDGET, wasmCompileCost } from '@chronolog/peer-session/kernel'
import { continuationFile, readContinuationFile } from '../wasm-os/src/continuation-file.ts'
import { exportNamedFunction, stripCustomSections } from '../wasm-os/src/python-wasm.ts'
import { COMMAND_MEMORY_BYTES, isTerminalProgram, JOB_MEMORY_BYTES, jobForm, NODE_LIMITS, PYTHON_LIMITS, SHELL_LIMITS, toolBuildKey, toolLowering } from '../wasm-os/src/program-forms.ts'
import type { OutputManifest } from '../wasm-os/src/nix/binary.ts'

const LIMITS: Record<string, number> = { job: JOB_MEMORY_BYTES, command: COMMAND_MEMORY_BYTES, shell: SHELL_LIMITS.maxMemoryBytes, python: PYTHON_LIMITS.maxMemoryBytes, node: NODE_LIMITS.maxMemoryBytes }
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const store = () => new ContentAddressedStore({ store: new MemoryBytesStore() })
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'

/** Refuses what every run would refuse as `wasi:module_too_complex`: a function over Chronolog's compile budget. */
function withinBudget(bytes: Uint8Array, what: string) {
  const cost = wasmCompileCost(bytes)
  if (cost !== null) throw new Error(`PROGRAM_TOO_COMPLEX: ${what}: function ${cost.functionIndex} has ${cost.locals} locals in ${cost.blocks} blocks, over ${WASM_COMPILE_BUDGET} pairs. Build it with -O2 or wasm-opt --coalesce-locals`)
}

async function job(bytes: Uint8Array, maxMemoryBytes: number, path: string, out: string) {
  withinBudget(bytes, path)
  const program = await compileWasmContinuation(bytes, jobForm(maxMemoryBytes))
  withinBudget(program.bytes, `${path} as a job`)
  const { wasm, manifest } = continuationFile(program)
  writeFileSync(`${out}wasm`, wasm)
  writeFileSync(`${out}json`, json(manifest))
}

const forms: Record<string, (...args: string[]) => Promise<void>> = {
  async package(dir, out) {
    const { attr, target, pname, version, primary, nixpkgsRev, overlaySha256, binaries } = JSON.parse(readFileSync(join(dir!, 'autoport.json'), 'utf8')) as OutputManifest
    const files = new Map(binaries.filter(b => b.aliasOf === undefined).map(b => [b.name, new Uint8Array(readFileSync(join(dir!, b.file!)))]))
    const jobs: Record<string, { file: string, source: string }> = {}
    mkdirSync(join(out!, 'jobs'), { recursive: true })
    for (const { name, aliasOf = name } of binaries) {
      const bytes = files.get(aliasOf)!
      if (!isTerminalProgram(bytes, aliasOf) && !isTerminalProgram(bytes, name)) continue
      const file = `jobs/${attr}-${aliasOf}.continuation.wasm`
      if (!Object.values(jobs).some(made => made.file === file)) await job(bytes, JOB_MEMORY_BYTES, file, join(out!, file.replace(/wasm$/u, '')))
      jobs[name] = { file, source: sha256(bytes) }
    }
    const share = join(dir!, 'share')
    const data = readdirSync(dir!).includes('share') ? readdirSync(share, { recursive: true, withFileTypes: true }).filter(e => !e.isDirectory()).map(e => relative(dir!, join(e.parentPath, e.name))).sort() : []
    const commands = binaries.map(({ name, aliasOf = name, limits }) =>
      ({ name, sha256: sha256(files.get(aliasOf)!), bytes: files.get(aliasOf)!.length, ...(aliasOf === name ? {} : { aliasOf }), ...(limits ? { limits } : {}) }))
    writeFileSync(join(out!, 'index.json'), json({ nixpkgsRev, package: { attr, target, pname, version, primary, data, overlaySha256, commands }, jobs }))
  },
  async job(path, limits, out) {
    mkdirSync(out!, { recursive: true })
    await job(new Uint8Array(readFileSync(path!)), LIMITS[limits!]!, path!, `${out!}/`)
  },
  async tool(path, limits, out) {
    const bytes = new Uint8Array(readFileSync(path!)), maxMemoryBytes = LIMITS[limits!]!
    withinBudget(bytes, path!)
    const built = wasiProcV3Build(bytes, { maxMemoryBytes, lowering: toolLowering(bytes) })
    const { hash: root } = await putBlobDag(store(), built, 'public')
    mkdirSync(out!, { recursive: true })
    writeFileSync(join(out!, 'wasm'), built)
    writeFileSync(join(out!, 'json'), json({ [toolBuildKey(bytes, maxMemoryBytes)]: { sourceHash: sha256(bytes), maxMemoryBytes, bytes: built.byteLength, root } }))
  },
  // A job delivers Ctrl-C through libc's `raise`. Names and debug sections stay here
  async interpreter(image, out) {
    const wasm = stripCustomSections(exportNamedFunction(readFileSync(join(image!, 'bin/python3.wasm')), 'raise'))
    if (!WebAssembly.Module.exports(new WebAssembly.Module(new Uint8Array(wasm))).some(e => e.name === 'raise' && e.kind === 'function')) {
      throw new Error('the interpreter has no `raise` to export: link with -Wl,--export=raise, or keep the name section')
    }
    mkdirSync(out!, { recursive: true })
    writeFileSync(join(out!, 'python3.wasm'), wasm)
  },
  async modules(dir, main, out) {
    const job = JSON.parse(readFileSync(main!, 'utf8')) as Parameters<typeof compileWasmContinuationSide>[0], { maxMemoryBytes } = PYTHON_LIMITS
    const builds: Record<string, { source: string, sourceSha256: string, root: string }> = {}, jobBuilds: typeof builds = {}
    for (const part of ['builds', 'job-builds']) mkdirSync(join(out!, part), { recursive: true })
    for (const source of (readdirSync(dir!, { recursive: true }) as string[]).filter(path => path.endsWith('.so')).sort()) {
      const bytes = new Uint8Array(readFileSync(join(dir!, source))), sourceSha256 = sha256(bytes), jobKey = sideBuildKey(job, sourceSha256)
      if (Object.hasOwn(jobBuilds, jobKey)) continue
      const built = wasiProcV3Build(bytes, { maxMemoryBytes, lowering: 'side' })
      withinBudget(built, source)
      const key = wasiProcV3BuildKey(wasiProcV3BuildSource(bytes, 'side'), { maxMemoryBytes, lowering: 'side' })
      writeFileSync(join(out!, 'builds', `${key}.wasm`), built)
      builds[key] = { source, sourceSha256, root: (await putBlobDag(store(), built, 'public')).hash }
      const { wasm, manifest } = continuationFile(compileWasmContinuationSide(job, bytes))
      withinBudget(wasm.subarray(0, manifest.moduleBytes), `${source} for the job`)
      writeFileSync(join(out!, 'job-builds', `${jobKey}.wasm`), wasm)
      writeFileSync(join(out!, 'job-builds', `${jobKey}.json`), JSON.stringify(manifest))
      const ref = await putWasmContinuationProgram(store(), readContinuationFile(manifest, wasm), 'public')
      jobBuilds[jobKey] = { source, sourceSha256, root: ref.slice('cas:sha256-'.length) }
    }
    writeFileSync(join(out!, 'index.json'), json({ builds, jobBuilds }))
  },
}

const [name = '', ...args] = process.argv.slice(2), form = Object.hasOwn(forms, name) ? forms[name] : undefined
if (form === undefined || args.length !== form.length || (['job', 'tool'].includes(name) && !Object.hasOwn(LIMITS, args[1]!))) {
  throw new Error('usage: prepare.ts package <package> <out> | job|tool <program> <' + Object.keys(LIMITS).join('|') + '> <out> | interpreter <image> <out> | modules <folder> <job.json> <out>')
}
await form(...args)
