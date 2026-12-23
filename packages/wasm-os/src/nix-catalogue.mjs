// SPDX-License-Identifier: MIT
// Browser-safe: the catalogue of nixpkgs packages already converted to Chronolog OS commands.
//
// The catalogue is an index (`nix-catalogue.json`, shipped with this package) and one set of public
// CAS objects under one root node, as an OS image is. A host keeps the objects of a root once for
// all its pages (nix-catalogue-node.mjs `storeNixCatalogue`), so a page installs a package by naming
// its refs: one fact, nothing uploaded or fetched from elsewhere. Node reads the objects from the
// release the index names. Either way every object is checked against its hash.
import { casRef, decodeTreeNode, parseCasRef, putTreeDag, readBlobDag } from '@chronolog/peer-session/kernel'
import { assertRuntimeProvides, unavailableHere } from './wasi-ext.mjs'

/** @import { Cas, CasRef } from './shapes.mjs' */
/** @import { EnvLock, LockedPackage } from './env.mjs' */

export const NIX_CATALOGUE_FORMAT = 'chronolog-nix-catalogue/v1'
/** Where an OS image mounts the list its terminal's `pkg` reads: /pkg/catalogue/packages.json. */
export const NIX_CATALOGUE_MOUNT = 'catalogue'

/**
 * One command: `ref` is its package (`chronolog-pkg/v1`), `sha256` and `bytes` its program's. With
 * `tree` it is no command but files its package's commands read, installed with them.
 * @typedef {object} CatalogueCommand
 * @property {string} name
 * @property {CasRef} ref
 * @property {string} sha256
 * @property {number} bytes
 * @property {'wasm-eh-v1'} [exceptions] it runs only in an OS created with this exceptions profile
 * @property {string} [aliasOf]
 * @property {true} [tree]
 */
/**
 * One converted nixpkgs attribute; or, without `drvPath`, a program of this OS's own (`nix`).
 * @typedef {object} CataloguePackage
 * @property {string} attr
 * @property {string} pname
 * @property {string} version
 * @property {string} description
 * @property {string} [homepage]
 * @property {string[]} license SPDX ids where nixpkgs has them
 * @property {'wasi' | 'wasi-posix'} target
 * @property {string} primary its main command
 * @property {string} [program] what `nix run` starts: `meta.mainProgram`, else the pname
 * @property {string} nixpkgsRev
 * @property {string} [drvPath] the derivation of nixpkgs for x86_64-linux it was converted from, by which `nix` knows it
 * @property {string} [overlaySha256] the converter's overlay
 * @property {string} [narHash] of the Nix output
 * @property {string[]} [imports] what its commands need of the runtime beyond WASI Preview 1, as `module.name` (wasi-ext.mjs)
 * @property {{ ref: CasRef, files: number, bytes: number } | null} data its data tree, at /pkg/<command>/lib
 * @property {CatalogueCommand[]} commands
 * @property {{ offset: number, bytes: number, sha256: string, archive?: { name: string, url: string } }} [objects] its objects in
 *   the catalogue's archive, or in one of its own that holds nothing else
 */
/** Commands people ask for that no package here has. @typedef {{ names: string[], say: string }} AbsentCommand `say`: why, and what to use instead */
/** @typedef {{ format: string, packages: CataloguePackage[], absent?: AbsentCommand[] }} CatalogueList what the root node holds */
/**
 * `nix-catalogue.json`.
 * @typedef {CatalogueList & {
 *   converter: { flake: string, rev: string },
 *   root: CasRef,
 *   archive: { name: string, url: string, sha256: string, bytes: number },
 * }} NixCatalogue `converter`: the flake that converts what the catalogue lacks
 */

const HEX64 = /^[0-9a-f]{64}$/u
const DRV_PATH = /^\/nix\/store\/[0-9a-z]{32}-[A-Za-z0-9+._?=-]+\.drv$/u
/** @param {unknown} v @returns {v is Record<string, unknown>} */
const object = v => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (/** @type {unknown} */ v) => typeof v === 'string' && v !== ''
const size = (/** @type {unknown} */ v) => Number.isSafeInteger(v) && Number(v) >= 0
const isRef = (/** @type {unknown} */ v) => { try { parseCasRef(/** @type {string} */ (v)); return true } catch { return false } }

/** @param {unknown} v @returns {v is CataloguePackage} */
function validPackage(v) {
  return object(v) && ['attr', 'pname', 'version', 'primary', 'nixpkgsRev'].every(key => text(v[key])) &&
    (v.drvPath === undefined || (DRV_PATH.test(String(v.drvPath)) && ['program', 'overlaySha256', 'narHash'].every(key => text(v[key])))) &&
    typeof v.description === 'string' && Array.isArray(v.license) && (v.target === 'wasi' || v.target === 'wasi-posix') &&
    (v.imports === undefined || (Array.isArray(v.imports) && v.imports.every(text))) &&
    (v.data === null || (object(v.data) && isRef(v.data.ref))) &&
    Array.isArray(v.commands) && v.commands.length > 0 && v.commands.every(c => object(c) && text(c.name) && isRef(c.ref) &&
      HEX64.test(String(c.sha256)) && size(c.bytes) && (c.tree === undefined || c.tree === true) && (c.exceptions === undefined || c.exceptions === 'wasm-eh-v1')) &&
    (v.objects === undefined || (object(v.objects) && size(v.objects.offset) && size(v.objects.bytes) && HEX64.test(String(v.objects.sha256)) &&
      (v.objects.archive === undefined || (object(v.objects.archive) && v.objects.offset === 0 && text(v.objects.archive.name) && text(v.objects.archive.url)))))
}

/** @param {unknown} v @returns {v is AbsentCommand} */
const validAbsent = v => object(v) && Array.isArray(v.names) && v.names.length > 0 && v.names.every(text) && text(v.say)

/** @param {unknown} value @returns {CatalogueList} */
function checkList(value) {
  if (!object(value) || value.format !== NIX_CATALOGUE_FORMAT || !Array.isArray(value.packages) || !value.packages.every(validPackage) ||
      new Set(value.packages.map(p => p.attr)).size !== value.packages.length ||
      !(value.absent === undefined || (Array.isArray(value.absent) && value.absent.every(validAbsent)))) throw new Error('NIX_CATALOGUE_INVALID')
  return { format: NIX_CATALOGUE_FORMAT, packages: value.packages, ...(value.absent ? { absent: value.absent } : {}) }
}

/** A catalogue index read from outside, checked (NIX_CATALOGUE_INVALID). @param {unknown} value @returns {NixCatalogue} */
export function checkNixCatalogue(value) {
  const list = checkList(value)
  const { converter, root, archive } = /** @type {Record<string, unknown>} */ (value)
  if (!object(converter) || !text(converter.flake) || !/^[0-9a-f]{40}$/u.test(String(converter.rev)) || !isRef(root) ||
      !object(archive) || !text(archive.name) || !text(archive.url) || !HEX64.test(String(archive.sha256)) || !size(archive.bytes) ||
      !list.packages.every(p => p.objects !== undefined)) throw new Error('NIX_CATALOGUE_INVALID')
  return /** @type {NixCatalogue} checked above */ (value)
}

/** The attribute a manifest's Nix spec names (`nixpkgs:figlet` or `nixpkgs#figlet`), or null for another spec. @param {string} spec */
export function nixSpecAttr(spec) {
  const match = /^nixpkgs[:#](.*)$/su.exec(spec)
  return match ? match[1] : null
}

/** @param {CatalogueList} catalogue @param {string} attr @returns {CataloguePackage | null} */
export function findNixPackage(catalogue, attr) {
  return catalogue.packages.find(p => p.attr === attr) ?? null
}

/** Why the catalogue has no command or package `name`, and what to use instead, or null. @param {CatalogueList} catalogue @param {string} name */
export function absentFromCatalogue(catalogue, name) {
  return catalogue.absent?.find(note => note.names.includes(name))?.say ?? null
}

/**
 * The packages matching every word of `query`, best first: by attribute or command name, then by the
 * start of one, then anywhere in a name or the description. An empty query lists all of them.
 * @param {CatalogueList} catalogue
 * @param {string} [query]
 * @returns {CataloguePackage[]}
 */
export function searchNixPackages(catalogue, query = '') {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean)
  /** @type {{ pkg: CataloguePackage, score: number }[]} */
  const found = []
  for (const pkg of catalogue.packages) {
    const names = [pkg.attr, pkg.pname, ...pkg.commands.map(c => c.name)].map(name => name.toLowerCase())
    const description = pkg.description.toLowerCase()
    const scores = words.map(word => names.includes(word) ? 3 : names.some(name => name.startsWith(word)) ? 2
      : names.some(name => name.includes(word)) || description.includes(word) ? 1 : 0)
    if (scores.every(score => score > 0)) found.push({ pkg, score: scores.reduce((/** @type {number} */ a, b) => a + b, 0) })
  }
  return found.sort((a, b) => b.score - a.score || (a.pkg.attr < b.pkg.attr ? -1 : 1)).map(f => f.pkg)
}

/**
 * The lock entries of `pkg`: one for each command, by the name it mounts under. `catalogue` names the
 * root its objects are under, so a host that holds that root needs nothing more (`applyEnv` `hostRoots`).
 * @param {Pick<NixCatalogue, 'root'>} catalogue
 * @param {CataloguePackage} pkg
 * @returns {Record<string, LockedPackage>}
 */
export function nixCatalogueEntries(catalogue, pkg) {
  assertRuntimeProvides({ ['nixpkgs:' + pkg.attr]: pkg })
  return Object.fromEntries(pkg.commands.map(command => [command.name, {
    ref: command.ref, source: 'nixpkgs:' + pkg.attr, version: pkg.version, description: pkg.description,
    sha256: command.sha256, ...(command.exceptions ? { exceptions: command.exceptions } : {}),
    ...(pkg.imports ? { imports: pkg.imports } : {}),
    nix: { nixpkgsRev: pkg.nixpkgsRev, target: pkg.target, ...(pkg.overlaySha256 ? { overlaySha256: pkg.overlaySha256 } : {}), ...(pkg.narHash ? { narHash: pkg.narHash } : {}) },
    catalogue: catalogue.root,
  }]))
}

/**
 * An environment lock of catalogue packages alone, for a page: apply it with converge.mjs
 * `applyEnv(app, { lock, hostRoots: [catalogue.root] })` where the page's host holds the catalogue.
 * The list a root names (`readNixCatalogueRoot`) with that root is enough.
 * @param {CatalogueList & Pick<NixCatalogue, 'root'>} catalogue
 * @param {readonly string[]} attrs
 * @returns {EnvLock}
 */
export function lockNixCatalogue(catalogue, attrs) {
  /** @type {Record<string, LockedPackage>} */
  const packages = {}
  for (const attr of attrs) {
    const pkg = findNixPackage(catalogue, attr)
    if (!pkg) throw new Error('NIX_PACKAGE_UNKNOWN:' + attr)
    for (const [mount, entry] of Object.entries(nixCatalogueEntries(catalogue, pkg))) {
      if (Object.hasOwn(packages, mount) && packages[mount].ref !== entry.ref) throw new Error('ENV_DUPLICATE_MOUNT:' + mount)
      packages[mount] = entry
    }
  }
  return { format: 'chronolog-env-lock/v1', runtime: 'wasm-os', packages }
}

/**
 * Store the catalogue's root node in `cas`: the list of packages, linking each command's package and
 * so every object of the catalogue. Returns its ref. The packages themselves may be absent.
 * @param {Pick<Cas, 'put'>} cas
 * @param {CatalogueList} catalogue
 * @returns {Promise<CasRef>}
 */
export async function putNixCatalogueRoot(cas, catalogue) {
  const list = { format: NIX_CATALOGUE_FORMAT, packages: catalogue.packages.map(({ objects: _, ...pkg }) => pkg), ...(catalogue.absent ? { absent: catalogue.absent } : {}) }
  const links = [...new Set(list.packages.flatMap(p => p.commands.map(c => parseCasRef(c.ref))))].sort()
  return casRef(await cas.put(new TextEncoder().encode(JSON.stringify(list)), links, 'public'))
}

/** The packages a catalogue root names. Reads that node alone. @param {Pick<Cas, 'get'>} cas @param {CasRef} root @returns {Promise<CatalogueList>} */
export async function readNixCatalogueRoot(cas, root) {
  const node = await cas.get(parseCasRef(root), 'public')
  if (node === null) throw new Error('NIX_CATALOGUE_ROOT_MISSING:' + root)
  return checkList(JSON.parse(new TextDecoder().decode(node.bytes)))
}

/** As a field of a listed package. @param {readonly string[] | undefined} imports @returns {{ unavailable?: string }} */
export function unavailable(imports) {
  const why = unavailableHere(imports)
  return why ? { unavailable: why } : {}
}

/**
 * The list the terminal's `pkg` and `nix` read, as a tree mounted at /pkg/catalogue: what each package is, the
 * derivation it was converted from, its commands and their refs, and the catalogue's root, which the log's host
 * must hold for `pkg add` (else whoever performs the approved run provides the packages: root-run.mjs). A package
 * this runtime, the one the image is made for, cannot start says so in `unavailable`: the shell cannot ask it.
 * @param {Cas} cas
 * @param {NixCatalogue} catalogue
 * @param {{ image?: Readonly<Record<string, CasRef>>, exceptions?: string }} [os] the packages the OS image
 *   mounts itself, and its exceptions profile
 * @returns {Promise<CasRef>}
 */
export async function putNixCatalogueMount(cas, catalogue, { image = {}, exceptions } = {}) {
  const list = { format: NIX_CATALOGUE_FORMAT, root: catalogue.root, exceptions: exceptions ?? null, ...(catalogue.absent ? { absent: catalogue.absent } : {}),
    packages: catalogue.packages.map(({ attr, version, description, imports, program, nixpkgsRev, drvPath, commands }) => ({ attr, version, description,
      ...(imports ? { imports } : {}), ...unavailable(imports), ...(drvPath ? { program, nixpkgsRev, drvPath } : {}),
      commands: commands.map(c => ({ name: c.name, ref: c.ref, ...(c.tree ? { tree: true } : {}), ...(c.exceptions ? { exceptions: c.exceptions } : {}),
        ...(image[c.name] === c.ref ? { image: true } : {}) })) })) }
  return (await putTreeDag(cas, { 'packages.json': JSON.stringify(list) }, 'public')).ref
}

/**
 * What each program of a mounted list needs of the runtime, by its ref.
 * @param {Cas} cas @param {CasRef} mount @returns {Promise<Map<CasRef, { attr: string, imports: string[] }>>}
 */
export async function readNixCatalogueNeeds(cas, mount) {
  const tree = await cas.get(parseCasRef(mount), 'public')
  if (tree === null) return new Map()
  const text = await readBlobDag(cas, parseCasRef(decodeTreeNode(tree.bytes).entries['packages.json']), 'public')
  if (text === null) return new Map()
  const list = /** @type {{ packages: { attr: string, imports?: string[], commands: { ref: CasRef }[] }[] }} */ (
    JSON.parse(new TextDecoder().decode(text)))
  return new Map(list.packages.flatMap(({ attr, imports = [], commands }) => commands.map(({ ref }) => /** @type {const} */ ([ref, { attr, imports }]))))
}
