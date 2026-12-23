// SPDX-License-Identifier: MIT
// `convert`: build `autoport.<target>.<attr>`, validate what came out, smoke-run it, and package it
// into a CAS with a manifest naming the recipe (nixpkgs revision, attribute, overlay hash) and the
// output digest.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { instrumentWasmModule, lowerWasmExceptions, casRef, putBlobDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { POSIX_WASI_EXT_IMPORTS } from '../install-built.mjs'
import { putConvertedPackage } from '../preinstalled.mjs'
import { validateWasiAbi } from '../wasi-abi.mjs'
import { extensionImports } from '../wasi-ext.mjs'
import { elfInfo, fileKind, usesWasmExceptions } from './binary.mjs'
import { assertAttr, nix, nixErrorLine } from './nix.mjs'
/** @import { Cas } from '../shapes.mjs' */
/** @import { OutputBinary, OutputManifest } from './binary.mjs' */
/** @import { SmokeSummary } from './smoke.mjs' */

/** @typedef {{ kind: string, category: string, detail: string, dependency?: string | null }} BuildFailure `dependency`: the package that failed, when not the one asked for */
/**
 * @typedef {{ ok: false, installable: string, durationMs: number, failure: BuildFailure, drvPath?: undefined, outPath?: undefined, narHash?: undefined }
 *   | { ok: true, installable: string, durationMs: number, failure?: undefined, drvPath: string, outPath: string, narHash: string | null }} Build the absent members let the loose check read either
 */
/** @typedef {Extract<Build, { ok: true }>} Built */
/** @typedef {{ name: string, bytes: number, errors: string[], exceptions?: 'wasm-eh-v1' | null }} BinaryCheck */
/** @typedef {{ ok: boolean, errors: string[], binaries: BinaryCheck[], manifest?: OutputManifest }} Validation */
/** @typedef {{ name: string, pkgRef: string, sha256: string, bytes: number, exceptions: 'wasm-eh-v1' | null, aliasOf?: string, limits?: import('../shapes.mjs').ProgramLimits, imports?: string[] }} PackagedCommand `imports`: what it needs beyond WASI Preview 1 */
/**
 * The package manifest a registry release's `drvRef` names, as stored.
 * @typedef {object} PackageManifest
 * @property {string} format `PACKAGE_FORMAT`
 * @property {string | null} name its primary command
 * @property {string} attr
 * @property {string} target
 * @property {string} runtime
 * @property {string} pname
 * @property {string} version
 * @property {string} description
 * @property {{ format: string, nixpkgsRev: string, attr: string, target: string, overlaySha256: string, drvPath: string | null }} recipe
 * @property {{ storePath: string | null, narHash: string | null }} output
 * @property {PackagedCommand[]} commands
 * @property {string | null} libRoot
 * @property {OutputManifest['data']} data
 * @property {string[]} compatStubs
 * @property {OutputManifest['dropped']} dropped
 * @property {OutputManifest['storePaths']} storePaths
 * @property {{ ok: boolean, errors: string[], binaries: BinaryCheck[] } | null} validation
 * @property {SmokeSummary | null} smoke
 */
/** @typedef {PackageManifest & { ref: string }} ConvertedPackage a manifest and where `packageOutput` stored it */

export const PACKAGE_FORMAT = 'chronolog-autoport-package/v1'
export const RUNTIME_BY_TARGET = Object.freeze({ wasi: 'wasi-proc-v3', 'wasi-posix': 'wasi-proc-v3', rv64: 'linux-rv64-static' })
/** Executable format of a target's outputs. */
export const formatOf = (/** @type {string} */ target) => target === 'rv64' ? 'elf' : target === 'wasi' || target === 'wasi-posix' ? 'wasm' : null
/** The wasi_ext imports libchronolog-posix may pull in (packages/wasi-posix/CONTRACT.md). */
export const POSIX_IMPORTS = Object.freeze(POSIX_WASI_EXT_IMPORTS.map(name => `wasi_ext.${name}`))
export const LIMITS = Object.freeze({ binaryBytes: 16 * 1024 * 1024, packageBytes: 48 * 1024 * 1024, memoryBytes: 64 * 1024 * 1024 })
const sha256 = (/** @type {Uint8Array} */ bytes) => createHash('sha256').update(bytes).digest('hex')

const PROCESS_SYMBOLS = /^(?:v?fork|exec[lv]p?e?|posix_spawnp?|popen|pclose|system|wait|waitpid|wait3|wait4|W[A-Z]+|pipe2?|dup2?|dup3|kill|killpg|setsid|setpgid|getppid|sys\/wait\.h)$/u
const TERMIOS_SYMBOLS = /^(?:tc[gs]etattr|cfmakeraw|cfset[io]speed|cfget[io]speed|ttyname|openpty|forkpty|termios\.h|sys\/ioctl\.h|TIOC\w+|struct termios)$/u
const NETWORK_SYMBOLS = /^(?:socket|connect|bind|listen|accept|getaddrinfo|freeaddrinfo|gethostbyname|getservbyname|netdb\.h|netinet\/\S+|arpa\/inet\.h|sys\/socket\.h|inet_\w+)$/u
const THREAD_SYMBOLS = /^(?:pthread_\w+|pthread\.h)$/u

/** Map a symbol or header the build missed to the blocker category it belongs to. */
export function symbolCategory(/** @type {string} */ name) {
  if (PROCESS_SYMBOLS.test(name)) return 'processes'
  if (TERMIOS_SYMBOLS.test(name)) return 'termios'
  if (NETWORK_SYMBOLS.test(name)) return 'network'
  if (THREAD_SYMBOLS.test(name)) return 'threads'
  return 'posix-gap'
}

/**
 * Why a `nix build` of an autoport output failed, from its error output.
 * @param {unknown} text
 * @param {string | null} [attr]
 * @returns {BuildFailure}
 */
export function buildFailure(text, attr = null) {
  const s = String(text)
  const dep = [...s.matchAll(/builder for '\/nix\/store\/[0-9a-z]{32}-([^']+?)\.drv' failed/gu)].map(m => m[1])
    .find(name => !name.startsWith('chronolog-autoport-'))
  const pkg = dep?.replace(/-static-wasm32-unknown-wasip1|-static-riscv64-unknown-linux-musl|-riscv64-unknown-linux-musl/u, '') ?? null
  const base = { dependency: pkg && attr && !pkg.startsWith(attr + '-') ? pkg : null }
  let m
  if ((m = /AUTOPORT_NO_EXECUTABLES (\[.*\])/u.exec(s))) {
    /** @type {{ name: string, reason: string }[]} default.nix prints its `dropped` */
    const dropped = JSON.parse(m[1])
    const scripts = dropped.filter(d => d.reason === 'script')
    return { ...base, kind: scripts.length && scripts.length === dropped.length ? 'script-only' : 'no-executables', category: scripts.length ? 'script-only' : 'no-executables', detail: dropped.map(d => `${d.name}: ${d.reason}`).join('; ').slice(0, 300) }
  }
  if (/error: timed out/u.test(s)) return { ...base, kind: 'timeout', category: 'timeout', detail: 'build exceeded the time limit' }
  if ((m = /platform lacks an? (\w+) function/u.exec(s))) return { ...base, kind: 'gnulib-missing', category: symbolCategory(m[1]), detail: m[1] }
  if ((m = /Please port gnulib (\S+)/u.exec(s))) return { ...base, kind: 'gnulib-port', category: 'posix-gap', detail: m[1] }
  if ((m = /No termio\/termios\/sgtty found|termios\.h' file not found/u.exec(s))) return { ...base, kind: 'missing-header', category: 'termios', detail: m[0] }
  if ((m = /fatal error: '([^']+)' file not found/u.exec(s))) return { ...base, kind: 'missing-header', category: symbolCategory(m[1]), detail: m[1] }
  if ((m = /(?:undeclared identifier|undeclared function|undeclared library function) '(\w+)'/u.exec(s))) return { ...base, kind: 'undeclared', category: symbolCategory(m[1]), detail: m[1] }
  if ((m = /undefined symbol: (\w+)/u.exec(s))) return { ...base, kind: 'link', category: symbolCategory(m[1]), detail: m[1] }
  if ((m = /incomplete (?:definition of )?type '(struct \w+)'/u.exec(s))) return { ...base, kind: 'incomplete-type', category: symbolCategory(m[1]), detail: m[1] }
  if ((m = /configure: error: ([^\n]+)/u.exec(s))) return { ...base, kind: 'configure', category: /wait\.h|fork/u.test(m[1]) ? 'processes' : 'configure', detail: m[1].slice(0, 200) }
  if (/Exec format error/u.test(s)) return { ...base, kind: 'runs-host-programs', category: 'build-system', detail: 'the build executes programs it compiled for the target' }
  if ((m = /(cargo|rustc|go build|ghc)[^\n]*error/u.exec(s))) return { ...base, kind: 'toolchain', category: m[1], detail: m[0].slice(0, 200) }
  if (/Refusing to evaluate|is marked as broken|not supported on|unsupported/u.test(s)) return { ...base, kind: 'eval', category: 'eval', detail: nixErrorLine(s) }
  if ((m = /error: ([^\n]+)/u.exec(s))) return { ...base, kind: 'compile', category: 'other', detail: m[1].slice(0, 200) }
  return { ...base, kind: 'unknown', category: 'other', detail: nixErrorLine(s) }
}

/** Extract the failing derivation path mentioned in a `nix build` error, if any. */
export function failedDrvPath(/** @type {unknown} */ text) {
  const s = String(text)
  const logHint = /nix log\s+(\/nix\/store\/[0-9a-z]{32}-[^\s'"]+\.drv)/u.exec(s)
  if (logHint) return logHint[1]
  const matches = [...s.matchAll(/builder for '(\/nix\/store\/[0-9a-z]{32}-[^']+?\.drv)' failed/gu)]
  return matches.map(m => m[1]).find(p => !p.includes('chronolog-autoport-')) ?? matches[0]?.[1] ?? null
}

/**
 * `nix build` an autoport output; `rebuild` repeats the build and fails if the bytes differ.
 * @param {string} attr
 * @param {string} target
 * @returns {Promise<Build>}
 */
export async function build(attr, target, /** @type {{ flake?: string, cwd?: string, timeoutMs?: number, rebuild?: boolean }} */ { flake = '.', cwd, timeoutMs = 1_800_000, rebuild = false } = {}) {
  assertAttr(attr)
  const t0 = performance.now()
  const installable = `${flake}#autoport.${target}.${attr}`
  const res = await nix(['build', '--no-link', '--json', ...(rebuild ? ['--rebuild'] : []), installable], { cwd, timeoutMs })
  const durationMs = Math.round(performance.now() - t0)
  if (!res.ok) {
    let detailText = res.stderr
    /** @type {BuildFailure} */
    let failure = rebuild && /may not be deterministic|not reproducible/u.test(detailText)
      ? { kind: 'not-reproducible', category: 'reproducibility', detail: nixErrorLine(detailText) }
      : buildFailure(detailText, attr)
    // When Nix suppresses the build output behind "For full logs, run 'nix log ...'", fetch
    // the log tail so the failure category and compiler error line are transparent.
    if (failure.category === 'other' && !rebuild) {
      const drv = failedDrvPath(detailText)
      if (drv) {
        const logRes = await nix(['log', drv], { cwd, timeoutMs: 15_000 })
        if (logRes.ok && logRes.stdout) {
          const tail = logRes.stdout.slice(-131072)
          failure = buildFailure(`${detailText}\n${tail}`, attr)
        }
      }
    }
    return { ok: false, installable, durationMs, failure }
  }
  const [{ drvPath, outputs }] = JSON.parse(res.stdout)
  const info = await nix(['path-info', '--json', outputs.out], { cwd })
  const parsed = info.ok ? JSON.parse(info.stdout) : null
  const narHash = Array.isArray(parsed) ? parsed[0]?.narHash : parsed?.[outputs.out]?.narHash
  return { ok: true, installable, durationMs, drvPath, outPath: outputs.out, narHash: narHash ?? null }
}

/** @returns {Record<string, Uint8Array>} */
function filesUnder(/** @type {string} */ dir, prefix = '') {
  /** @type {Record<string, Uint8Array>} */
  const out = {}
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    const st = statSync(path)
    if (st.isDirectory()) Object.assign(out, filesUnder(path, `${prefix}${name}/`))
    else out[prefix + name] = new Uint8Array(readFileSync(path))
  }
  return out
}

/**
 * Check a converted output directory: bin/ holds only executables of the target's format, each
 * within the size cap, matching its recorded digest, and admitted by the runtime (WASI: imports
 * and exports, then the kernel's own instrumentation with the module's exception profile; rv64:
 * a static RISC-V ELF).
 * @param {string} dir
 * @returns {Validation}
 */
export function validateOutput(dir, { limits = LIMITS } = {}) {
  /** @type {string[]} */
  const errors = []
  const manifestPath = join(dir, 'autoport.json')
  if (!existsSync(manifestPath)) return { ok: false, errors: ['AUTOPORT_MANIFEST_MISSING'], binaries: [] }
  /** @type {OutputManifest} */
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const want = formatOf(manifest.target)
  const posix = manifest.target === 'wasi-posix'
  if (!want) errors.push(`AUTOPORT_TARGET_INVALID:${manifest.target}`)
  const recorded = new Map(manifest.binaries.filter(b => b.file).map(b => [/** @type {string} filtered */ (b.file), b]))
  const binDir = join(dir, 'bin')
  const names = existsSync(binDir) ? readdirSync(binDir).sort() : []
  /** @type {BinaryCheck[]} */
  const binaries = []
  let total = 0
  for (const name of names) {
    const file = `bin/${name}`
    const bytes = new Uint8Array(readFileSync(join(dir, file)))
    total += bytes.length
    /** @type {BinaryCheck} */
    const b = { name, bytes: bytes.length, errors: [] }
    const kind = fileKind(bytes)
    if (kind !== want) b.errors.push(kind === 'script' ? 'BIN_SCRIPT' : `BIN_NOT_${(want ?? 'executable').toUpperCase()}`)
    if (bytes.length > limits.binaryBytes) b.errors.push('BIN_TOO_LARGE')
    const entry = recorded.get(file)
    if (!entry) b.errors.push('BIN_NOT_RECORDED')
    else if (entry.sha256 !== sha256(bytes)) b.errors.push('BIN_DIGEST_MISMATCH')
    if (!b.errors.length && want === 'wasm') {
      const usesExceptions = usesWasmExceptions(bytes)
      if (usesExceptions !== (entry?.exceptions === 'wasm-eh-v1')) b.errors.push('BIN_EXCEPTIONS_MISMATCH')
      try { validateWasiAbi(bytes, posix ? POSIX_IMPORTS : []) } catch (error) { b.errors.push(`ABI:${/** @type {Error} */ (error).message}`) }
      // Checked as it runs: a program with exceptions is lowered to plain Wasm first (wasi-proc-v3)
      try {
        instrumentWasmModule(usesExceptions ? lowerWasmExceptions(bytes) : bytes, { allowWasiImports: true, allowProcImports: posix, memoryMaxBytes: limits.memoryBytes })
      } catch (e) {
        const error = /** @type {{ message?: string, code?: string }} */ (e)
        b.errors.push(`ADMISSION:${error.message ?? error.code}`)
      }
      b.exceptions = usesExceptions ? 'wasm-eh-v1' : null
    }
    if (!b.errors.length && want === 'elf') {
      const info = elfInfo(bytes)
      if (info.machine !== 243) b.errors.push(`ELF_MACHINE:${info.machine}`)
      if (!info.static) b.errors.push(`ELF_NOT_STATIC:${info.reason}`)
    }
    binaries.push(b)
  }
  for (const file of recorded.keys()) if (!names.includes(file.slice(4))) errors.push(`BIN_MISSING:${file}`)
  const dataBytes = manifest.data?.bytes ?? 0
  if (total + dataBytes > limits.packageBytes) errors.push('PACKAGE_TOO_LARGE')
  if (!binaries.length) errors.push('NO_EXECUTABLES')
  const ok = !errors.length && binaries.every(b => !b.errors.length)
  return { ok, errors, binaries, manifest }
}

/** Data files as a `lib/` tree (`share/...` keys), or null. */
export function dataFiles(/** @type {string} */ dir) {
  return existsSync(join(dir, 'share')) ? filesUnder(join(dir, 'share'), 'share/') : null
}

/**
 * Store a validated output in `cas`. WASI: one `chronolog-pkg/v1` per command (aliases share the
 * module blob), all with the same `libRoot`. rv64: one `chronolog-tree/v1` per command holding
 * `bin/<command>` and `lib/...`. Returns the manifest that a registry `drvRef` points at.
 * @param {Cas} cas
 * @param {string} dir
 * @param {{ build?: Pick<Built, 'drvPath' | 'outPath' | 'narHash'> | null, validation?: Validation | null, smoke?: SmokeSummary | null }} [made]
 * @returns {Promise<ConvertedPackage>}
 */
export async function packageOutput(cas, dir, { build: built = null, validation = null, smoke = null } = {}) {
  /** @type {OutputManifest} */
  const manifest = JSON.parse(readFileSync(join(dir, 'autoport.json'), 'utf8'))
  const runtime = RUNTIME_BY_TARGET[/** @type {keyof typeof RUNTIME_BY_TARGET} a validated target */ (manifest.target)]
  const data = dataFiles(dir)
  // an alias names a converted entry, which has its file (postprocess.mjs)
  const programOf = (/** @type {OutputBinary} */ b) => /** @type {OutputBinary & { file: string, sha256: string, bytes: number }} */ (
    b.aliasOf ? manifest.binaries.find(x => x.name === b.aliasOf) : b)
  const read = (/** @type {string} */ file) => new Uint8Array(readFileSync(join(dir, file)))
  /** @type {Record<string, string>} */
  let refs = {}
  /** @type {string | null} */
  let libRoot = null
  if (formatOf(manifest.target) === 'wasm') {
    const stored = await putConvertedPackage(cas, { attr: manifest.attr, pname: manifest.pname, version: manifest.version,
      data: Object.keys(data ?? {}).sort(), commands: manifest.binaries }, path => data?.[path] ?? read(path))
    refs = stored.commands
    libRoot = stored.libRoot
  } else {
    for (const b of manifest.binaries) {
      /** @type {Record<string, Uint8Array>} */
      const files = { [`bin/${b.name}`]: read(programOf(b).file) }
      for (const [path, content] of Object.entries(data ?? {})) files[`lib/${path}`] = content
      refs[b.name] = (await putTreeDag(cas, files, 'public')).ref
    }
  }
  /** @type {PackagedCommand[]} */
  const commands = manifest.binaries.map(b => {
    const { file, sha256: digest, bytes, exceptions } = programOf(b)
    const imports = formatOf(manifest.target) === 'wasm' ? extensionImports(/** @type {Uint8Array<ArrayBuffer>} never shared memory */ (read(file))) : []
    return { name: b.name, pkgRef: refs[b.name], sha256: digest, bytes, exceptions: exceptions ?? null, ...(b.aliasOf ? { aliasOf: b.aliasOf } : {}), ...(b.limits ? { limits: b.limits } : {}), ...(imports.length ? { imports } : {}) }
  })
  const description = `${manifest.pname} ${manifest.version} (nixpkgs ${manifest.attr})`
  /** @type {PackageManifest} */
  const pkg = {
    format: PACKAGE_FORMAT,
    name: manifest.primary,
    attr: manifest.attr,
    target: manifest.target,
    runtime,
    pname: manifest.pname,
    version: manifest.version,
    description,
    recipe: { format: 'chronolog-autoport-recipe/v1', nixpkgsRev: manifest.nixpkgsRev, attr: manifest.attr,
      target: manifest.target, overlaySha256: manifest.overlaySha256, drvPath: built?.drvPath ?? null },
    output: { storePath: built?.outPath ?? null, narHash: built?.narHash ?? null },
    commands,
    libRoot,
    data: manifest.data,
    compatStubs: [...new Set(manifest.binaries.flatMap(b => b.compatStubs ?? []))].sort(),
    dropped: manifest.dropped,
    storePaths: manifest.storePaths,
    validation: validation ? { ok: validation.ok, errors: validation.errors, binaries: validation.binaries } : null,
    smoke,
  }
  const doc = new TextEncoder().encode(JSON.stringify(pkg))
  const ref = casRef((await putBlobDag(cas, doc, 'public')).hash)
  return { ...pkg, ref }
}
