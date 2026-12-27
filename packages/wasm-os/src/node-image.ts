// SPDX-License-Identifier: MIT
// Browser-safe: the image's Node.js (packages/nodejs) as /usr/bin/node, npm and npx: one package under three names.
// scripts/build-node-image.ts packs it into packages/nix-autoport/artifacts/node/ with an index (node.json):
//   bin/node.wasm    the program
//   lib/node-lib…    Node's own library, and the compiled form of it that the program reads
//   lib/icu/         ICU's data, a file for each item: a run reads those of the languages it uses
//   lib/include/     what addons are compiled with
//   lib/npm/         npm
//   lib/programs/    programs of the OS under the names that npm packages look for
import { casRef, putBlobDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { withCasBatch } from './internal/util.ts'
import { pinnedWasiToolBuilds, putWasiToolPackage, toolLimits } from './wasi-package.ts'

import type { ContentAddressedStore } from '@chronolog/peer-session/kernel'
type ProgramLimits = import('./wasi-package.ts').ProgramLimits
/** `node.json`, the index of the packed Node.js. */
export interface NodeImageIndex {
  format: string
  dir: string
  files: Record<string, string> // path below `dir` -> its SHA-256
  limits: ProgramLimits
  node: string
  npm: string
}

export const NODE_IMAGE_FORMAT = 'chronolog-os-node-image/v1'
export const NODE_COMMANDS = Object.freeze(['node', 'npm', 'npx'])
export const NODE_PROGRAM = 'bin/node.wasm'
/** Memory that a program does not use costs nothing. TypeScript needs over 100 MiB for the smallest program. */
export const NODE_LIMITS = Object.freeze({ maxMemoryBytes: 2 * 1024 ** 3 })
/** What a Node.js cannot start without, and what npm is. */
export const NODE_IMAGE_REQUIRED = Object.freeze([NODE_PROGRAM, 'lib/node-lib.qjsb', 'lib/node-lib.qjsb.index', 'lib/node-lib/internal/bootstrap/node.js',
  'lib/include/node/node_api.h', 'lib/npm/bin/npm-cli.js', 'lib/npm/npmrc', 'lib/programs/esbuild'])

/** The index, or an error that names what is wrong with it. */
export function nodeImageIndex(index: NodeImageIndex): NodeImageIndex {
  if (index?.format !== NODE_IMAGE_FORMAT || typeof index.dir !== 'string' || typeof index.node !== 'string' || typeof index.npm !== 'string' ||
      !index.files || typeof index.files !== 'object') throw new Error('NODE_IMAGE_INDEX_INVALID')
  const lacks = NODE_IMAGE_REQUIRED.find(path => !Object.hasOwn(index.files, path))
  if (lacks !== undefined) throw new Error(`NODE_IMAGE_FILE_MISSING:${lacks}`)
  toolLimits(index.limits)
  return index
}

/**
 * Store the image's Node.js in `cas` and return `{ command: pkgRef }` for NODE_COMMANDS. `readFile(path)` returns the
 * bytes of a path below the artifacts directory (`node/bin/node.wasm`). `continuation` is its job program, stored;
 * `toolBuilds` is the image's tool-builds index.
 */
export async function nodeImagePackages(cas: ContentAddressedStore, { index, readFile, toolBuilds = null, continuation = null }: {
  index: NodeImageIndex, readFile: (path: string) => Uint8Array | Promise<Uint8Array>, toolBuilds?: unknown, continuation?: string | null }): Promise<Record<string, string>> {
  const { dir, files, limits, node } = nodeImageIndex(index)
  const read = async (path: string) => {
    const bytes = await readFile(`${dir}/${path}`)
    if (!(bytes instanceof Uint8Array)) throw new Error(`NODE_IMAGE_FILE_MISSING:${path}`)
    return bytes
  }
  return withCasBatch(cas, async (store: ContentAddressedStore) => {
    const lib: Record<string, Uint8Array> = {}
    for (const path of Object.keys(files).sort()) if (path.startsWith('lib/')) lib[path.slice(4)] = await read(path)
    const libRoot = (await putTreeDag(store, lib, 'public')).ref
    const bytes = await read(NODE_PROGRAM), wasmRef = casRef((await putBlobDag(store, bytes, 'public')).hash)
    const builds = await pinnedWasiToolBuilds(toolBuilds, bytes, { maxMemoryBytes: limits.maxMemoryBytes ?? NODE_LIMITS.maxMemoryBytes })
    const { ref } = await putWasiToolPackage(store, {
      name: 'node', version: node, wasmRef, binName: 'node', commands: NODE_COMMANDS, libRoot, startOf: 'node', limits, builds, continuation,
      description: `Node.js ${node} with npm ${index.npm}`,
    })
    return Object.fromEntries(NODE_COMMANDS.map(command => [command, ref]))
  })
}
