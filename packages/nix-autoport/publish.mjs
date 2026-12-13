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
