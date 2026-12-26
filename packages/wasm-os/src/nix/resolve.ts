// SPDX-License-Identifier: MIT
// `nixpkgs:<attr>` in an environment (env.ts `lockEnv`): the package from the OS image on this
// machine, else from the catalogue, else converted here with Nix, else an error that says what to do.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { absentFromCatalogue, findNixPackage, nixCatalogueEntries, nixSpecAttr, searchNixPackages } from '../nix-catalogue.ts'
import { loadNixCatalogue, provideNixPackages } from '../nix-catalogue-node.ts'
import { putConvertedPackage } from '../preinstalled.ts'
import { assertAttr, converterFlake, nixInstalled } from './nix.ts'

import type { Cas, CasRef } from '../shapes.ts'
import type { LockedPackage } from '../env.ts'
import type { NixCatalogue } from '../nix-catalogue.ts'
import type { NixCatalogueSource } from '../nix-catalogue-node.ts'
import type { Row } from './pipeline.ts'
/** `packages`: one for each command, by name */
export type ResolvedNixPackage = { attr: string, from: 'image' | 'catalogue' | 'converted', primary: string, packages: Record<string, LockedPackage> }
export interface ResolveNixOptions {
  catalogue?: NixCatalogueSource // default: `loadNixCatalogue()`
  hostRoots?: readonly CasRef[] // roots the target page's host holds whole: a package of a catalogue among them is named, not fetched
  convert?: boolean // whether a package nowhere prebuilt may be converted here (default true)
  fetchFn?: typeof fetch
  log?: (message: string) => void
}

/** The preinstalled image's index, or null without the image. */
async function installedImage(): Promise<{ dir: string, index: ImageIndex } | null> {
  const { PREINSTALLED_DIR } = await import('../os.ts')
  const path = join(PREINSTALLED_DIR, 'preinstalled.json')
  return existsSync(path) ? { dir: join(PREINSTALLED_DIR, 'artifacts'), index: JSON.parse(readFileSync(path, 'utf8')) } : null
}
export type ImageIndexPackage = import('../preinstalled.ts').PreinstalledPackage & { target: string, primary: string, narHash: string, overlaySha256: string }
export type ImageIndex = { nixpkgsRev: string, packages: ImageIndexPackage[] }

async function fromImage(cas: Cas, attr: string, catalogue: NixCatalogue): Promise<ResolvedNixPackage | null> {
  const image = await installedImage()
  const pkg = image?.index.packages.find(p => p.attr === attr)
  // (a checkout has the index before scripts/fetch-os-image.ts brings its files)
  if (!image || !pkg || !existsSync(join(image.dir, attr, 'autoport.json'))) return null
  const { commands } = await putConvertedPackage(cas, pkg, path => new Uint8Array(readFileSync(join(image.dir, attr, path))))
  const listed = findNixPackage(catalogue, attr)
  const same = listed !== null && listed.commands.every(c => commands[c.name] === c.ref) && listed.commands.length === Object.keys(commands).length
  if (same) return { attr, from: 'image', primary: listed.primary, packages: nixCatalogueEntries(catalogue, listed) }
  return { attr, from: 'image', primary: pkg.primary, packages: Object.fromEntries(pkg.commands.flatMap(c => {
    const ref = commands[c.name]
    return ref !== undefined ? [[c.name, {
      ref, source: 'nixpkgs:' + attr, version: pkg.version, description: `${pkg.pname} ${pkg.version}`,
      nix: { nixpkgsRev: image.index.nixpkgsRev, target: pkg.target, overlaySha256: pkg.overlaySha256, narHash: pkg.narHash },
    }] as const] : []
  })) }
}

/** Why a conversion gave no usable package, in one line. */
function conversionProblem(row: Row) {
  if (row.build?.ok === false) {
    const { category, detail, dependency } = row.build.failure
    return `it does not build for Chronolog OS (${category}${dependency ? `, in ${dependency}` : ''}: ${detail})`
  }
  if (!row.validation?.ok) return `its programs are not accepted (${[...row.validation?.errors ?? [], ...row.validation?.binaries.flatMap(b => b.errors.map(e => `${b.name}: ${e}`)) ?? []].join(', ').slice(0, 300)})`
  return 'none of its commands ran (--version, --help)'
}

async function convertHere(cas: Cas, attr: string, catalogue: NixCatalogue, log: (message: string) => void): Promise<ResolvedNixPackage> {
  const [{ convertOne, smokeRows }, { packageOutput }] = await Promise.all([import('./pipeline.ts'), import('./convert.ts')])
  log(`converting nixpkgs:${attr} on this machine; the first conversion also builds the compiler and can take long`)
  const row = await convertOne(attr, { ...converterFlake(catalogue.converter), log })
  if (row.validation?.ok) await smokeRows([row])
  const { built, smoke } = row
  if (!built || !smoke?.pass) {
    throw new Error(`NIX_CONVERT_FAILED:${attr}: ${conversionProblem(row)}. Look for another package with: chronolog env search <word>`)
  }
  const pkg = await packageOutput(cas, built.outPath, { build: built, validation: row.validation, smoke })
  const ran = pkg.commands.filter(c => smoke.commands[c.name]?.pass)
  const firstRan = ran[0]
  if (!firstRan) throw new Error(`NIX_CONVERT_FAILED:${attr}: none of its commands ran (--version, --help). Look for another package with: chronolog env search <word>`)
  return { attr, from: 'converted', primary: ran.some(c => c.name === pkg.name) ? String(pkg.name) : firstRan.name, packages: Object.fromEntries(ran.map(c => [c.name, {
    ref: c.pkgRef, source: 'nixpkgs:' + attr, version: pkg.version, description: `${pkg.pname} ${pkg.version}`, sha256: c.sha256,
    nix: { nixpkgsRev: pkg.recipe.nixpkgsRev, target: pkg.target, overlaySha256: pkg.recipe.overlaySha256, narHash: String(built.narHash) },
  }])) }
}

/** What to try instead of `attr`, or ''. */
function hint(catalogue: NixCatalogue, attr: string) {
  const command = catalogue.packages.find(p => p.commands.some(c => c.name === attr))
  if (command) return ` ${attr} is a command of nixpkgs:${command.attr}.`
  const absent = absentFromCatalogue(catalogue, attr)
  if (absent) return ` ${attr}: ${absent}.`
  const near = searchNixPackages(catalogue, attr).slice(0, 3).map(p => 'nixpkgs:' + p.attr)
  return near.length ? ` Did you mean ${near.join(', ')}?` : ''
}

/** Resolve one Nix spec and store its packages in `cas` (see `ResolveNixOptions` `hostRoots` for the exception). */
export async function resolveNixPackage(cas: Cas, spec: string, { catalogue: given, hostRoots = [], convert = true, fetchFn, log = () => {} }: ResolveNixOptions = {}): Promise<ResolvedNixPackage> {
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
  let unavailable: Error | null = null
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
