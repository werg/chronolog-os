// SPDX-License-Identifier: MIT
// The packages that give an OS its `nix`: the program (LGPL-2.1-or-later, README.md) under the names
// it answers to, and source trees such as nixpkgs. scripts/build-nix-eval.mjs makes their files.
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { casRef, putBlobDag, putPackageDag } from '@chronolog/peer-session/kernel'
import { putWasiToolPackage, toolLimits } from '../wasm-os/src/wasi-package.mjs'
import { SOURCE_FORMAT } from './source-tree.mjs'

/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */

export const NIX_ARTIFACTS = resolve(import.meta.dirname, 'artifacts')
export const NIX_VERSION = '2.35.3'
export const NIX_COMMANDS = Object.freeze(['nix', 'nix-instantiate', 'nix-build'])
// What nixpkgs takes: hello 5e9 fuel in 115 MiB, git 11e9 in 170 MiB, firefox 60e9 in 575 MiB. The
// limits are those an OS gives any program, so an expression that never ends still stops.
export const NIX_LIMITS = Object.freeze({ maxMemoryBytes: 1024 * 1024 * 1024, maxFuel: 100_000_000_000 })

/**
 * Store the program as a package per command.
 * @param {ContentAddressedStore} cas
 * @param {Uint8Array} program nix.wasm
 * @returns {Promise<Record<string, string>>} command -> package ref
 */
export async function putNixProgram(cas, program) {
  const wasmRef = casRef((await putBlobDag(cas, program, 'public')).hash)
  /** @type {Record<string, string>} */
  const packages = {}
  for (const name of NIX_COMMANDS) {
    packages[name] = (await putWasiToolPackage(cas, { name, version: NIX_VERSION, wasmRef, binName: name, limits: toolLimits(NIX_LIMITS),
      description: 'Evaluates Nix expressions and nixpkgs (brix, LGPL-2.1-or-later)' })).ref
  }
  return packages
}

/**
 * Store a source tree packed by `packSourceTree`: mounted at `/pkg/<name>`, it is the flake `<name>`
 * and, as `nixpkgs`, `<nixpkgs>`. A run loads its library, which holds what most evaluations read, at
 * once, and its other files as it reads them.
 * @param {ContentAddressedStore} cas
 * @param {string} name
 * @param {Readonly<Record<string, Uint8Array>>} files
 * @returns {Promise<string>} the package ref
 */
export async function putSourceTree(cas, name, files) {
  const source = JSON.parse(new TextDecoder().decode(files['source.json']))
  if (source.format !== SOURCE_FORMAT) throw new Error('NIX_SOURCE_FORMAT_INVALID')
  return (await putPackageDag(cas, { name, version: source.rev ?? '0', files: { ...files } }, 'public')).ref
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

/**
 * The built program and nixpkgs, to install in an OS (`installOsPackage`).
 * @param {ContentAddressedStore} cas
 * @param {string} [artifacts]
 * @returns {Promise<Record<string, string>>} package name -> ref
 */
export async function nixPackages(cas, artifacts = NIX_ARTIFACTS) {
  return { ...await putNixProgram(cas, new Uint8Array(readFileSync(join(artifacts, 'nix.wasm')))),
    nixpkgs: await putSourceTree(cas, 'nixpkgs', readSourceTree(join(artifacts, 'nixpkgs'))) }
}
