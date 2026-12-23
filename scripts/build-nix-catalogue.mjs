#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Build the catalogue of converted nixpkgs packages (packages/wasm-os/src/nix-catalogue.mjs):
//   node scripts/build-nix-catalogue.mjs [[<target>.]<attr>...] [--target wasi|wasi-posix] [--drop <attr>]... [--nix] [--fresh] [--out dist]
// It holds the OS image's packages (packages/nix-autoport/artifacts/), what the current catalogue holds
// beyond them, and the attributes named here, which it converts, validates and smoke-runs first (this
// needs Nix). Then it uses each package for real (packages/nix-autoport/real-uses.mjs) on the Chronolog
// this checkout has. One that fails is reported and left out, and so is a command that no use names.
// packages/nix-autoport/absent.json is what the catalogue says of commands it lacks: why, and what to use.
// --fresh starts without the current catalogue.
// --nix takes the OS's own `nix` and nixpkgs from packages/nix-eval/artifacts (scripts/build-nix-eval.mjs).
// They have an archive and a release of their own; without --nix the current entry stays as it is.
// Writes packages/wasm-os/src/nix-catalogue.json and <out>/chronolog-nix-catalogue-<sha12>.bin, puts
// the archive in this machine's cache, so the catalogue works here at once, and prints the `gh release` command that
// publishes the archive where the index says it is. Upload it, then commit the index.
// The same packages give the same archive and the same root.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { privateImageCacheDir } from '../packages/wasm-os/src/image-cache.mjs'
import { provenCommands } from '../packages/nix-autoport/run-real-uses.mjs'
import { NIX_ARTIFACTS, NIX_SOURCE_FILE, nixCataloguePackage } from '../packages/nix-eval/index.mjs'
import { buildNixCatalogue, catalogueEntry, nixpkgsMeta, ownArchive } from '../packages/wasm-os/src/nix/catalogue.mjs'
import { packageOutput } from '../packages/wasm-os/src/nix/convert.mjs'
import { convertOne, smokeRows } from '../packages/wasm-os/src/nix/pipeline.mjs'
import { loadNixCatalogue, NIX_CATALOGUE_PATH, nixCatalogueCacheDir, provideNixPackages } from '../packages/wasm-os/src/nix-catalogue-node.mjs'
import { requireImageFiles } from '../packages/wasm-os/src/os.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const IMAGE = join(ROOT, 'packages/nix-autoport')
/** What a conversion's result depends on: a change to these is a new converter revision. */
const CONVERTER = ['flake.nix', 'flake.lock', 'rust-toolchain.toml', 'packages/wasi-posix', ...['*.nix', 'postprocess.mjs', 'compat', 'compat-stubs.json', 'patches']
  .map(path => 'packages/nix-autoport/' + path)]
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()

async function main() {
  const { values, positionals: attrs } = parseArgs({ allowPositionals: true, options: {
    target: { type: 'string' }, drop: { type: 'string', multiple: true, default: [] }, nix: { type: 'boolean' }, fresh: { type: 'boolean' },
    out: { type: 'string', default: join(ROOT, 'dist') }, repo: { type: 'string', default: 'werg/chronolog-os' },
  } })
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  /** @type {Map<string, Parameters<typeof buildNixCatalogue>[1]['packages'][number]>} */
  const packages = new Map()
  /** @type {Map<string, import('../packages/wasm-os/src/nix/catalogue.mjs').NixMeta>} */
  const known = new Map()
  /** @type {[pkg: import('../packages/wasm-os/src/nix/convert.mjs').ConvertedPackage, include: (name: string) => boolean][]} */
  const converted = []

  requireImageFiles(IMAGE)
  const image = JSON.parse(readFileSync(join(IMAGE, 'preinstalled.json'), 'utf8'))
  for (const entry of image.packages) {
    const names = new Set(entry.commands.map(c => c.name))
    converted.push([await packageOutput(cas, join(IMAGE, 'artifacts', entry.attr), { build: { drvPath: '', outPath: '', narHash: entry.narHash } }), name => names.has(name)])
  }
  let failed = false
  for (const name of attrs) {
    const [, target, attr] = /** @type {RegExpMatchArray} */ (name.match(/^(?:(wasi|wasi-posix)\.)?(.+)$/u))
    const row = await convertOne(attr, { cwd: ROOT, target: target ?? values.target ?? null, log: line => console.log('# ' + line) })
    if (row.validation?.ok) await smokeRows([row])
    const { built, smoke } = row
    if (!built || !smoke?.pass) {
      failed = true
      console.log(`left out ${attr}: ${JSON.stringify(row.build?.failure ?? (row.validation?.ok ? smoke : row.validation))}`)
      continue
    }
    converted.push([await packageOutput(cas, built.outPath, { build: built }), name => smoke.commands[name]?.pass === true])
  }

  if (!values.fresh && existsSync(NIX_CATALOGUE_PATH)) {
    const source = await loadNixCatalogue({ from: NIX_CATALOGUE_PATH })
    const replaced = new Set([...converted.map(([pkg]) => pkg.attr), ...values.drop])
    for (const { objects, ...pkg } of source.catalogue.packages) {
      if (objects?.archive) {
        if (!replaced.has(pkg.attr) && !values.nix) packages.set(pkg.attr, { ...pkg, objects })
        continue
      }
      if (pkg.drvPath && pkg.program) known.set(pkg.attr + '@' + pkg.nixpkgsRev, { description: pkg.description, homepage: pkg.homepage ?? null, license: pkg.license,
        program: pkg.program, drvPath: pkg.drvPath })
      if (replaced.has(pkg.attr)) continue
      await provideNixPackages(cas, source, pkg.commands.map(c => c.ref))
      packages.set(pkg.attr, pkg)
    }
  }
  // One with an archive of its own is not converted here, and has its own tests (tests/nix-eval.test.mjs)
  const listed = [...packages.values()].filter(pkg => !pkg.objects?.archive)
  const proven = await provenCommands(cas, [
    ...converted.map(([pkg, include]) => ({ attr: pkg.attr, commands: pkg.commands.filter(c => include(c.name)) })),
    ...listed.map(pkg => ({ attr: pkg.attr, commands: pkg.commands.map(c => ({ name: c.name, pkgRef: c.ref })) })),
  ], { report: ({ attr, does, ok, missing, detail }) => {
    if (!ok) console.log(`left out ${attr}: ${does || 'real use'}: ${missing.length ? `needs ${missing.join(', ')}` : detail}`)
  } })
  const admits = (/** @type {string} */ attr) => proven.get(attr)?.commands ?? new Set()
  for (const pkg of listed) {
    if (admits(pkg.attr).size) packages.set(pkg.attr, { ...pkg, commands: pkg.commands.filter(c => admits(pkg.attr).has(c.name)) })
    else packages.delete(pkg.attr)
  }
  if ([...proven.values()].some(({ failed: uses }) => uses.length)) failed = true
  /** @type {Map<string, string[]>} */
  const unknown = new Map()
  for (const [{ attr, recipe: { nixpkgsRev } }] of converted) {
    if (!known.has(attr + '@' + nixpkgsRev)) unknown.set(nixpkgsRev, [...unknown.get(nixpkgsRev) ?? [], attr])
  }
  for (const [rev, missing] of unknown) {
    for (const [attr, meta] of Object.entries(await nixpkgsMeta(rev, missing))) known.set(attr + '@' + rev, meta)
  }
  for (const [pkg, include] of converted) {
    if (!admits(pkg.attr).size) continue
    const meta = known.get(pkg.attr + '@' + pkg.recipe.nixpkgsRev)
    if (!meta) throw new Error('NIXPKGS_META_MISSING:' + pkg.attr)
    packages.set(pkg.attr, catalogueEntry(pkg, meta, name => include(name) && admits(pkg.attr).has(name)))
  }

  mkdirSync(values.out, { recursive: true })
  const cache = privateImageCacheDir(nixCatalogueCacheDir())
  /** @type {string[]} */
  const releases = []
  if (values.nix) {
    if (!existsSync(join(NIX_ARTIFACTS, NIX_SOURCE_FILE))) throw new Error('NIX_SOURCE_MISSING: its licence asks for the source with it; run scripts/build-nix-eval.mjs without --wasm')
    const { pkg: entry, tag, release } = await nixCataloguePackage(cas)
    const { pkg, archive } = await ownArchive(cas, entry, release)
    const { name } = /** @type {{ name: string }} */ (pkg.objects?.archive)
    const files = [name, NIX_SOURCE_FILE, 'COPYING'].map(file => join(values.out, file))
    writeFileSync(files[0], archive)
    if (cache) writeFileSync(join(cache, name), archive, { mode: 0o600 })
    copyFileSync(join(NIX_ARTIFACTS, NIX_SOURCE_FILE), files[1])
    copyFileSync(join(NIX_ARTIFACTS, '../COPYING'), files[2])
    packages.set(pkg.attr, pkg)
    console.log(`nix ${pkg.version}: ${(archive.length / 2 ** 20).toFixed(1)} MiB, nixpkgs ${pkg.nixpkgsRev}`)
    releases.push(`gh release create ${tag} --repo ${values.repo} --title "Nix in the sandbox ${pkg.version}" ` +
      `--notes "The nix command of Chronolog OS (LGPL-2.1-or-later, with its source) and nixpkgs ${pkg.nixpkgsRev}" ${files.join(' ')}`)
  }

  const rev = git('log', '-1', '--format=%H', '--', ...CONVERTER)
  const tag = (/** @type {string} */ digest) => `nix-catalogue-${digest.slice(0, 12)}`
  const { catalogue, archive } = await buildNixCatalogue(cas, { packages: [...packages.values()],
    converter: { flake: 'github:' + values.repo, rev }, release: digest => `https://github.com/${values.repo}/releases/download/${tag(digest)}`,
    absent: JSON.parse(readFileSync(join(IMAGE, 'absent.json'), 'utf8')) })
  // One line for each package: small, and a change shows as the packages it changes
  const { packages: rows, ...head } = catalogue
  writeFileSync(NIX_CATALOGUE_PATH, JSON.stringify(head).slice(0, -1) + ',"packages":[\n' + rows.map(p => JSON.stringify(p)).join(',\n') + '\n]}\n')
  const path = join(values.out, catalogue.archive.name)
  writeFileSync(path, archive)
  if (cache) writeFileSync(join(cache, catalogue.archive.name), archive, { mode: 0o600 })
  const commands = catalogue.packages.reduce((n, p) => n + p.commands.length, 0)
  console.log(`nix catalogue: ${catalogue.packages.length} packages, ${commands} commands -> ${path} (${(archive.length / 2 ** 20).toFixed(1)} MiB, root ${catalogue.root})`)
  console.log(`wrote ${NIX_CATALOGUE_PATH}`)
  if (git('status', '--porcelain', '--', ...CONVERTER)) console.log('note: the converter has uncommitted changes; build the catalogue again once they are committed')
  if (!git('branch', '-r', '--contains', rev)) console.log(`note: push ${rev} before the release: the index names it as the converter`)
  releases.push(`gh release create ${tag(catalogue.archive.sha256)} --repo ${values.repo} --title "Nix catalogue ${catalogue.archive.sha256.slice(0, 12)}" ` +
    `--notes "Converted nixpkgs packages for Chronolog OS (sha256 ${catalogue.archive.sha256})" ${path}`)
  console.log(`publish what is not yet, before the index is used anywhere else:\n  ${releases.join('\n  ')}`)
  if (failed) process.exitCode = 1
}

if (process.argv[1] === import.meta.filename) await main()
