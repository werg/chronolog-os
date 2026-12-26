// SPDX-License-Identifier: MIT
// `publish`: put a converted package's commands into a signed `chronolog/registry` channel. Each
// command is its own release (registry names are command names); every release's `drvRef` is the
// package manifest (`chronolog-autoport-package/v1`), which names the recipe and output digest.
import { parseCasRef, readBlobDag } from '@chronolog/peer-session/kernel'
import { ensurePackages } from '../converge.ts'
import { publishRegistryPackage } from '../registry.ts'
import { PACKAGE_FORMAT } from './convert.ts'
import type { Cas, Session } from '../shapes.ts'
import type { ConvertedPackage, PackageManifest } from './convert.ts'
/** what `matchRelease` compares of a manifest */
export type Compared = { recipe?: Partial<PackageManifest['recipe']>, output?: Partial<PackageManifest['output']> }

/** Publish `pkg` (from packageOutput) whose DAGs are in `sourceCas` (default: the registry app's). */
export async function publishConverted(registryApp: Session, pkg: ConvertedPackage, { topic = 'packages', domain = 'registry', sourceCas = registryApp.cas }: { topic?: string, domain?: string, sourceCas?: Cas } = {}) {
  if (pkg?.format !== PACKAGE_FORMAT || typeof pkg.ref !== 'string') throw new Error('AUTOPORT_PACKAGE_INVALID')
  if (pkg.validation?.ok !== true) throw new Error('AUTOPORT_PACKAGE_NOT_VALIDATED')
  if (pkg.smoke?.pass !== true) throw new Error('AUTOPORT_PACKAGE_NOT_SMOKE_TESTED')
  if (sourceCas !== registryApp.cas) await ensurePackages(registryApp.cas, [pkg.ref, ...pkg.commands.map(c => c.pkgRef)], sourceCas)
  const releases: Awaited<ReturnType<typeof publishRegistryPackage>>[] = []
  for (const command of pkg.commands) {
    releases.push(await publishRegistryPackage(registryApp, {
      topic, domain, name: command.name, version: pkg.version, pkgRef: command.pkgRef, runtime: pkg.runtime,
      drvRef: pkg.ref, description: pkg.description,
    }))
  }
  return releases
}

/** The package manifest a release's `drvRef` names, read from `cas` and checked. */
export async function readPackageManifest(cas: Cas, drvRef: string): Promise<PackageManifest> {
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
export function matchRelease(release: { name: string, pkgRef: string, runtime: string }, manifest: Compared, rebuilt: Compared & { runtime: string, commands: readonly { name: string, pkgRef: string }[] }) {
  const mismatch: string[] = []
  for (const key of (['nixpkgsRev', 'attr', 'target', 'overlaySha256'] as const)) {
    if (manifest.recipe?.[key] !== rebuilt.recipe?.[key]) mismatch.push(`recipe.${key}`)
  }
  if (manifest.output?.narHash && manifest.output.narHash !== rebuilt.output?.narHash) mismatch.push('narHash')
  const command = rebuilt.commands.find(c => c.name === release.name)
  if (command?.pkgRef !== release.pkgRef) mismatch.push('pkgRef')
  if (rebuilt.runtime !== release.runtime) mismatch.push('runtime')
  return { ok: mismatch.length === 0, mismatch }
}

export interface RebuildAndAttestOptions {
  name: string
  version?: string | null
  topic?: string
  domain?: string
  flake?: string // the converter (`converterFlake`)
  cwd?: string
}
/**
 * Rebuild the recipe behind registry release `name` on this machine and, if the result matches,
 * attest it in the registry log as `identity` (a builder's signing identity).
 */
export async function rebuildAndAttest(registryApp: Session, identity: import('../registry.ts').AttestBuildOptions['identity'], { name, version = null, topic = 'packages', domain = 'registry', flake, cwd }: RebuildAndAttestOptions = ({} as RebuildAndAttestOptions)) {
  const { attestBuild } = await import('../registry.ts')
  const { build, packageOutput, validateOutput } = await import('./convert.ts')
  const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/kernel')
  await registryApp.sync()
  const release = (
    await registryApp.query(topic, { query: 'resolve', arguments: { name, ...(version ? { version } : {}) } }) as { name: string, pkgRef: string, runtime: string, drvRef?: string } | null)
  if (!release?.drvRef) throw new Error('AUTOPORT_RELEASE_HAS_NO_RECIPE:' + name)
  const manifest = await readPackageManifest(registryApp.cas, release.drvRef)
  const built = await build(manifest.recipe.attr, manifest.recipe.target, { flake, cwd })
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
