// SPDX-License-Identifier: MIT
// Joins what the other steps made into the image, as packages/image/default.nix runs it:
//   node join.ts <parts.json> <hashes> <out>      <hashes>: the Nix hash of each converted package's folder, a line each
// $out has the layout of packages/nix-autoport: artifacts/, jobs/ and the indexes. A path in `Parts` is another step's output.
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { WASI_PROC_V3_BUILDER } from '@chronolog/materializer'
import { buildClangImage } from '../../scripts/build-clang-image.ts'
import { nodeJobs, pythonJobs, shellJobs } from '../../scripts/build-job-programs.ts'
import { buildNodeImage } from '../../scripts/build-node-image.ts'
import { buildPythonImage, BUILDS_DIR, PYTHON_DIR, WHEELS_DIR } from '../../scripts/build-python-image.ts'
import { JOB_BUILDS_DIR } from '../../scripts/build-python-job-builds.ts'
import { buildRustImage } from '../../scripts/build-rust-image.ts'
import { preinstalledIndex } from '../../scripts/nix-autoport.ts'
import { JOBS_FORMAT } from '../wasm-os/src/jobs.ts'
import { TOOL_BUILDS_DIR } from '../wasm-os/src/os.ts'
import { commandsOf, REAL_USES } from '../nix-autoport/real-uses.ts'
import { PYTHON_LIMITS } from '../wasm-os/src/program-forms.ts'
import { TOOL_BUILDS_FORMAT } from '../wasm-os/src/wasi-package.ts'

type Form = { source: string, sourceSha256: string, root: string }
type Prepared = { package: Parameters<typeof preinstalledIndex>[1]['packages'][number], jobs: Record<string, { file: string, source: string }> }
interface Parts {
  /** In the image's order: the first package with a command's name provides it. `output` is the converted package, `prepared` what prepare.ts made of it. */
  packages: { output: string, prepared: string }[]
  python: { image: string, wheelhouse: string, build: string, modules: { prepared: string, wheel?: string }[] }
  clang: string
  rust: string
  node?: string
  jobs: { sh: string, python3: string, node?: string }
  tools: Record<string, string>
}

const [from, hashes, out] = process.argv.slice(2)
if (from === undefined || hashes === undefined || out === undefined) throw new Error('usage: join.ts <parts.json> <hashes> <out>')
const parts = JSON.parse(readFileSync(from, 'utf8')) as Parts
const read = <T>(...path: string[]) => JSON.parse(readFileSync(join(...path), 'utf8')) as T
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const sorted = <T>(entries: Record<string, T>) => Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a < b ? -1 : 1))
const index = (name: string, value: unknown, indent = 1) => { writeFileSync(join(out, name), JSON.stringify(value, null, indent) + '\n') }
const put = (path: string, bytes: Uint8Array) => { mkdirSync(dirname(join(out, path)), { recursive: true }); writeFileSync(join(out, path), bytes) }
const copy = (path: string, source: string) => { mkdirSync(dirname(join(out, path)), { recursive: true }); copyFileSync(source, join(out, path)) }

const jobs: Prepared['jobs'] = {}, packages: Prepared['package'][] = [], taken = new Set<string>()
const narHashes = readFileSync(hashes, 'utf8').trim().split('\n')
if (narHashes.length !== parts.packages.length) throw new Error('a hash is missing')
let bytes = 0
for (const [i, { output, prepared }] of parts.packages.entries()) {
  const made = read<Prepared>(prepared, 'index.json'), { attr, target, pname, version, primary, data, overlaySha256, commands: all } = made.package
  // Those a real use of the package shows to work: `tested.<attr>` runs the uses
  const used = new Set((REAL_USES[attr] ?? []).flatMap(commandsOf)), commands = all.filter(c => used.has(c.name))
  if (commands.length === 0) throw new Error(`no use of ${attr} is written in packages/nix-autoport/real-uses.ts`)
  cpSync(output, join(out, 'artifacts', attr), { recursive: true, dereference: true })
  cpSync(join(prepared, 'jobs'), join(out, 'jobs'), { recursive: true })
  packages.push({ attr, target, pname, version, primary, narHash: narHashes[i]!, data, overlaySha256, commands })
  bytes += [...all.filter(c => c.aliasOf === undefined).map(c => join('bin', c.name)), ...data].reduce((n, file) => n + readFileSync(join(output, file)).length, 0)
  for (const { name } of commands) {
    if (taken.has(name)) continue
    taken.add(name)
    if (made.jobs[name]) jobs[name] = made.jobs[name]
  }
}
index('preinstalled.json', preinstalledIndex(join(out, 'artifacts'), { bytes, packages, skipped: [] }), 2)

for (const [name, tree, build] of [['clang', parts.clang, buildClangImage], ['rust', parts.rust, buildRustImage], ['node', parts.node, buildNodeImage]] as const) {
  if (tree === undefined) continue
  const made = build(tree)
  for (const [path, file] of made.files) put(`artifacts/${made.index.dir}/${path}`, file)
  index(`${name}.json`, made.index)
}

const python = await buildPythonImage({ from: parts.python.image, wheelhouse: parts.python.wheelhouse, bytecode: true, audited: true })
for (const [path, file] of python.files) put(`artifacts/${path}`, file)
/** The forms of the interpreter and of each module, by the key a run asks for them by. */
const builds: Record<string, Form & { lowering: string }> = {}, jobBuilds: Record<string, Form> = {}, files = { builds: {} as Record<string, string>, jobBuilds: {} as Record<string, string> }
const interpreter = read<Record<string, { sourceHash: string, root: string }>>(parts.python.build, 'json')
for (const [key, { sourceHash, root }] of Object.entries(interpreter)) {
  builds[key] = { lowering: 'main', source: `${PYTHON_DIR}/bin/python3.wasm`, sourceSha256: sourceHash, root }
  copy(`artifacts/${BUILDS_DIR}/${key}.wasm`, join(parts.python.build, 'wasm'))
}
for (const { prepared, wheel } of parts.python.modules) {
  const file = wheel === undefined ? undefined : readdirSync(wheel).find(name => name.endsWith('.whl'))
  const place = file === undefined ? `${PYTHON_DIR}/lib/` : `${WHEELS_DIR}/${file}!`, made = read<{ builds: Record<string, Form>, jobBuilds: Record<string, Form> }>(prepared, 'index.json')
  for (const [key, form] of Object.entries(made.builds)) {
    builds[key] ??= { lowering: 'side', ...form, source: place + form.source }
    copy(`artifacts/${BUILDS_DIR}/${key}.wasm`, join(prepared, 'builds', `${key}.wasm`))
  }
  for (const [key, form] of Object.entries(made.jobBuilds)) {
    jobBuilds[key] ??= { ...form, source: place + form.source }
    for (const type of ['wasm', 'json']) copy(`artifacts/${JOB_BUILDS_DIR}/${key}.${type}`, join(prepared, 'job-builds', `${key}.${type}`))
  }
}
for (const [part, dir] of [['builds', BUILDS_DIR], ['jobBuilds', JOB_BUILDS_DIR]] as const) {
  for (const name of readdirSync(join(out, 'artifacts', dir)).sort()) files[part][name] = sha256(join(out, 'artifacts', dir, name))
}
index('python.json', { ...python.index,
  builds: { dir: BUILDS_DIR, maxMemoryBytes: PYTHON_LIMITS.maxMemoryBytes, builder: WASI_PROC_V3_BUILDER, programs: sorted(builds), files: files.builds },
  jobBuilds: { dir: JOB_BUILDS_DIR, programs: sorted(jobBuilds), files: files.jobBuilds } })

for (const [name, file, named] of [['python3', 'jobs/cpython-python3.continuation.wasm', pythonJobs], ['sh', 'jobs/sh.continuation.wasm', shellJobs], ['node', 'jobs/node.continuation.wasm', nodeJobs]] as const) {
  const made = parts.jobs[name]
  if (made === undefined) continue
  copy(file, join(made, 'wasm'))
  copy(file.replace(/wasm$/u, 'json'), join(made, 'json'))
  Object.assign(jobs, named(file, read<{ sourceHash: string }>(made, 'json').sourceHash))
}
index('jobs.json', { format: JOBS_FORMAT, programs: Object.fromEntries(Object.entries(jobs).sort(([a], [b]) => a.localeCompare(b))) }, 2)

const programs: Record<string, object> = {}
for (const [tool, made] of Object.entries(parts.tools)) {
  for (const [key, form] of Object.entries(read<Record<string, { root: string }>>(made, 'json'))) {
    programs[key] = { tool, ...form }
    copy(`artifacts/${TOOL_BUILDS_DIR}/${form.root}.wasm`, join(made, 'wasm'))
  }
}
index('tool-builds.json', { format: TOOL_BUILDS_FORMAT, dir: TOOL_BUILDS_DIR, programs: sorted(programs) })
console.log(`${packages.length} packages, ${Object.keys(jobs).length} terminal commands, ${Object.keys(programs).length} tools, ${Object.keys(builds).length + Object.keys(jobBuilds).length} forms of Python and its modules`)
