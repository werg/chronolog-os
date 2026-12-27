#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Pack the OS's Node.js (packages/nodejs) into the image:
//   node scripts/build-node-image.ts --from <folder> [--check]
// <folder> is the NODE_BUILD of packages/nodejs/build.sh after its steps src … library: build/edge and data/.
// Writes packages/nix-autoport/artifacts/node/ and packages/nix-autoport/node.json, which
// nodeImagePackages (packages/wasm-os/src/node-image.ts) turns into /usr/bin/node, npm and npx.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { NODE_IMAGE_FORMAT, NODE_LIMITS, NODE_PROGRAM, nodeImageIndex, type NodeImageIndex } from '../packages/wasm-os/src/node-image.ts'

const root = resolve(import.meta.dirname, '../packages/nix-autoport'), DIR = 'node'
/** The parts of data/ that the package has: a build folder may hold more. */
const PARTS = ['icu', 'include', 'node-lib', 'node-lib.qjsb', 'node-lib.qjsb.index', 'npm', 'programs']
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function walk(path: string): string[] {
  if (!existsSync(path)) throw new Error(`NODE_IMAGE_FILE_MISSING:${path}`)
  try { return readdirSync(path).sort().flatMap(name => walk(join(path, name))) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return [path]
    throw error
  }
}

/** The index and the files of the Node.js built in `from`. */
export function buildNodeImage(from: string) {
  const files = new Map<string, Uint8Array>([[NODE_PROGRAM, new Uint8Array(readFileSync(join(from, 'build/edge')))]])
  for (const part of PARTS) for (const path of walk(join(from, 'data', part))) files.set(`lib/${relative(join(from, 'data'), path)}`, new Uint8Array(readFileSync(path)))
  const text = (path: string) => Buffer.from(files.get(path) ?? new Uint8Array()).toString('utf8')
  const header = text('lib/include/node/node_version.h')
  const version = ['MAJOR', 'MINOR', 'PATCH'].map(part => new RegExp(`#define NODE_${part}_VERSION (\\d+)`, 'u').exec(header)?.[1]).join('.')
  const index = nodeImageIndex({ format: NODE_IMAGE_FORMAT, node: version, npm: (JSON.parse(text('lib/npm/package.json')) as { version: string }).version, dir: DIR, limits: NODE_LIMITS,
    files: Object.fromEntries([...files].sort(([a], [b]) => a < b ? -1 : 1).map(([path, bytes]) => [path, sha256(bytes)])) })
  // What names the machine that built it differs on another
  const program = files.get(NODE_PROGRAM)
  if (program && Buffer.from(program).includes(resolve(from))) throw new Error(`NODE_IMAGE_BUILD_PATH: the program has the path ${resolve(from)} in it`)
  return { index, files }
}

/** The first difference between the committed index and the one just made. */
export function firstNodeDifference(committed: NodeImageIndex, rebuilt: NodeImageIndex) {
  const path = [...new Set([...Object.keys(committed.files), ...Object.keys(rebuilt.files)])].sort().find(path => committed.files[path] !== rebuilt.files[path])
  return path === undefined ? 'the versions or limits' : `${path} committed=${committed.files[path] ?? 'absent'} rebuilt=${rebuilt.files[path] ?? 'absent'}`
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { from: { type: 'string' }, check: { type: 'boolean', default: false } } })
  if (!values.from) throw new Error('usage: build-node-image.ts --from <the NODE_BUILD of packages/nodejs/build.sh> [--check]')
  const { index, files } = buildNodeImage(values.from), text = JSON.stringify(index, null, 1) + '\n', out = join(root, 'artifacts', DIR)
  console.log(`node ${index.node}, npm ${index.npm}: ${files.size} files, ${([...files.values()].reduce((n, b) => n + b.length, 0) / 2 ** 20).toFixed(1)} MiB`)
  if (values.check) {
    const committed = readFileSync(join(root, 'node.json'), 'utf8')
    if (committed !== text) throw new Error('NODE_IMAGE_DRIFT:' + firstNodeDifference(JSON.parse(committed) as NodeImageIndex, index))
    console.log('node image matches')
  } else {
    rmSync(out, { recursive: true, force: true })
    for (const [path, bytes] of files) { mkdirSync(dirname(join(out, path)), { recursive: true }); writeFileSync(join(out, path), bytes) }
    writeFileSync(join(root, 'node.json'), text)
    console.log('next: node scripts/build-job-programs.ts --changed, then node scripts/pack-os-image.ts')
  }
}
