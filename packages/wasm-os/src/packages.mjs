//! Starter `/pkg/<name>` Wasm tool packages for `os/<name>`.
//!
//! Each package is a standalone `wasm32-wasip1` binary with direct `chronolog_proc` bindings,
//! hot-installable into any live `os/<name>` topic in ONE fact (zero reboots, zero rebinds).

import { readFileSync } from 'node:fs'
import { installOsPackage, starterContinuation } from './os.mjs'
import { putWasiToolPackage } from './registry.mjs'
import { requireOptionalArtifact } from './optional-artifacts.mjs'
import { STARTER_PACKAGES } from './starter-packages.mjs'
import { resolveTopicDomain } from './internal/util.mjs'
import { osTopic } from './os-browser.mjs'

export { STARTER_PACKAGES }

/** Read a starter Wasm module. Unknown tools return null. */
export function readStarterPackageBytes(/** @type {string} */ pkgName) {
  if (!Object.hasOwn(STARTER_PACKAGES, pkgName)) return null
  const { wasmPath } = STARTER_PACKAGES[pkgName]
  const path = requireOptionalArtifact(wasmPath, 'wasm-os-tools')
  const buf = readFileSync(path)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

/**
 * Hot-install one or more starter `/pkg/<name>` Wasm runtimes onto `os/<name>` as canonical
 * `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`) packages.
 * Deduplicates identical binaries in CAS automatically.
 * @param {import('./shapes.mjs').Session} app
 * @param {{ name: string, packages?: string[], domain?: string }} options
 */
export async function installStarterPackages(app, {
  name,
  packages = ['js', 'jq', 'tendril-build'],
  domain,
} = /** @type {{ name: string, packages?: string[], domain?: string }} */ ({})) {
  const resolvedDomain = resolveTopicDomain(app, name ? osTopic(name) : undefined, domain)
  const specs = packages.map(pkgName => {
    if (!Object.hasOwn(STARTER_PACKAGES, pkgName)) throw new Error(`OS_UNKNOWN_STARTER_PACKAGE:${pkgName}`)
    return { pkgName, spec: STARTER_PACKAGES[pkgName] }
  })
  const bytesByPath = new Map()
  for (const { pkgName, spec } of specs) {
    if (!bytesByPath.has(spec.wasmPath)) {
      const bytes = readStarterPackageBytes(pkgName)
      if (bytes === null) throw new Error(`OS_STARTER_PACKAGE_NOT_BUILT:${pkgName}:${spec.wasmPath}`)
      bytesByPath.set(spec.wasmPath, bytes)
    }
  }
  const storedList = await Promise.all(specs.map(async ({ pkgName, spec }) => putWasiToolPackage(app.cas, {
    name: pkgName,
    version: spec.version ?? '0.1.0',
    wasmBytes: bytesByPath.get(spec.wasmPath),
    binName: pkgName,
    description: spec.description,
    continuation: await starterContinuation(app.cas, spec),
    ...(spec.limits !== undefined ? { limits: spec.limits } : {}),
  })))
  /** @type {Awaited<ReturnType<typeof installOsPackage>>[]} */
  const installed = []
  for (let i = 0; i < specs.length; i++) {
    const { pkgName, spec } = specs[i]
    const res = await installOsPackage(app, {
      name,
      pkgName,
      ref: storedList[i].ref,
      description: spec.description,
      domain: resolvedDomain,
    })
    installed.push(res)
  }
  return installed
}
