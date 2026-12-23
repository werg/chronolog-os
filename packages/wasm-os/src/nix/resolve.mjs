// SPDX-License-Identifier: MIT
// `nixpkgs:<attr>` in an environment (env.mjs `lockEnv`): the package from the OS image on this
// machine, else from the catalogue, else converted here with Nix, else an error that says what to do.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { absentFromCatalogue, findNixPackage, nixCatalogueEntries, nixSpecAttr, searchNixPackages } from '../nix-catalogue.mjs'
import { loadNixCatalogue, provideNixPackages } from '../nix-catalogue-node.mjs'
import { putConvertedPackage } from '../preinstalled.mjs'
import { assertAttr, converterFlake, nixInstalled } from './nix.mjs'

/** @import { Cas, CasRef } from '../shapes.mjs' */
/** @import { LockedPackage } from '../env.mjs' */
/** @import { NixCatalogue } from '../nix-catalogue.mjs' */
/** @import { NixCatalogueSource } from '../nix-catalogue-node.mjs' */
/** @import { Row } from './pipeline.mjs' */
/** @typedef {{ attr: string, from: 'image' | 'catalogue' | 'converted', primary: string, packages: Record<string, LockedPackage> }} ResolvedNixPackage `packages`: one for each command, by name */
/**
 * @typedef {object} ResolveNixOptions
 * @property {NixCatalogueSource} [catalogue] default: `loadNixCatalogue()`
 * @property {readonly CasRef[]} [hostRoots] roots the target page's host holds whole: a package of a
 *   catalogue among them is named, not fetched
 * @property {boolean} [convert] whether a package nowhere prebuilt may be converted here (default true)
 * @property {typeof fetch} [fetchFn]
 * @property {(message: string) => void} [log]
 */

/** The preinstalled image's index, or null without the image. @returns {Promise<{ dir: string, index: ImageIndex } | null>} */
async function installedImage() {
  const { PREINSTALLED_DIR } = await import('../os.mjs')
  const path = join(PREINSTALLED_DIR, 'preinstalled.json')
  return existsSync(path) ? { dir: join(PREINSTALLED_DIR, 'artifacts'), index: JSON.parse(readFileSync(path, 'utf8')) } : null
}
/** @typedef {import('../preinstalled.mjs').PreinstalledPackage & { target: string, primary: string, narHash: string, overlaySha256: string }} ImageIndexPackage */
/** @typedef {{ nixpkgsRev: string, packages: ImageIndexPackage[] }} ImageIndex */

/** @param {Cas} cas @param {string} attr @param {NixCatalogue} catalogue @returns {Promise<ResolvedNixPackage | null>} */
async function fromImage(cas, attr, catalogue) {
  const image = await installedImage()
  const pkg = image?.index.packages.find(p => p.attr === attr)
  // (a checkout has the index before scripts/fetch-os-image.mjs brings its files)
  if (!image || !pkg || !existsSync(join(image.dir, attr, 'autoport.json'))) return null
  const { commands } = await putConvertedPackage(cas, pkg, path => new Uint8Array(readFileSync(join(image.dir, attr, path))))
  const listed = findNixPackage(catalogue, attr)
  const same = listed !== null && listed.commands.every(c => commands[c.name] === c.ref) && listed.commands.length === Object.keys(commands).length
  if (same) return { attr, from: 'image', primary: listed.primary, packages: nixCatalogueEntries(catalogue, listed) }
  return { attr, from: 'image', primary: pkg.primary, packages: Object.fromEntries(pkg.commands.map(c => [c.name, {
    ref: commands[c.name], source: 'nixpkgs:' + attr, version: pkg.version, description: `${pkg.pname} ${pkg.version}`,
    ...(c.exceptions ? { exceptions: c.exceptions } : {}),
    nix: { nixpkgsRev: image.index.nixpkgsRev, target: pkg.target, overlaySha256: pkg.overlaySha256, narHash: pkg.narHash },
  }])) }
}

/** Why a conversion gave no usable package, in one line. @param {Row} row */
function conversionProblem(row) {
  if (row.build?.ok === false) {
    const { category, detail, dependency } = row.build.failure
    return `it does not build for Chronolog OS (${category}${dependency ? `, in ${dependency}` : ''}: ${detail})`
  }
  if (!row.validation?.ok) return `its programs are not accepted (${[...row.validation?.errors ?? [], ...row.validation?.binaries.flatMap(b => b.errors.map(e => `${b.name}: ${e}`)) ?? []].join(', ').slice(0, 300)})`
  return 'none of its commands ran (--version, --help)'
}

/** @param {Cas} cas @param {string} attr @param {NixCatalogue} catalogue @param {(message: string) => void} log @returns {Promise<ResolvedNixPackage>} */
async function convertHere(cas, attr, catalogue, log) {
  const [{ convertOne, smokeRows }, { packageOutput }] = await Promise.all([import('./pipeline.mjs'), import('./convert.mjs')])
  log(`converting nixpkgs:${attr} on this machine; the first conversion also builds the compiler and can take long`)
  const row = await convertOne(attr, { ...converterFlake(catalogue.converter), log })
  if (row.validation?.ok) await smokeRows([row])
  const { built, smoke } = row
  if (!built || !smoke?.pass) {
    throw new Error(`NIX_CONVERT_FAILED:${attr}: ${conversionProblem(row)}. Look for another package with: chronolog env search <word>`)
  }
  const pkg = await packageOutput(cas, built.outPath, { build: built, validation: row.validation, smoke })
  const ran = pkg.commands.filter(c => smoke.commands[c.name]?.pass)
  return { attr, from: 'converted', primary: ran.some(c => c.name === pkg.name) ? String(pkg.name) : ran[0].name, packages: Object.fromEntries(ran.map(c => [c.name, {
    ref: c.pkgRef, source: 'nixpkgs:' + attr, version: pkg.version, description: `${pkg.pname} ${pkg.version}`, sha256: c.sha256,
    ...(c.exceptions ? { exceptions: c.exceptions } : {}),
    nix: { nixpkgsRev: pkg.recipe.nixpkgsRev, target: pkg.target, overlaySha256: pkg.recipe.overlaySha256, narHash: String(built.narHash) },
  }])) }
}

/** What to try instead of `attr`, or ''. @param {NixCatalogue} catalogue @param {string} attr */
function hint(catalogue, attr) {
  const command = catalogue.packages.find(p => p.commands.some(c => c.name === attr))
  if (command) return ` ${attr} is a command of nixpkgs:${command.attr}.`
  const absent = absentFromCatalogue(catalogue, attr)
  if (absent) return ` ${attr}: ${absent}.`
  const near = searchNixPackages(catalogue, attr).slice(0, 3).map(p => 'nixpkgs:' + p.attr)
  return near.length ? ` Did you mean ${near.join(', ')}?` : ''
}

/**
 * Resolve one Nix spec and store its packages in `cas` (see `ResolveNixOptions` `hostRoots` for the exception).
 * @param {Cas} cas
 * @param {string} spec `nixpkgs:<attr>` or `nixpkgs#<attr>`
 * @param {ResolveNixOptions} [options]
 * @returns {Promise<ResolvedNixPackage>}
 */
export async function resolveNixPackage(cas, spec, { catalogue: given, hostRoots = [], convert = true, fetchFn, log = () => {} } = {}) {
  const attr = nixSpecAttr(spec)
  assertAttr(attr)
  const source = given ?? await loadNixCatalogue({ fetchFn })
  const { catalogue } = source
  const listed = findNixPackage(catalogue, attr)
  if (listed && hostRoots.includes(catalogue.root)) {
    return { attr, from: 'catalogue', primary: listed.primary, packages: nixCatalogueEntries(catalogue, listed) }
  }
  const image = await fromImage(cas, attr, catalogue)
  if (image) return image
  /** @type {Error | null} */
  let unavailable = null
  if (listed) {
    try {
      await provideNixPackages(cas, source, listed.commands.map(c => c.ref), { fetchFn })
      return { attr, from: 'catalogue', primary: listed.primary, packages: nixCatalogueEntries(catalogue, listed) }
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('NIX_CATALOGUE_UNAVAILABLE:')) throw error
      unavailable = error
    }
  }
  // (`nix` is this OS's own: converting nixpkgs' Nix would give another program)
  if (convert && !(listed && !listed.drvPath) && await nixInstalled()) {
    if (unavailable) log(unavailable.message)
    return convertHere(cas, attr, catalogue, log)
  }
  if (unavailable) throw new Error(`${unavailable.message}. Connect to the network and run this again${convert ? ', or install Nix (https://nixos.org/download) to convert it here' : ''}`, { cause: unavailable })
  throw new Error(`NIX_PACKAGE_UNAVAILABLE:${attr}: not among the ${catalogue.packages.length} converted packages.${hint(catalogue, attr)} ` +
    `Search them with: chronolog env search <word>${convert ? '. Or install Nix (https://nixos.org/download) and run this again to convert it from nixpkgs' : ''}`)
}
