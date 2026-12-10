//! Starter `/pkg/<name>` Wasm tool packages for `os/<name>`.
//!
//! Each package is a standalone `wasm32-wasip1` binary with direct `chronolog_proc` bindings,
//! hot-installable into any live `os/<name>` topic in ONE fact (zero reboots, zero rebinds).

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { installOsPackage } from './os.mjs'

const ARTIFACTS_DIR = resolve(import.meta.dirname, '..', 'artifacts')
const FILTER_WASM_PATH = resolve(import.meta.dirname, '..', '..', 'wasm-apps', 'artifacts', 'chronolog-filter.wasm')

export const STARTER_PACKAGES = Object.freeze({
  js: Object.freeze({
    name: 'js',
    wasmPath: resolve(ARTIFACTS_DIR, 'js.wasm'),
    description: 'ES2023 JavaScript runtime (Boa) with native chronolog.{sql,exec,query,readFile,writeFile,sha256}',
  }),
  python3: Object.freeze({
    name: 'python3',
    wasmPath: resolve(ARTIFACTS_DIR, 'py.wasm'),
    description: 'Python 3 runtime (RustPython) with native `import chronolog` ({sql,execute,query,read_file,write_file,sha256})',
  }),
  py: Object.freeze({
    name: 'py',
    wasmPath: resolve(ARTIFACTS_DIR, 'py.wasm'),
    description: 'Alias for python3 (RustPython WASI runtime)',
  }),
  filter: Object.freeze({
    name: 'filter',
    wasmPath: FILTER_WASM_PATH,
    description: 'Deterministic WASI text filter (uppercase/lowercase/reverse)',
  }),
})

/** Read the raw `.wasm` bytes of a named starter package, or null if not built yet. */
export function readStarterPackageBytes(pkgName) {
  const spec = STARTER_PACKAGES[pkgName]
  if (!spec || !existsSync(spec.wasmPath)) return null
  return new Uint8Array(readFileSync(spec.wasmPath))
}

/**
 * Hot-install one or more starter `/pkg/<name>` Wasm runtimes onto `os/<name>`.
 * Deduplicates identical binaries in CAS automatically (e.g. `python3` and `py` share one blob).
 */
export async function installStarterPackages(app, {
  name,
  packages = ['js', 'python3'],
  domain = 'os',
} = {}) {
  const installed = []
  for (const pkgName of packages) {
    const spec = STARTER_PACKAGES[pkgName]
    if (!spec) throw new Error(`OS_UNKNOWN_STARTER_PACKAGE:${pkgName}`)
    const bytes = readStarterPackageBytes(pkgName)
    if (bytes === null) throw new Error(`OS_STARTER_PACKAGE_NOT_BUILT:${pkgName}:${spec.wasmPath}`)
    const res = await installOsPackage(app, {
      name,
      pkgName,
      wasmBytes: bytes,
      description: spec.description,
      domain,
    })
    installed.push(res)
  }
  return installed
}
