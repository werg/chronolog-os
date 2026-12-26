// SPDX-License-Identifier: MIT
// Editing an environment manifest by package name: what `chronolog env add|remove|search|list` do.
import { createHash } from 'node:crypto'
import { canonicalJson } from './internal/util.ts'
import { ENV_MANIFEST_FORMAT, ENV_PRESETS } from './env.ts'
import { findNixPackage, nixSpecAttr, searchNixPackages, unavailable } from './nix-catalogue.ts'
import { loadNixCatalogue } from './nix-catalogue-node.ts'
import { ASKED, joinRequiredBy, planRemoval, removalNote, removalRefusal } from './package-needs.ts'
import { STARTER_PACKAGES } from './starter-packages.ts'

import type { EnvLock, EnvManifest } from './env.ts'
export type EditableManifest = EnvManifest & { corePreset?: string, requireCore?: boolean }
/**
 * `mounts`: where the lock puts it, `/pkg/<name>`. `requiredBy`: the packages it came with, unless somebody asked for it too.
 * `unavailable`: why this version of Chronolog OS cannot run it
 */
export type ListedPackage = { name: string, spec: string, version: string | null, mounts: string[], requiredBy?: readonly string[], unavailable?: string }

/** The digest a lock keeps of the manifest it was made from. */
export const envDigest = (manifest: unknown) => createHash('sha256').update(canonicalJson(manifest)).digest('hex')

/** The packages a manifest asks for: its presets', then its own over them. */
function askedPackages(manifest: EnvManifest): Record<string, string> {
  const presets = (ENV_PRESETS as Record<string, EnvManifest>)
  return Object.assign({}, ...(manifest.presets ?? []).map(preset => presets[preset]?.packages), manifest.packages)
}

/** A mount name for a PyPI or npm package. */
const mountOf = (name: string) => name.replace(/^@/u, '').replaceAll('/', '-')

function fullSpec(arg: string, catalogue: import('./nix-catalogue.ts').NixCatalogue) {
  if (nixSpecAttr(arg) !== null) return 'nixpkgs:' + nixSpecAttr(arg)
  if (arg.includes(':')) return arg
  return !findNixPackage(catalogue, arg) && Object.hasOwn(STARTER_PACKAGES, arg) ? 'starter:' + arg : 'nixpkgs:' + arg
}

/**
 * Add packages to a manifest (null: a new, empty one). A name without a prefix is a nixpkgs package,
 * or a built-in tool when only that has the name. PyPI and npm packages without a version get the
 * newest; a PyPI package's own requirements are added with it, and recorded in `requiredBy`. What already
 * provides the same command is replaced.
 */
export async function addPackages(before: EditableManifest | null, specs: readonly string[], { fetchFn = globalThis.fetch }: { fetchFn?: typeof fetch } = {}): Promise<{ manifest: EditableManifest, added: Record<string, string>, replaced: Record<string, string>, requiredBy: Record<string, string[]> }> {
  const { catalogue } = await loadNixCatalogue({ fetchFn })
  // (a changed preset is no longer the signed Core one)
  const { corePreset: _, ...kept } = before ?? { format: ENV_MANIFEST_FORMAT, runtime: 'wasm-os' }
  const packages: Record<string, string> = { ...kept.packages }
  const added: Record<string, string> = {}
  const add = (name: string, spec: string) => {
    if (Object.hasOwn(added, name) && added[name] !== spec) throw new Error(`ENV_DUPLICATE_MOUNT:${name}: both ${added[name]} and ${spec}; add one of them`)
    added[name] = spec
  }
  const python: { name: string, specifiers: string }[] = []
  const why: Record<string, string[]> = {}
  for (const arg of specs) {
    const spec = fullSpec(arg, catalogue)
    const attr = nixSpecAttr(spec)
    if (attr !== null && attr !== undefined) { add(attr.replaceAll('.', '-').slice(0, 64), spec); continue }
    if (spec.startsWith('pypi:')) {
      const match = /^pypi:([A-Za-z0-9][A-Za-z0-9._-]*)\s*((?:===|~=|==|!=|<=|>=|<|>).+)?$/u.exec(spec)
      if (!match || match[1] === undefined) throw new Error(`ENV_PKG_SPEC_INVALID:${arg}: write pypi:<name> or pypi:<name>==<version>`)
      python.push({ name: match[1], specifiers: match[2] ?? '' })
      continue
    }
    if (spec.startsWith('npm:')) {
      const at = spec.lastIndexOf('@')
      const name = at > 4 ? spec.slice(4, at) : spec.slice(4)
      add(mountOf(name), `npm:${name}@${at > 4 ? spec.slice(at + 1) : await latestNpm(name, fetchFn)}`)
      continue
    }
    const name = spec.startsWith('oci://') ? spec.slice(6).replace(/[:@][^/]*$/u, '').split('/').at(-1) ?? '' : spec.slice(spec.indexOf(':') + 1).replace(/@[^@]*$/u, '')
    if (spec.startsWith('cas:') || spec.startsWith('python-lib:') || !name) throw new Error(`ENV_PKG_SPEC_INVALID:${arg}: name it in "packages" of the manifest, which gives it a mount`)
    if (spec.startsWith('starter:') && !Object.hasOwn(STARTER_PACKAGES, name)) throw new Error(`ENV_UNKNOWN_STARTER:${name}: list the built-in tools with: chronolog env search`)
    add(name, spec)
  }
  if (python.length) {
    const { resolvePypi } = await import('./pypi-resolve.ts')
    const asked = new Set(python.map(p => p.name))
    const present = new Set(Object.entries(askedPackages(kept)).filter(([name, spec]) => /^(?:pypi|python-lib):/u.test(spec) && !asked.has(name)).map(([name]) => name))
    for (const { name, version, requiredBy } of await resolvePypi(python, { fetchFn, present })) {
      why[name] = requiredBy
      if (version !== null) add(name, `pypi:${name}==${version}`)
    }
  }
  const replaced: Record<string, string> = {}
  const mounts = (key: string, spec: string) => {
    const attr = nixSpecAttr(spec)
    return attr === null || attr === undefined ? [key] : findNixPackage(catalogue, attr)?.commands.map(c => c.name) ?? []
  }
  const taken = new Set(Object.entries(added).flatMap(([key, spec]) => mounts(key, spec)))
  for (const [key, spec] of Object.entries(packages)) {
    if (added[key] === spec) continue
    if (Object.hasOwn(added, key) || mounts(key, spec).some(mount => taken.has(mount))) { replaced[key] = spec; delete packages[key] }
  }
  const listed = { ...packages, ...added }
  const requiredBy: Record<string, string[]> = {}
  for (const name of Object.keys(listed)) {
    const before = Object.hasOwn(kept.packages ?? {}, name) ? kept.requiredBy?.[name] ?? [ASKED] : null
    const now = Object.hasOwn(why, name) ? why[name] : Object.hasOwn(added, name) ? [ASKED] : null
    const joined = joinRequiredBy(before ?? now ?? undefined, now ?? before ?? undefined)
    if (joined) requiredBy[name] = joined
  }
  return { manifest: withRecords({ ...kept, packages: sorted(listed) }, requiredBy), added, replaced, requiredBy: why }
}

function withRecords({ requiredBy: _, ...manifest }: EditableManifest, requiredBy: Record<string, readonly string[]>): EditableManifest {
  return { ...manifest, ...(Object.keys(requiredBy).length ? { requiredBy: sorted(requiredBy) } : {}) }
}

const sorted = <T>(map: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(map).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))

async function latestNpm(name: string, fetchFn: typeof fetch) {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(name)) throw new Error('NPM_INVALID_NAME:' + name)
  const { download } = await import('./imports.ts')
  const index = JSON.parse((await download('https://registry.npmjs.org/' + encodeURIComponent(name), fetchFn, 16 * 1024 * 1024,
    { headers: { Accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9' } }).catch(error => {
    throw error.message === 'IMPORT_HTTP_404' ? new Error(`NPM_PACKAGE_UNKNOWN:${name}: npm has no package of this name`) : error
  })).toString('utf8'))
  const latest = index['dist-tags']?.latest
  if (typeof latest !== 'string') throw new Error('NPM_VERSION_MISSING:' + name)
  return latest
}

/**
 * Remove packages from a manifest, by the name it lists them under or by their spec, and with them what
 * came only for them. One that a remaining package needs is refused (ENV_PACKAGE_NEEDED).
 */
export function removePackages(before: EditableManifest | null, names: readonly string[]): { manifest: EditableManifest, removed: Record<string, string>, note?: string } {
  const { corePreset: _, ...kept } = before ?? { format: ENV_MANIFEST_FORMAT }
  const packages = { ...kept.packages }
  const named: Set<string> = new Set()
  for (const name of names) {
    const attr = nixSpecAttr(name)
    const wanted = attr === null ? name : 'nixpkgs:' + attr
    const found = Object.entries(packages).filter(([key, spec]) => key === name || spec === wanted || spec === name ||
      (nixSpecAttr(spec) !== null && nixSpecAttr(spec) === (attr ?? name)) || (wanted.startsWith('pypi:') && !wanted.includes('==') && spec.startsWith(wanted + '==')) ||
      (wanted.startsWith('npm:') && spec.startsWith(wanted + '@')))
    if (!found.length) {
      const preset = Object.hasOwn(askedPackages(kept), name)
      throw new Error(preset ? `ENV_PACKAGE_FROM_PRESET:${name}: it comes from a preset; remove the preset from "presets" and add the packages you want`
        : `ENV_PACKAGE_NOT_LISTED:${name}: the manifest has ${Object.keys(packages).join(', ') || 'no packages'}`)
    }
    for (const [key] of found) named.add(key)
  }
  const removal = planRemoval(Object.fromEntries(Object.keys(packages).map(key => [key, { requiredBy: kept.requiredBy?.[key] }])), named)
  const refusal = removalRefusal(removal)
  if (refusal) throw new Error(`ENV_PACKAGE_NEEDED:${refusal}`)
  const removed: Record<string, string> = {}
  for (const key of removal.remove) {
    const spec = packages[key]
    if (spec !== undefined) removed[key] = spec
    delete packages[key]
  }
  const note = removalNote(removal)
  return { manifest: withRecords({ ...kept, packages }, Object.fromEntries(Object.entries(kept.requiredBy ?? {}).filter(([key]) => Object.hasOwn(packages, key)))), removed, ...(note ? { note } : {}) }
}

/**
 * Where an OS has the packages `removePackages` took, less those that only came along: the OS keeps
 * its own record of why it has them, which other people's packages are part of.
 */
export function removedMounts(before: EnvManifest | null, lock: EnvLock | null, removed: Record<string, string>) {
  return listPackages(before ?? { format: ENV_MANIFEST_FORMAT }, lock).filter(p => Object.hasOwn(removed, p.name) && !p.requiredBy)
    .flatMap(p => p.mounts.map(mount => mount.slice('/pkg/'.length)))
}

/** What a manifest asks for, with the version and mounts its lock has. */
export function listPackages(manifest: EnvManifest, lock: EnvLock | null): ListedPackage[] {
  return Object.entries(askedPackages(manifest)).map(([name, spec]) => {
    const attr = nixSpecAttr(spec)
    const own = Object.entries(lock?.packages ?? {}).filter(([mount, item]) => attr === null ? mount === name : item.source === 'nixpkgs:' + attr)
    const requiredBy = manifest.requiredBy?.[name]
    return { name, spec, version: own[0]?.[1].version ?? null, mounts: own.map(([mount]) => '/pkg/' + mount),
      ...(requiredBy && !requiredBy.includes(ASKED) ? { requiredBy } : {}), ...unavailable(own.flatMap(([, item]) => item.imports ?? [])) }
  })
}

/** What `env add` can add without a build: the catalogue's packages, then the built-in tools. */
export async function searchPackages(query: string, { fetchFn }: { fetchFn?: typeof fetch } = {}): Promise<{ spec: string, version: string | null, description: string, commands: string[], unavailable?: string }[]> {
  const { catalogue } = await loadNixCatalogue({ fetchFn })
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean)
  return [
    ...searchNixPackages(catalogue, query).map(p => ({ spec: 'nixpkgs:' + p.attr, version: p.version, description: p.description, commands: p.commands.filter(c => !c.tree).map(c => c.name), ...unavailable(p.imports) })),
    ...Object.entries(STARTER_PACKAGES).filter(([name, info]) => words.every(word => name.includes(word) || (info.description ?? '').toLowerCase().includes(word)))
      .map(([name, info]) => ({ spec: 'starter:' + name, version: info.version ?? null, description: info.description ?? '', commands: [name] })),
  ]
}
