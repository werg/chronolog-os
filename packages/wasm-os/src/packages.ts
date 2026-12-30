//! Starter `/pkg/<name>` Wasm tool packages for `os/<name>`.
//!
//! Each package is a standalone `wasm32-wasip1` binary with direct `chronolog_proc` bindings,
//! hot-installable into any live `os/<name>` topic in ONE fact (zero reboots, zero rebinds).

import { readFileSync } from 'node:fs'
import { casRef, putBlobDag } from '@chronolog/peer-session/kernel'
import { write } from './operation.ts'
import { starterContinuation } from './os.ts'
import { osTopic } from './os-name.ts'
import { isSealed } from './run-output.ts'
import { putWasiToolPackage } from './wasi-package.ts'
import { requireOptionalArtifact } from './optional-artifacts.ts'
import { STARTER_PACKAGES } from './starter-packages.ts'

export { STARTER_PACKAGES }

/** Read a starter Wasm module. Unknown tools return null. */
export function readStarterPackageBytes(pkgName: string) {
  if (!Object.hasOwn(STARTER_PACKAGES, pkgName)) return null
  const pkg = STARTER_PACKAGES[pkgName]
  if (!pkg) return null
  const { wasmPath } = pkg
  const path = requireOptionalArtifact(wasmPath, 'wasm-os-tools')
  const buf = readFileSync(path)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

/**
 * Hot-install one or more starter `/pkg/<name>` Wasm runtimes onto `os/<name>` as canonical
 * `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`) packages in ONE atomic fact.
 * Deduplicates identical binaries in CAS automatically.
 */
export async function installStarterPackages(app: import('./shapes.ts').Session, {
  name,
  packages = ['js', 'jq', 'tendril-build'],
}: { name: string, packages?: string[] } = ({} as { name: string, packages?: string[] })) {
  const specs = packages.map(pkgName => {
    const spec = Object.hasOwn(STARTER_PACKAGES, pkgName) ? STARTER_PACKAGES[pkgName] : undefined
    if (!spec) throw new Error(`OS_UNKNOWN_STARTER_PACKAGE:${pkgName}`)
    return { pkgName, spec }
  })
  if (specs.length === 0) return []
  const topic = osTopic(name)
  const part = isSealed(app, topic) ? 'private' : 'public'
  const refByPath = new Map<string, Promise<string>>()
  for (const { pkgName, spec } of specs) {
    if (!refByPath.has(spec.wasmPath)) {
      const bytes = readStarterPackageBytes(pkgName)
      if (bytes === null) throw new Error(`OS_STARTER_PACKAGE_NOT_BUILT:${pkgName}:${spec.wasmPath}`)
      refByPath.set(spec.wasmPath, putBlobDag(app.cas, bytes, part).then(({ hash }) => casRef(hash)))
    }
  }
  const storedList = await Promise.all(specs.map(async ({ pkgName, spec }) => putWasiToolPackage(app.cas, {
    name: pkgName,
    version: spec.version ?? '0.1.0',
    wasmRef: await refByPath.get(spec.wasmPath)!,
    binName: pkgName,
    description: spec.description,
    continuation: await starterContinuation(app.cas, spec),
    ...(spec.limits !== undefined ? { limits: spec.limits } : {}),
  })))
  const updates = specs.map(({ pkgName, spec }, i) => ({
    topic,
    command: 'installPackage',
    input: {
      name: pkgName,
      ref: storedList[i]!.ref,
      ...(spec.description ? { description: spec.description } : {}),
    },
  }))
  const content = [...new Set(storedList.map(stored => stored.hash))]
  const { accepted, reason } = await write(app, { updates, content })
  if (!accepted) throw new Error(`OS_INSTALL_PACKAGE_REFUSED:${reason}`)
  return specs.map(({ pkgName }, i) => ({ name: pkgName, ref: storedList[i]!.ref }))
}
