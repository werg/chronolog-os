//! Starter `/pkg/<name>` Wasm tool packages for `os/<name>`.
//!
//! Each package is a standalone `wasm32-wasip1` binary with direct `chronolog_proc` bindings,
//! hot-installable into any live `os/<name>` topic in ONE fact (zero reboots, zero rebinds).

import { readFileSync } from 'node:fs'
import { casRef, putBlobDag, putTreeDag, putWasmContinuationProgram, type ContentAddressedStore } from '@chronolog/peer-session/kernel'
import { readContinuationFile } from './continuation-file.ts'
import { write } from './operation.ts'
import { osTopic } from './os-name.ts'
import { isSealed } from './run-output.ts'
import { commandLimits } from './preinstalled.ts'
import { pinnedWasiToolBuilds, putWasiToolPackage, type ToolBuildsIndex } from './wasi-package.ts'
import { requireOptionalArtifact, toolJobFiles } from './optional-artifacts.ts'
import { STARTER_PACKAGES, type StarterPackage } from './starter-packages.ts'
import { extractZipEntries } from './zip.ts'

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

/** A program whose build the image holds has at least this many bytes: a smaller one is built where it runs. */
export const TOOL_BUILD_MIN_BYTES = 512 * 1024

export interface StarterPackagerOptions {
  part?: 'public' | 'private'
  /**
   * For the packages of an OS image: each is limited as the image's other commands are, and one of
   * TOOL_BUILD_MIN_BYTES or more pins its build in this index of them (`toolBuildsIndex`), if it is there.
   * Pins only: nothing is built or stored. Without it a package has its own limits alone, and no pins.
   */
  builds?: { index: ToolBuildsIndex | null } | null
}

/**
 * Puts starter packages into `cas`, with all that belongs to one: its limits, its library tree and the program
 * that stops where it waits. What several share is read once.
 */
export function starterPackager(cas: ContentAddressedStore, { part = 'public', builds = null }: StarterPackagerOptions = {}) {
  const made = new Map<string, Promise<unknown>>()
  const once = <T>(key: string, make: () => Promise<T>): Promise<T> => {
    let value = made.get(key)
    if (!value) made.set(key, value = make())
    return value as Promise<T>
  }
  const read = (path: string) => new Uint8Array(readFileSync(requireOptionalArtifact(path, 'wasm-os-tools')))
  const program = ({ wasmPath, limits }: StarterPackage) => once(`program:${wasmPath}:${limits?.maxMemoryBytes ?? ''}`, async () => {
    const bytes = read(wasmPath)
    const wasmRef = casRef((await putBlobDag(cas, bytes, part)).hash)
    if (builds === null) return { wasmRef, limits: limits ?? null, builds: null }
    const all = { ...commandLimits(bytes), ...limits }
    return {
      wasmRef, limits: all,
      builds: bytes.byteLength < TOOL_BUILD_MIN_BYTES ? null : await pinnedWasiToolBuilds(builds.index, bytes, { maxMemoryBytes: all.maxMemoryBytes }),
    }
  })
  const library = (path: string) => once(`library:${path}`, async () => (await putTreeDag(cas, extractZipEntries(read(path)), part)).ref)
  const continuation = (job: string) => once(`continuation:${job}`, async () => {
    const files = toolJobFiles(job)
    return files && putWasmContinuationProgram(cas, readContinuationFile(JSON.parse(readFileSync(files.json, 'utf8')), new Uint8Array(readFileSync(files.wasm)), job), 'public')
  })
  return async (spec: StarterPackage, mount = spec.name) => putWasiToolPackage(cas, {
    name: mount,
    version: spec.version ?? '0.1.0',
    binName: mount,
    description: spec.description,
    libRoot: spec.libZipPath === undefined ? null : await library(spec.libZipPath),
    continuation: spec.job === undefined ? null : await continuation(spec.job),
    ...await program(spec),
  })
}

/**
 * Hot-install one or more starter `/pkg/<name>` Wasm runtimes onto `os/<name>` as canonical
 * `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`) packages in ONE atomic fact.
 * Deduplicates identical binaries in CAS automatically.
 */
export async function installStarterPackages(app: import('./shapes.ts').Session, {
  name,
  packages = ['js', 'tendril-build'],
}: { name: string, packages?: string[] } = ({} as { name: string, packages?: string[] })) {
  const specs = packages.map(pkgName => {
    const spec = Object.hasOwn(STARTER_PACKAGES, pkgName) ? STARTER_PACKAGES[pkgName] : undefined
    if (!spec) throw new Error(`OS_UNKNOWN_STARTER_PACKAGE:${pkgName}`)
    return { pkgName, spec }
  })
  if (specs.length === 0) return []
  const topic = osTopic(name)
  const part = isSealed(app, topic) ? 'private' : 'public'
  const putStarter = starterPackager(app.cas, { part })
  const storedList = await Promise.all(specs.map(({ pkgName, spec }) => putStarter(spec, pkgName)))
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
