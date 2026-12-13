//! Starter `/pkg/<name>` Wasm tool packages for `os/<name>`.
//!
//! Each package is a standalone `wasm32-wasip1` binary with direct `chronolog_proc` bindings,
//! hot-installable into any live `os/<name>` topic in ONE fact (zero reboots, zero rebinds).

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { installOsPackage } from './os.mjs'
import { putWasiToolPackage } from './registry.mjs'
import { optionalArtifactPath, requireOptionalArtifact } from './optional-artifacts.mjs'

const toolArtifact = file => optionalArtifactPath('wasm-os-tools', file)
const FILTER_WASM_PATH = resolve(import.meta.dirname, '..', '..', 'wasm-apps', 'artifacts', 'chronolog-filter.wasm')

export const STARTER_PACKAGES = Object.freeze({
  js: Object.freeze({
    name: 'js',
    wasmPath: toolArtifact('js.wasm'),
    description: 'ES2023+ JavaScript runtime (QuickJS-NG v0.18.0, ~717 KiB) with Node-compat shim and native chronolog.{sql,exec,query,readFile,writeFile,readdir,exists,sha256}',
  }),
  node: Object.freeze({
    name: 'node',
    wasmPath: toolArtifact('js.wasm'),
    description: 'QuickJS-NG with a text-oriented subset of Node APIs and guest ESM imports',
  }),
  jq: Object.freeze({
    name: 'jq',
    wasmPath: toolArtifact('jq.wasm'),
    description: 'Full jq JSON processor (jaq, ~951 KiB WASI) supporting -r/-c/-n/-s/-e/--arg/--argjson',
  }),
  'tendril-build': Object.freeze({
    name: 'tendril-build',
    wasmPath: toolArtifact('tendril-build.wasm'),
    description: 'Oxc-powered JS/TS/JSX/TSX transpiler, minifier, Tendriller on-sandbox page builder, reducer determinism linter, and AST symbol outliner (~2.3 MiB WASI)',
  }),
  oxc: Object.freeze({
    name: 'oxc',
    wasmPath: toolArtifact('tendril-build.wasm'),
    description: 'Alias for tendril-build (Oxc TS/JS check, lint, transpile, and AST analysis)',
  }),
  ast: Object.freeze({
    name: 'ast',
    wasmPath: toolArtifact('tendril-build.wasm'),
    description: 'Oxc symbol outliner for JS/TS/JSX/TSX and basic source outlines for Python and Rust',
  }),
  python3: Object.freeze({
    name: 'python3',
    wasmPath: toolArtifact('py.wasm'),
    description: 'Python 3 runtime (RustPython) with native `import chronolog` ({sql,execute,query,read_file,write_file,sha256})',
  }),
  py: Object.freeze({
    name: 'py',
    wasmPath: toolArtifact('py.wasm'),
    description: 'Alias for python3 (RustPython WASI runtime)',
  }),
  'tree-sitter': Object.freeze({
    name: 'tree-sitter',
    version: '0.25.0',
    wasmPath: toolArtifact('tree-sitter.wasm'),
    description: 'Parse, check, outline and query Python, Rust, Go, C, JavaScript, TypeScript and JSON',
  }),
  sqlite3: Object.freeze({
    name: 'sqlite3',
    version: '3.55.0',
    wasmPath: toolArtifact('sqlite3.wasm'),
    description: 'SQLite batch CLI with JSON, CSV, FTS5, RTree and rollback-mode VFS files up to 8 MiB',
  }),
  'wasm-tools': Object.freeze({
    name: 'wasm-tools',
    version: '1.264.0',
    wasmPath: toolArtifact('wasm-tools.wasm'),
    description: 'Compile WAT, print and validate core Wasm modules with Bytecode Alliance tooling',
  }),
  wcc: Object.freeze({
    name: 'wcc',
    version: '0.1.0',
    wasmPath: toolArtifact('wcc.wasm'),
    libZipPath: toolArtifact('wcc.lib.zip'),
    description: 'Self-hosted C99 to WebAssembly compiler with bundled libc sysroot (wcc.lib.zip)',
  }),
  rg: Object.freeze({
    name: 'rg',
    version: '0.1.0',
    wasmPath: toolArtifact('rg.wasm'),
    description: 'Fast deterministic .gitignore-aware regex code search (-i/-n/-l/-c/-C/-g/--json/--files)',
  }),
  fd: Object.freeze({
    name: 'fd',
    version: '0.1.0',
    wasmPath: toolArtifact('fd.wasm'),
    description: 'Fast deterministic .gitignore-aware file and directory finder (-e/-t/-d/-g/-E/-H/--json)',
  }),
  zk: Object.freeze({
    name: 'zk',
    version: '0.1.0',
    wasmPath: toolArtifact('zk.wasm'),
    description: 'Verify zero-knowledge process proofs (chronolog-wasi-process-proof/v1, RISC Zero succinct receipts); proving is host-only',
  }),
  filter: Object.freeze({
    name: 'filter',
    wasmPath: FILTER_WASM_PATH,
    description: 'Deterministic WASI text filter (uppercase/lowercase/reverse)',
  }),
})

/** Read a starter Wasm module. Unknown tools (and the checkout-only filter) return null. */
export function readStarterPackageBytes(pkgName) {
  if (!Object.hasOwn(STARTER_PACKAGES, pkgName)) return null
  const { wasmPath } = STARTER_PACKAGES[pkgName]
  const path = pkgName === 'filter'
    ? (existsSync(wasmPath) ? wasmPath : null)
    : requireOptionalArtifact(wasmPath, 'wasm-os-tools')
  if (path === null) return null
  const buf = readFileSync(path)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

/**
 * Hot-install one or more starter `/pkg/<name>` Wasm runtimes onto `os/<name>` as canonical
 * `chronolog-pkg/v1` (`runtime: 'wasi-proc-v3'`) packages.
 * Deduplicates identical binaries in CAS automatically.
 */
export async function installStarterPackages(app, {
  name,
  packages = ['js', 'jq', 'tendril-build', 'python3'],
  domain = 'os',
} = {}) {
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
  const storedList = await Promise.all(specs.map(({ pkgName, spec }) => putWasiToolPackage(app.cas, {
    name: pkgName,
    version: spec.version ?? '0.1.0',
    wasmBytes: bytesByPath.get(spec.wasmPath),
    binName: pkgName,
    description: spec.description,
  })))
  const installed = []
  for (let i = 0; i < specs.length; i++) {
    const { pkgName, spec } = specs[i]
    const res = await installOsPackage(app, {
      name,
      pkgName,
      ref: storedList[i].ref,
      description: spec.description,
      domain,
    })
    installed.push(res)
  }
  return installed
}
