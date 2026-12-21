// SPDX-License-Identifier: MIT
// `convert`: build `autoport.<target>.<attr>`, validate what came out, smoke-run it, and package it
// into a CAS with a manifest naming the recipe (nixpkgs revision, attribute, overlay hash) and the
// output digest.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { instrumentWasmModule, lowerWasmExceptions, casRef, putBlobDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { validateWasiAbi } from '../../scripts/validate-wasi-abi.mjs'
import { putWasiToolPackage } from '../wasm-os/src/registry.mjs'
import { elfInfo, fileKind, wasmSections } from './postprocess.mjs'
import { nix, nixErrorLine } from './check.mjs'

export const PACKAGE_FORMAT = 'chronolog-autoport-package/v1'
export const RUNTIME_BY_TARGET = Object.freeze({ wasi: 'wasi-proc-v3', 'wasi-posix': 'wasi-proc-v3', rv64: 'linux-rv64-static' })
/** Executable format of a target's outputs. */
export const formatOf = target => target === 'rv64' ? 'elf' : target === 'wasi' || target === 'wasi-posix' ? 'wasm' : null
/** The wasi_ext imports libchronolog-posix may pull in (packages/wasi-posix/CONTRACT.md). */
export const POSIX_IMPORTS = Object.freeze(['pipe', 'dup2', 'posix_spawn', 'waitpid', 'proc_ids', 'fd_stat', 'path_stat', 'sig_next', 'tty_get', 'tty_set']
  .map(name => `wasi_ext.${name}`))
export const LIMITS = Object.freeze({ binaryBytes: 16 * 1024 * 1024, packageBytes: 48 * 1024 * 1024, memoryBytes: 64 * 1024 * 1024 })
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

const PROCESS_SYMBOLS = /^(?:v?fork|exec[lv]p?e?|posix_spawnp?|popen|pclose|system|wait|waitpid|wait3|wait4|W[A-Z]+|pipe2?|dup2?|dup3|kill|killpg|setsid|setpgid|getppid|sys\/wait\.h)$/u
const TERMIOS_SYMBOLS = /^(?:tc[gs]etattr|cfmakeraw|cfset[io]speed|cfget[io]speed|ttyname|openpty|forkpty|termios\.h|sys\/ioctl\.h|TIOC\w+|struct termios)$/u
const NETWORK_SYMBOLS = /^(?:socket|connect|bind|listen|accept|getaddrinfo|freeaddrinfo|gethostbyname|getservbyname|netdb\.h|netinet\/\S+|arpa\/inet\.h|sys\/socket\.h|inet_\w+)$/u
const THREAD_SYMBOLS = /^(?:pthread_\w+|pthread\.h)$/u

/** Map a symbol or header the build missed to the blocker category it belongs to. */
export function symbolCategory(name) {
  if (PROCESS_SYMBOLS.test(name)) return 'processes'
  if (TERMIOS_SYMBOLS.test(name)) return 'termios'
  if (NETWORK_SYMBOLS.test(name)) return 'network'
  if (THREAD_SYMBOLS.test(name)) return 'threads'
  return 'posix-gap'
}

/** Why a `nix build` of an autoport output failed, from its error output. */
export function buildFailure(text, attr = null) {
  const s = String(text)
  const dep = [...s.matchAll(/builder for '\/nix\/store\/[0-9a-z]{32}-([^']+?)\.drv' failed/gu)].map(m => m[1])
    .find(name => !name.startsWith('chronolog-autoport-'))
  const pkg = dep?.replace(/-static-wasm32-unknown-wasip1|-static-riscv64-unknown-linux-musl|-riscv64-unknown-linux-musl/u, '') ?? null
  const base = { dependency: pkg && attr && !pkg.startsWith(attr + '-') ? pkg : null }
  let m
  if ((m = /AUTOPORT_NO_EXECUTABLES (\[.*\])/u.exec(s))) {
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
export function failedDrvPath(text) {
  const s = String(text)
  const logHint = /nix log\s+(\/nix\/store\/[0-9a-z]{32}-[^\s'"]+\.drv)/u.exec(s)
  if (logHint) return logHint[1]
  const matches = [...s.matchAll(/builder for '(\/nix\/store\/[0-9a-z]{32}-[^']+?\.drv)' failed/gu)]
  return matches.map(m => m[1]).find(p => !p.includes('chronolog-autoport-')) ?? matches[0]?.[1] ?? null
}

/** `nix build` an autoport output; `rebuild` repeats the build and fails if the bytes differ. */
export async function build(attr, target, /** @type {{ flake?: string, cwd?: any, timeoutMs?: number, rebuild?: boolean }} */ { flake = '.', cwd, timeoutMs = 1_800_000, rebuild = false } = {}) {
  const t0 = performance.now()
  const installable = `${flake}#autoport.${target}.${attr}`
  const res = await nix(['build', '--no-link', '--json', ...(rebuild ? ['--rebuild'] : []), installable], { cwd, timeoutMs })
  const durationMs = Math.round(performance.now() - t0)
  if (!res.ok) {
    let detailText = res.stderr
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
function filesUnder(dir, prefix = '') {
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
 */
export function validateOutput(dir, { limits = LIMITS } = {}) {
  const errors = []
  const manifestPath = join(dir, 'autoport.json')
  if (!existsSync(manifestPath)) return { ok: false, errors: ['AUTOPORT_MANIFEST_MISSING'], binaries: [] }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const want = formatOf(manifest.target)
  const posix = manifest.target === 'wasi-posix'
  if (!want) errors.push(`AUTOPORT_TARGET_INVALID:${manifest.target}`)
  const recorded = new Map(manifest.binaries.filter(b => b.file).map(b => [b.file, b]))
  const binDir = join(dir, 'bin')
  const names = existsSync(binDir) ? readdirSync(binDir).sort() : []
  const binaries = []
  let total = 0
  for (const name of names) {
    const file = `bin/${name}`
    const bytes = new Uint8Array(readFileSync(join(dir, file)))
    total += bytes.length
    const b = { name, bytes: bytes.length, errors: [] }
    const kind = fileKind(bytes)
    if (kind !== want) b.errors.push(kind === 'script' ? 'BIN_SCRIPT' : `BIN_NOT_${(want ?? 'executable').toUpperCase()}`)
    if (bytes.length > limits.binaryBytes) b.errors.push('BIN_TOO_LARGE')
    const entry = recorded.get(file)
    if (!entry) b.errors.push('BIN_NOT_RECORDED')
    else if (entry.sha256 !== sha256(bytes)) b.errors.push('BIN_DIGEST_MISMATCH')
    if (!b.errors.length && want === 'wasm') {
      const usesExceptions = wasmSections(bytes).usesExceptions
      if (usesExceptions !== (entry.exceptions === 'wasm-eh-v1')) b.errors.push('BIN_EXCEPTIONS_MISMATCH')
      try { validateWasiAbi(bytes, posix ? POSIX_IMPORTS : []) } catch (error) { b.errors.push(`ABI:${error.message}`) }
      // Checked as it runs: a program with exceptions is lowered to plain Wasm first (wasi-proc-v3)
      try {
        instrumentWasmModule(usesExceptions ? lowerWasmExceptions(bytes) : bytes, { allowWasiImports: true, allowProcImports: posix, memoryMaxBytes: limits.memoryBytes })
      } catch (error) { b.errors.push(`ADMISSION:${error.message ?? error.code}`) }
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
export function dataFiles(dir) {
  return existsSync(join(dir, 'share')) ? filesUnder(join(dir, 'share'), 'share/') : null
}

/**
 * Store a validated output in `cas`. WASI: one `chronolog-pkg/v1` per command (aliases share the
 * module blob), all with the same `libRoot`. rv64: one `chronolog-tree/v1` per command holding
 * `bin/<command>` and `lib/...`. Returns the manifest that a registry `drvRef` points at.
 */
export async function packageOutput(cas, dir, { build: built = null, validation = null, smoke = null } = {}) {
  const manifest = JSON.parse(readFileSync(join(dir, 'autoport.json'), 'utf8'))
  const runtime = RUNTIME_BY_TARGET[manifest.target]
  const data = dataFiles(dir)
  const libRoot = data && formatOf(manifest.target) === 'wasm' ? (await putTreeDag(cas, data, 'public')).ref : null
  const blobs = new Map()
  const commands = []
  const description = `${manifest.pname} ${manifest.version} from nixpkgs (${manifest.attr}), converted for ${runtime}`
  for (const b of manifest.binaries) {
    const source = b.aliasOf ? manifest.binaries.find(x => x.name === b.aliasOf) : b
    const bytes = new Uint8Array(readFileSync(join(dir, source.file)))
    let pkgRef
    if (formatOf(manifest.target) === 'wasm') {
      if (!blobs.has(source.name)) blobs.set(source.name, casRef((await putBlobDag(cas, bytes, 'public')).hash))
      pkgRef = (await putWasiToolPackage(cas, { name: b.name, version: manifest.version, wasmRef: blobs.get(source.name),
        binName: b.name, libRoot, description })).ref
    } else {
      /** @type {Record<string, Uint8Array>} */
      const files = { [`bin/${b.name}`]: bytes }
      for (const [path, content] of Object.entries(data ?? {})) files[`lib/${path}`] = content
      pkgRef = (await putTreeDag(cas, files, 'public')).ref
    }
    commands.push({ name: b.name, pkgRef, sha256: source.sha256, bytes: source.bytes, exceptions: source.exceptions ?? null,
      ...(b.aliasOf ? { aliasOf: b.aliasOf } : {}) })
  }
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

/** The relative files of an output, for copying it into the repository's artifacts. */
export function outputFiles(dir) {
  return Object.keys(filesUnder(dir)).map(p => relative('', p))
}
