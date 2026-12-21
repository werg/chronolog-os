// SPDX-License-Identifier: MIT
// `publish`: put a converted package's commands into a signed `chronolog/registry` channel. Each
// command is its own release (registry names are command names); every release's `drvRef` is the
// package manifest (`chronolog-autoport-package/v1`), which names the recipe and output digest.
import { parseCasRef, readBlobDag } from '@chronolog/peer-session/kernel'
import { ensurePackages } from '../wasm-os/src/converge.mjs'
import { publishRegistryPackage } from '../wasm-os/src/registry.mjs'
import { PACKAGE_FORMAT } from './convert.mjs'

/** Publish `pkg` (from packageOutput) whose DAGs are in `sourceCas` (default: the registry app's). */
export async function publishConverted(registryApp, pkg, { topic = 'packages', domain = 'registry', sourceCas = registryApp.cas } = {}) {
  if (pkg?.format !== PACKAGE_FORMAT || typeof pkg.ref !== 'string') throw new Error('AUTOPORT_PACKAGE_INVALID')
  if (pkg.validation?.ok !== true) throw new Error('AUTOPORT_PACKAGE_NOT_VALIDATED')
  if (pkg.smoke?.pass !== true) throw new Error('AUTOPORT_PACKAGE_NOT_SMOKE_TESTED')
  if (sourceCas !== registryApp.cas) await ensurePackages(registryApp.cas, [pkg.ref, ...pkg.commands.map(c => c.pkgRef)], sourceCas)
  const releases = []
  for (const command of pkg.commands) {
    releases.push(await publishRegistryPackage(registryApp, {
      topic, domain, name: command.name, version: pkg.version, pkgRef: command.pkgRef, runtime: pkg.runtime,
      drvRef: pkg.ref, description: pkg.description,
    }))
  }
  return releases
}

/** The package manifest a release's `drvRef` names, read from `cas` and checked. */
export async function readPackageManifest(cas, drvRef) {
  const bytes = await readBlobDag(cas, parseCasRef(drvRef))
  if (!bytes) throw new Error('AUTOPORT_MANIFEST_MISSING:' + drvRef)
  const pkg = JSON.parse(new TextDecoder().decode(bytes))
  if (pkg?.format !== PACKAGE_FORMAT) throw new Error('AUTOPORT_MANIFEST_INVALID')
  return pkg
}

/**
 * Compare a local rebuild with a published release: the same recipe (nixpkgs revision, attribute,
 * target, overlay), the same nar hash, and the same package for the release's command.
 */
export function matchRelease(release, manifest, rebuilt) {
  const mismatch = []
  for (const key of ['nixpkgsRev', 'attr', 'target', 'overlaySha256']) {
    if (manifest.recipe?.[key] !== rebuilt.recipe?.[key]) mismatch.push(`recipe.${key}`)
  }
  if (manifest.output?.narHash && manifest.output.narHash !== rebuilt.output?.narHash) mismatch.push('narHash')
  const command = rebuilt.commands.find(c => c.name === release.name)
  if (command?.pkgRef !== release.pkgRef) mismatch.push('pkgRef')
  if (rebuilt.runtime !== release.runtime) mismatch.push('runtime')
  return { ok: mismatch.length === 0, mismatch }
}

/**
 * @typedef {object} RebuildAndAttestOptions
 * @property {any} [name]
 * @property {any} [version]
 * @property {string} [topic]
 * @property {string} [domain]
 * @property {any} [cwd]
 */
/**
 * Rebuild the recipe behind registry release `name` on this machine and, if the result matches,
 * attest it in the registry log as `identity` (a builder's signing identity).
 */
export async function rebuildAndAttest(registryApp, identity, /** @type {RebuildAndAttestOptions} */ { name, version = null, topic = 'packages', domain = 'registry', cwd } = {}) {
  const { attestBuild } = await import('../wasm-os/src/registry.mjs')
  const { build, packageOutput, validateOutput } = await import('./convert.mjs')
  const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/kernel')
  await registryApp.sync()
  const release = await registryApp.query(topic, { query: 'resolve', arguments: { name, ...(version ? { version } : {}) } })
  if (!release?.drvRef) throw new Error('AUTOPORT_RELEASE_HAS_NO_RECIPE:' + name)
  const manifest = await readPackageManifest(registryApp.cas, release.drvRef)
  const built = await build(manifest.recipe.attr, manifest.recipe.target, { cwd })
  if (!built.ok) throw new Error('AUTOPORT_REBUILD_FAILED:' + JSON.stringify(built.failure))
  const validation = validateOutput(built.outPath)
  if (!validation.ok) throw new Error('AUTOPORT_REBUILD_INVALID:' + JSON.stringify(validation.errors))
  const rebuilt = await packageOutput(new ContentAddressedStore({ store: new MemoryBytesStore() }), built.outPath, { build: built, validation })
  const match = matchRelease(release, manifest, rebuilt)
  if (!match.ok) return { attested: false, mismatch: match.mismatch }
  await attestBuild(registryApp, { identity, outputRef: release.pkgRef, drvRef: release.drvRef, runtime: release.runtime,
    narHash: built.narHash, topic, domain })
  return { attested: true, mismatch: [] }
}
