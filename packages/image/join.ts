// SPDX-License-Identifier: MIT
// Joins what the other steps made into the image, as packages/image/default.nix runs it:
//   node join.ts <parts.json> <hashes> <out>      <hashes>: the Nix hash of each converted package's folder, a line each
// $out has the layout of packages/nix-autoport: artifacts/, jobs/ and the indexes. A path in `Parts` is another step's output.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { commandsOf, REAL_USES } from '../nix-autoport/real-uses.ts'
import { JOBS_FORMAT } from '../wasm-os/src/jobs.ts'
import { PREINSTALLED_FORMAT } from '../wasm-os/src/preinstalled.ts'
import { bunJobs, nodeJobs, pythonJobs, shellJobs, toolBuilds } from './commands.ts'
import { buildPythonImage, pythonForms } from './python.ts'
import { bunImage, clangImage, nodeImage, rustImage } from './toolchains.ts'

type Prepared = {
  nixpkgsRev: string
  package: { attr: string, target: string, pname: string, version: string, primary: string | null, data: string[], overlaySha256: string,
    commands: { name: string, sha256: string, bytes: number, aliasOf?: string }[] }
  jobs: Record<string, { file: string, source: string }>
}
interface Parts {
  /** In the image's order: the first package with a command's name provides it. `output` is the converted package, `prepared` what prepare.ts made of it. */
  packages: { output: string, prepared: string }[]
  python: { image: string, wheelhouse: string, build: string, modules: { prepared: string, wheel?: string }[] }
  clang: string
  rust: string
  node: string
  bun?: string
  jobs: { sh: string, python3: string, node: string, bun?: string }
  tools: Record<string, string>
}

const [from, hashes, out] = process.argv.slice(2)
if (from === undefined || hashes === undefined || out === undefined) throw new Error('usage: join.ts <parts.json> <hashes> <out>')
const parts = JSON.parse(readFileSync(from, 'utf8')) as Parts
const read = <T>(...path: string[]) => JSON.parse(readFileSync(join(...path), 'utf8')) as T
const index = (name: string, value: unknown, indent = 1) => { writeFileSync(join(out, name), JSON.stringify(value, null, indent) + '\n') }
const put = (path: string, bytes: Uint8Array) => { mkdirSync(dirname(join(out, path)), { recursive: true }); writeFileSync(join(out, path), bytes) }
const copy = (path: string, source: string) => { mkdirSync(dirname(join(out, path)), { recursive: true }); copyFileSync(source, join(out, path)) }
/** Every file of a store folder. The folders are made here: the store's own cannot be written to. */
const copyTree = (path: string, source: string) => {
  for (const file of readdirSync(source, { recursive: true, encoding: 'utf8' })) if (statSync(join(source, file)).isFile()) copy(join(path, file), join(source, file))
}

const jobs: Prepared['jobs'] = {}, packages: (Prepared['package'] & { narHash: string })[] = [], taken = new Set<string>()
/** The prepared form of each terminal command, once for all its names, and the folder it is in. */
const forms = new Map<string, string>()
const narHashes = readFileSync(hashes, 'utf8').trim().split('\n')
if (narHashes.length !== parts.packages.length) throw new Error('a hash is missing')
let bytes = 0, nixpkgsRev = ''
for (const [i, { output, prepared }] of parts.packages.entries()) {
  const made = read<Prepared>(prepared, 'index.json'), { attr, target, pname, version, primary, data, overlaySha256, commands: all } = made.package
  // Those a real use of the package shows to work: `tested.<attr>` runs the uses
  const used = new Set((REAL_USES[attr] ?? []).flatMap(commandsOf)), commands = all.filter(c => used.has(c.name))
  if (nixpkgsRev !== '' && nixpkgsRev !== made.nixpkgsRev) throw new Error(`${attr} is of another nixpkgs`)
  nixpkgsRev = made.nixpkgsRev
  if (commands.length === 0) throw new Error(`no use of ${attr} is written in packages/nix-autoport/real-uses.ts`)
  copyTree(join('artifacts', attr), output)
  packages.push({ attr, target, pname, version, primary, narHash: narHashes[i]!, data, overlaySha256, commands })
  bytes += [...all.filter(c => c.aliasOf === undefined).map(c => join('bin', c.name)), ...data].reduce((n, file) => n + readFileSync(join(output, file)).length, 0)
  for (const { name } of commands) {
    if (taken.has(name)) continue
    taken.add(name)
    const job = made.jobs[name]
    if (job) { jobs[name] = job; forms.set(job.file, prepared) }
  }
}
for (const [file, prepared] of forms) for (const path of [file, file.replace(/wasm$/u, 'json')]) copy(path, join(prepared, path))
const overlays = new Set(packages.map(p => p.overlaySha256))
index('preinstalled.json', { format: PREINSTALLED_FORMAT, bytes, nixpkgsRev, ...(overlays.size === 1 ? { overlaySha256: [...overlays][0] } : {}), packages }, 2)

const toolchains: Record<string, { index: { dir: string }, files: Map<string, Uint8Array> }> = {
  clang: clangImage(parts.clang),
  rust: rustImage(parts.rust),
  node: nodeImage(parts.node),
  ...(parts.bun !== undefined ? { bun: bunImage(parts.bun) } : {}),
}
for (const [name, made] of Object.entries(toolchains)) {
  for (const [path, file] of made.files) put(`artifacts/${made.index.dir}/${path}`, file)
  index(`${name}.json`, made.index)
}

const python = await buildPythonImage({ from: parts.python.image, wheelhouse: parts.python.wheelhouse, bytecode: true })
for (const [path, file] of python.files) put(`artifacts/${path}`, file)
index('python.json', { ...python.index, ...pythonForms(parts.python, out) })

for (const [name, file, named] of [['python3', 'jobs/cpython-python3.continuation.wasm', pythonJobs], ['sh', 'jobs/sh.continuation.wasm', shellJobs], ['node', 'jobs/node.continuation.wasm', nodeJobs], ...(parts.jobs.bun !== undefined ? [['bun', 'jobs/bun.continuation.wasm', bunJobs] as const] : [])] as const) {
  const made = parts.jobs[name]!
  copy(file, join(made, 'wasm'))
  copy(file.replace(/wasm$/u, 'json'), join(made, 'json'))
  Object.assign(jobs, named(file, read<{ sourceHash: string }>(made, 'json').sourceHash))
}
index('jobs.json', { format: JOBS_FORMAT, programs: Object.fromEntries(Object.entries(jobs).sort(([a], [b]) => a.localeCompare(b))) }, 2)

index('tool-builds.json', toolBuilds(parts.tools, out))
console.log(`${packages.length} packages, ${Object.keys(jobs).length} terminal commands, ${Object.keys(parts.tools).length} tools`)
