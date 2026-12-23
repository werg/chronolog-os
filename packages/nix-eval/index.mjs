// SPDX-License-Identifier: MIT
// The packages that give an OS its `nix`: the program (LGPL-2.1-or-later, README.md) under the names
// it answers to, and source trees such as nixpkgs. scripts/build-nix-eval.mjs makes their files.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { encodeCanonicalCbor } from '@chronolog/peer-session/canonical'
import { casRef, putBlobDag, putPackageDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { putWasiToolPackage, toolLimits } from '../wasm-os/src/wasi-package.mjs'
import { extensionImports } from '../wasm-os/src/wasi-ext.mjs'
import { PART_BYTES, SOURCE_FORMAT } from './source-tree.mjs'

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/** @import { CasRef } from '../wasm-os/src/shapes.mjs' */

export const NIX_ARTIFACTS = resolve(import.meta.dirname, 'artifacts')
export const NIX_VERSION = '2.35.3'
export const NIX_COMMANDS = Object.freeze(['nix', 'nix-instantiate', 'nix-build'])
// What nixpkgs takes: hello 5e9 fuel in 115 MiB, git 11e9 in 170 MiB, firefox 60e9 in 575 MiB. The
// limits are those an OS gives any program, so an expression that never ends still stops.
export const NIX_LIMITS = Object.freeze({ maxMemoryBytes: 1024 * 1024 * 1024, maxFuel: 100_000_000_000 })

/** What the program's packages carry beside it: its licence, and where its source is. */
const NOTICE = (/** @type {string} */ source) => `This nix is brix (https://github.com/j-baker/brix) with changes, under the GNU Lesser General Public
License, version 2.1 or later: COPYING. The source it was built from is
${source}
`

/**
 * Store the program as a package per command.
 * @param {ContentAddressedStore} cas
 * @param {Uint8Array} program nix.wasm
 * @param {string} source where its source is published
 * @returns {Promise<Record<string, CasRef>>} command -> package ref
 */
export async function putNixProgram(cas, program, source) {
  const wasmRef = casRef((await putBlobDag(cas, program, 'public')).hash)
  const { ref: libRoot } = await putTreeDag(cas, { COPYING: new Uint8Array(readFileSync(join(import.meta.dirname, 'COPYING'))), NOTICE: NOTICE(source) }, 'public')
  /** @type {Record<string, CasRef>} */
  const packages = {}
  for (const name of NIX_COMMANDS) {
    packages[name] = (await putWasiToolPackage(cas, { name, version: NIX_VERSION, wasmRef, libRoot, binName: name, limits: toolLimits(NIX_LIMITS),
      description: 'Evaluates Nix expressions and nixpkgs (brix, LGPL-2.1-or-later)' })).ref
  }
  return packages
}

/** Fan-out and leaf of a CAS blob (`putBlobDag`). */
const FANOUT = 64, LEAF_BYTES = 64 * 1024

/**
 * Store the concatenation of blobs that are whole leaves, but for the last: what `putBlobDag` gives
 * for the joined bytes, made of the leaves already stored.
 * @param {ContentAddressedStore} cas
 * @param {readonly { hash: string, bytes: number }[]} leaves
 * @returns {Promise<CasRef>}
 */
async function joinLeaves(cas, leaves) {
  let level = [...leaves]
  while (level.length > 1) {
    /** @type {typeof level} */
    const above = []
    for (let i = 0; i < level.length; i += FANOUT) {
      const children = level.slice(i, i + FANOUT)
      const bytes = children.reduce((sum, child) => sum + child.bytes, 0)
      const node = encodeCanonicalCbor(new Map(/** @type {[string, import('@chronolog/peer-session/canonical').CborValue][]} */ ([['bytes', BigInt(bytes)],
        ['children', children.map(c => [c.hash, BigInt(c.bytes)])], ['format', 'chronolog-blob/v1']])))
      above.push({ hash: await cas.put(node, [...new Set(children.map(c => c.hash))].sort(), 'public'), bytes })
    }
    level = above
  }
  return casRef(level[0].hash)
}

/**
 * Store a source tree packed by `packSourceTree`: mounted at `/pkg/<name>`, it is the flake `<name>`
 * and, as `nixpkgs`, `<nixpkgs>`. A run loads its library (`tool.libRoot`), which holds what most
 * evaluations read, at once. The parts outside it are stored one by one and joined to files of 2, 4, 8
 * and so on parts, up to all of an area, of the same chunks: the reader takes larger ones as it needs
 * more. They lie side by side, since a run that opens one loads the roots of 64 files beside it.
 * @param {ContentAddressedStore} cas
 * @param {string} name
 * @param {Readonly<Record<string, Uint8Array>>} files
 * @param {CasRef} [program] what starts when somebody types the package's name (nix.wasm says what it
 *   is). A run that starts a package without a program does not end.
 * @returns {Promise<CasRef>}
 */
export async function putSourceTree(cas, name, files, program) {
  const source = JSON.parse(new TextDecoder().decode(files['source.json']))
  if (source.format !== SOURCE_FORMAT) throw new Error('NIX_SOURCE_FORMAT_INVALID')
  /** @type {Record<string, CasRef>} */
  const fileRefs = {}
  for (const area of [0, 1]) {
    /** @type {{ hash: string, bytes: number }[][]} the leaves of each part */
    const parts = []
    for (let bytes; (bytes = files[`data/${area}/p${parts.length}`]); ) {
      if (bytes.length !== PART_BYTES) throw new Error('NIX_SOURCE_PART_INVALID')
      const leaves = []
      for (let at = 0; at < PART_BYTES; at += LEAF_BYTES) {
        const leaf = bytes.subarray(at, at + LEAF_BYTES)
        leaves.push({ hash: await cas.put(leaf, [], 'public'), bytes: leaf.length })
      }
      parts.push(leaves)
    }
    for (let level = 0, size = 1; parts.length > 0; level++, size *= 2) {
      for (let i = 0; i * size < parts.length; i++) fileRefs[`data/${area}/${level === 0 ? 'p' : level + '.'}${i}`] = await joinLeaves(cas, parts.slice(i * size, (i + 1) * size).flat())
      if (size >= parts.length) break
    }
  }
  const lib = Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith('lib/')).map(([path, bytes]) => [path.slice(4), bytes]))
  const libRoot = (await putTreeDag(cas, lib, 'public')).ref
  const entry = `bin/${name}.wasm`
  if (program) fileRefs[entry] = program
  return (await putPackageDag(cas, { name, version: source.rev ?? '0', runtime: 'wasi-proc-v3', files: { 'source.json': files['source.json'] }, fileRefs,
    ...(program ? { wasm: { entry, abi: 'wasi-proc-v3' } } : {}),
    tool: { libRoot, ...(program ? { bin: { [name]: entry }, limits: toolLimits(NIX_LIMITS) } : {}) } }, 'public')).ref
}

/** The files below `dir`, by path. @param {string} dir @returns {Record<string, Uint8Array>} */
export function readSourceTree(dir) {
  /** @type {Record<string, Uint8Array>} */
  const files = {}
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files[join(entry.parentPath, entry.name).slice(dir.length + 1).replaceAll('\\', '/')] = new Uint8Array(readFileSync(join(entry.parentPath, entry.name)))
  }
  return files
}

/** The source's file in a release (scripts/build-nix-eval.mjs makes it). */
export const NIX_SOURCE_FILE = 'chronolog-nix-source.tar.gz'
const RELEASES = 'https://github.com/werg/chronolog-os/releases/download/'
const sha256 = (/** @type {Uint8Array | string} */ bytes) => createHash('sha256').update(bytes).digest('hex')

/**
 * The built program and nixpkgs, to install in an OS (`installOsPackage`), and the release that has
 * them and the program's source.
 * @param {ContentAddressedStore} cas
 * @param {string} [artifacts]
 */
export async function putNix(cas, artifacts = NIX_ARTIFACTS) {
  const wasm = new Uint8Array(readFileSync(join(artifacts, 'nix.wasm')))
  const program = casRef((await putBlobDag(cas, wasm, 'public')).hash)
  const nixpkgs = await putSourceTree(cas, 'nixpkgs', readSourceTree(join(artifacts, 'nixpkgs')), program)
  // Named by nixpkgs, whose package has the program too: the program's own packages name the release.
  const tag = `nix-eval-${sha256(nixpkgs).slice(0, 12)}`
  /** @type {Record<string, CasRef>} */
  const packages = { ...await putNixProgram(cas, wasm, `${RELEASES}${tag}/${NIX_SOURCE_FILE}`), nixpkgs }
  return { wasm, tag, release: RELEASES + tag, packages }
}

/** `putNix`'s packages: name -> ref. @param {ContentAddressedStore} cas @param {string} [artifacts] */
export async function nixPackages(cas, artifacts) {
  return (await putNix(cas, artifacts)).packages
}

/**
 * The catalogue's entry (nix-catalogue.mjs) for this `nix`: its commands and nixpkgs, which is
 * installed and removed with them. It has no `drvPath`: it was not converted from a package of nixpkgs.
 * @param {ContentAddressedStore} cas
 * @param {string} [artifacts]
 */
export async function nixCataloguePackage(cas, artifacts = NIX_ARTIFACTS) {
  const { wasm, tag, release, packages } = await putNix(cas, artifacts)
  const { rev, narHash } = JSON.parse(readFileSync(join(artifacts, 'nixpkgs/source.json'), 'utf8'))
  const index = readFileSync(join(artifacts, 'nixpkgs/lib/index'))
  /** @type {import('../wasm-os/src/nix/catalogue.mjs').NewPackage} */
  const pkg = {
    attr: 'nix', pname: 'nix-eval', version: NIX_VERSION, primary: 'nix', target: 'wasi', nixpkgsRev: rev, narHash, data: null,
    description: "Evaluate Nix expressions and nixpkgs, and run converted packages: nix eval, run, shell, build --dry-run (this OS's own, over the evaluator brix)",
    homepage: 'https://github.com/j-baker/brix', license: ['LGPL-2.1-or-later', 'MIT'], imports: extensionImports(new Uint8Array(wasm)),
    commands: [
      ...NIX_COMMANDS.map(name => ({ name, ref: packages[name], sha256: sha256(wasm), bytes: wasm.length, ...(name !== 'nix' ? { aliasOf: 'nix' } : {}) })),
      { name: 'nixpkgs', ref: packages.nixpkgs, sha256: sha256(index), bytes: index.length, tree: true },
    ],
  }
  return { pkg, tag, release }
}
