//! The starter `/pkg/<name>` Wasm tools and where their modules live in `@chronolog/wasm-os-tools`.

import { optionalArtifactPath } from './optional-artifacts.mjs'

const toolArtifact = (/** @type {string} */ file) => optionalArtifactPath('wasm-os-tools', file)

/** TypeScript needs over 100 MiB for the smallest program. What a program does not use costs nothing. */
const NODE_LIMITS = Object.freeze({ maxMemoryBytes: 2 * 1024 ** 3 })

// `job`: the program of `@chronolog/wasm-os-tools` (`<job>.continuation.wasm`) that stops where it waits. A process
// of a job that starts the command runs that one.
/** @typedef {Readonly<{ name: string, version?: string, wasmPath: string, libZipPath?: string, job?: string, description: string, limits?: Readonly<{ maxMemoryBytes: number }> }>} StarterPackage */

export const STARTER_PACKAGES = Object.freeze(/** @type {Record<string, StarterPackage>} */ ({
  js: Object.freeze({
    name: 'js',
    wasmPath: toolArtifact('js.wasm'),
    limits: NODE_LIMITS,
    job: 'js',
    description: 'ES2023+ JavaScript runtime (QuickJS-NG v0.18.0) with Node-compat modules and native chronolog.{sql,exec,query,readFile,writeFile,readdir,exists,sha256}',
  }),
  node: Object.freeze({
    name: 'node',
    wasmPath: toolArtifact('js.wasm'),
    limits: NODE_LIMITS,
    job: 'js',
    description: 'QuickJS-NG with Node\'s everyday modules, CommonJS and ES modules, and node --test',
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
    description: 'Verify zero-knowledge process proofs (chronolog-wasi-process-proof/v2, RISC Zero succinct receipts); proving is host-only',
  }),
  'chronolog-tools': Object.freeze({
    name: 'chronolog-tools',
    version: '0.1.0',
    wasmPath: toolArtifact('chronolog-tools.wasm'),
    description: 'Directly-compiled Rust WASI multicall developer suite (curl, wget, npm, npx, zip, unzip, HTTPS Git) over /dev/chronolog',
  }),
  'pkg-build': Object.freeze({
    name: 'pkg-build',
    version: '0.1.0',
    wasmPath: toolArtifact('pkg-build.wasm'),
    description: 'Builds a package from the plan `nix build --plan` writes, with the programs of this OS (pkg build)',
  }),
  rustc: Object.freeze({
    name: 'rustc',
    version: '1.90.0',
    wasmPath: toolArtifact('rustc.wasm'),
    limits: NODE_LIMITS,
    description: 'Rust 1.90.0 compiler to WebAssembly (mrustc + real Rust 1.90.0 libcore/liballoc/libstd/libtest + borrow checker + /pkg/cc)',
  }),
  cargo: Object.freeze({
    name: 'cargo',
    version: '1.90.0',
    wasmPath: toolArtifact('rustc.wasm'),
    limits: NODE_LIMITS,
    description: 'Cargo package builder, dependency resolver, and test runner (new, init, check, build, run, test, clean) backed by Rust 1.90.0',
  }),
}))
