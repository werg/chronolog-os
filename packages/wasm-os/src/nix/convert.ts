// SPDX-License-Identifier: MIT
// `convert`: build `autoport.<target>.<attr>`, validate what came out, smoke-run it, and package it
// into a CAS with a manifest naming the recipe (nixpkgs revision, attribute, overlay hash) and the
// output digest.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { casRef, putBlobDag, putTreeDag } from '@chronolog/peer-session/kernel'
import { putConvertedPackage } from '../preinstalled.ts'
import { admitWasmProgram } from '../wasm-admit.ts'
import { extensionImports } from '../wasi-ext.ts'
import { elfInfo, fileKind } from './binary.ts'
import { assertAttr, nix, nixErrorLine } from './nix.ts'
import type { Cas } from '../shapes.ts'
import type { OutputBinary, OutputManifest } from './binary.ts'
import type { SmokeSummary } from './smoke.ts'

/** `dependency`: the package that failed, when not the one asked for */
export type BuildFailure = { kind: string, category: string, detail: string, dependency?: string | null }
/** the absent members let the loose check read either */
export type Build = { ok: false, installable: string, durationMs: number, failure: BuildFailure, drvPath?: undefined, outPath?: undefined, narHash?: undefined }
   | { ok: true, installable: string, durationMs: number, failure?: undefined, drvPath: string, outPath: string, narHash: string | null }
export type Built = Extract<Build, { ok: true }>
export type BinaryCheck = { name: string, bytes: number, errors: string[] }
export type Validation = { ok: boolean, errors: string[], binaries: BinaryCheck[], manifest?: OutputManifest }
/** `imports`: what it needs beyond WASI Preview 1 */
export type PackagedCommand = { name: string, pkgRef: string, sha256: string, bytes: number, aliasOf?: string, limits?: import('../shapes.ts').ProgramLimits, imports?: string[] }
/** The package manifest a registry release's `drvRef` names, as stored. */
export interface PackageManifest {
  format: string // `PACKAGE_FORMAT`
  name: string | null // its primary command
  attr: string
  target: string
  runtime: string
  pname: string
  version: string
  description: string
  recipe: { format: string, nixpkgsRev: string, attr: string, target: string, overlaySha256: string, drvPath: string | null }
  output: { storePath: string | null, narHash: string | null }
  commands: PackagedCommand[]
  libRoot: string | null
  data: OutputManifest['data']
  compatStubs: string[]
  dropped: OutputManifest['dropped']
  storePaths: OutputManifest['storePaths']
  validation: { ok: boolean, errors: string[], binaries: BinaryCheck[] } | null
  smoke: SmokeSummary | null
}
/** a manifest and where `packageOutput` stored it */
export type ConvertedPackage = PackageManifest & { ref: string }

export const PACKAGE_FORMAT = 'chronolog-autoport-package/v1'
export const RUNTIME_BY_TARGET = Object.freeze({ wasi: 'wasi-proc-v3', 'wasi-posix': 'wasi-proc-v3', rv64: 'linux-rv64-static' })
/** Executable format of a target's outputs. */
export const formatOf = (target: string) => target === 'rv64' ? 'elf' : target === 'wasi' || target === 'wasi-posix' ? 'wasm' : null
export const LIMITS = Object.freeze({ binaryBytes: 16 * 1024 * 1024, packageBytes: 48 * 1024 * 1024, memoryBytes: 64 * 1024 * 1024 })
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

const PROCESS_SYMBOLS = /^(?:v?fork|exec[lv]p?e?|posix_spawnp?|popen|pclose|system|wait|waitpid|wait3|wait4|W[A-Z]+|pipe2?|dup2?|dup3|kill|killpg|setsid|setpgid|getppid|sys\/wait\.h)$/u
const TERMIOS_SYMBOLS = /^(?:tc[gs]etattr|cfmakeraw|cfset[io]speed|cfget[io]speed|ttyname|openpty|forkpty|termios\.h|sys\/ioctl\.h|TIOC\w+|struct termios)$/u
const NETWORK_SYMBOLS = /^(?:socket|connect|bind|listen|accept|getaddrinfo|freeaddrinfo|gethostbyname|getservbyname|netdb\.h|netinet\/\S+|arpa\/inet\.h|sys\/socket\.h|inet_\w+)$/u
const THREAD_SYMBOLS = /^(?:pthread_\w+|pthread\.h)$/u

/** Map a symbol or header the build missed to the blocker category it belongs to. */
export function symbolCategory(name: string) {
  if (PROCESS_SYMBOLS.test(name)) return 'processes'
  if (TERMIOS_SYMBOLS.test(name)) return 'termios'
  if (NETWORK_SYMBOLS.test(name)) return 'network'
  if (THREAD_SYMBOLS.test(name)) return 'threads'
  return 'posix-gap'
}

/** Why a `nix build` of an autoport output failed, from its error output. */
export function buildFailure(text: unknown, attr: string | null = null): BuildFailure {
  const s = String(text)
  const dep = [...s.matchAll(/builder for '\/nix\/store\/[0-9a-z]{32}-([^']+?)\.drv' failed/gu)].map(m => m[1])
    .find((name): name is string => name !== undefined && !name.startsWith('chronolog-autoport-'))
  const pkg = dep?.replace(/-static-wasm32-unknown-wasip1|-static-riscv64-unknown-linux-musl|-riscv64-unknown-linux-musl/u, '') ?? null
  const base = { dependency: pkg && attr && !pkg.startsWith(attr + '-') ? pkg : null }
  let m
  if ((m = /AUTOPORT_NO_EXECUTABLES (\[.*\])/u.exec(s)) && m[1] !== undefined) {
    const dropped: { name: string, reason: string }[] = JSON.parse(m[1])
    const scripts = dropped.filter(d => d.reason === 'script')
    return { ...base, kind: scripts.length && scripts.length === dropped.length ? 'script-only' : 'no-executables', category: scripts.length ? 'script-only' : 'no-executables', detail: dropped.map(d => `${d.name}: ${d.reason}`).join('; ').slice(0, 300) }
  }
  if (/error: timed out/u.test(s)) return { ...base, kind: 'timeout', category: 'timeout', detail: 'build exceeded the time limit' }
  if ((m = /platform lacks an? (\w+) function/u.exec(s)) && m[1] !== undefined) return { ...base, kind: 'gnulib-missing', category: symbolCategory(m[1]), detail: m[1] }
  if ((m = /Please port gnulib (\S+)/u.exec(s)) && m[1] !== undefined) return { ...base, kind: 'gnulib-port', category: 'posix-gap', detail: m[1] }
  if ((m = /No termio\/termios\/sgtty found|termios\.h' file not found/u.exec(s))) return { ...base, kind: 'missing-header', category: 'termios', detail: m[0] }
  if ((m = /fatal error: '([^']+)' file not found/u.exec(s)) && m[1] !== undefined) return { ...base, kind: 'missing-header', category: symbolCategory(m[1]), detail: m[1] }
  if ((m = /(?:undeclared identifier|undeclared function|undeclared library function) '(\w+)'/u.exec(s)) && m[1] !== undefined) return { ...base, kind: 'undeclared', category: symbolCategory(m[1]), detail: m[1] }
  if ((m = /undefined symbol: (\w+)/u.exec(s)) && m[1] !== undefined) return { ...base, kind: 'link', category: symbolCategory(m[1]), detail: m[1] }
  if ((m = /incomplete (?:definition of )?type '(struct \w+)'/u.exec(s)) && m[1] !== undefined) return { ...base, kind: 'incomplete-type', category: symbolCategory(m[1]), detail: m[1] }
  if ((m = /configure: error: ([^\n]+)/u.exec(s)) && m[1] !== undefined) return { ...base, kind: 'configure', category: /wait\.h|fork/u.test(m[1]) ? 'processes' : 'configure', detail: m[1].slice(0, 200) }
  if (/Exec format error/u.test(s)) return { ...base, kind: 'runs-host-programs', category: 'build-system', detail: 'the build executes programs it compiled for the target' }
  if ((m = /(cargo|rustc|go build|ghc)[^\n]*error/u.exec(s)) && m[1] !== undefined) return { ...base, kind: 'toolchain', category: m[1], detail: m[0].slice(0, 200) }
  if (/Refusing to evaluate|is marked as broken|not supported on|unsupported/u.test(s)) return { ...base, kind: 'eval', category: 'eval', detail: nixErrorLine(s) }
  if ((m = /error: ([^\n]+)/u.exec(s)) && m[1] !== undefined) return { ...base, kind: 'compile', category: 'other', detail: m[1].slice(0, 200) }
  return { ...base, kind: 'unknown', category: 'other', detail: nixErrorLine(s) }
}

/** Extract the failing derivation path mentioned in a `nix build` error, if any. */
export function failedDrvPath(text: unknown) {
  const s = String(text)
  const logHint = /nix log\s+(\/nix\/store\/[0-9a-z]{32}-[^\s'"]+\.drv)/u.exec(s)
  if (logHint) return logHint[1]
  const matches = [...s.matchAll(/builder for '(\/nix\/store\/[0-9a-z]{32}-[^']+?\.drv)' failed/gu)]
  return matches.map(m => m[1]).find((p): p is string => p !== undefined && !p.includes('chronolog-autoport-')) ?? matches[0]?.[1] ?? null
}

/** `nix build` an autoport output; `rebuild` repeats the build and fails if the bytes differ. */
export async function build(attr: string, target: string, { flake = '.', cwd, timeoutMs = 1_800_000, rebuild = false }: { flake?: string, cwd?: string, timeoutMs?: number, rebuild?: boolean } = {}): Promise<Build> {
  assertAttr(attr)
  const t0 = performance.now()
  const installable = `${flake}#autoport.${target}.${attr}`
  const res = await nix(['build', '--no-link', '--json', ...(rebuild ? ['--rebuild'] : []), installable], { cwd, timeoutMs })
  const durationMs = Math.round(performance.now() - t0)
  if (!res.ok) {
    let detailText = res.stderr
    let failure: BuildFailure = rebuild && /may not be deterministic|not reproducible/u.test(detailText)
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

function filesUnder(dir: string, prefix = ''): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {}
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
export function validateOutput(dir: string, { limits = LIMITS } = {}): Validation {
  const errors: string[] = []
  const manifestPath = join(dir, 'autoport.json')
  if (!existsSync(manifestPath)) return { ok: false, errors: ['AUTOPORT_MANIFEST_MISSING'], binaries: [] }
  const manifest: OutputManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const want = formatOf(manifest.target)
  const posix = manifest.target === 'wasi-posix'
  if (!want) errors.push(`AUTOPORT_TARGET_INVALID:${manifest.target}`)
  const recorded = new Map(manifest.binaries.filter(b => b.file).map(b => [(b.file as string), b]))
  const binDir = join(dir, 'bin')
  const names = existsSync(binDir) ? readdirSync(binDir).sort() : []
  const binaries: BinaryCheck[] = []
  let total = 0
  for (const name of names) {
    const file = `bin/${name}`
    const bytes = new Uint8Array(readFileSync(join(dir, file)))
    total += bytes.length
    const b: BinaryCheck = { name, bytes: bytes.length, errors: [] }
    const kind = fileKind(bytes)
    if (kind !== want) b.errors.push(kind === 'script' ? 'BIN_SCRIPT' : `BIN_NOT_${(want ?? 'executable').toUpperCase()}`)
    if (bytes.length > limits.binaryBytes) b.errors.push('BIN_TOO_LARGE')
    const entry = recorded.get(file)
    if (!entry) b.errors.push('BIN_NOT_RECORDED')
    else if (entry.sha256 !== sha256(bytes)) b.errors.push('BIN_DIGEST_MISMATCH')
    if (!b.errors.length && want === 'wasm') {
      try {
        admitWasmProgram(bytes, {
          profile: posix ? 'posix' : 'wasi',
          limits: { maxMemoryBytes: limits.memoryBytes },
          instrument: true,
        })
      } catch (e) {
        const error = (e as { message?: string, code?: string })
        const prefix = error.code === 'WASM_ADMIT_ABI_INVALID' ? 'ABI' : 'ADMISSION'
        b.errors.push(`${prefix}:${error.message ?? error.code}`)
      }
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
export function dataFiles(dir: string) {
  return existsSync(join(dir, 'share')) ? filesUnder(join(dir, 'share'), 'share/') : null
}

/**
 * Store a validated output in `cas`. WASI: one `chronolog-pkg/v1` per command (aliases share the
 * module blob), all with the same `libRoot`. rv64: one `chronolog-tree/v1` per command holding
 * `bin/<command>` and `lib/...`. Returns the manifest that a registry `drvRef` points at.
 */
export async function packageOutput(cas: Cas, dir: string, { build: built = null, validation = null, smoke = null }: { build?: Pick<Built, 'drvPath' | 'outPath' | 'narHash'> | null, validation?: Validation | null, smoke?: SmokeSummary | null } = {}): Promise<ConvertedPackage> {
  const manifest: OutputManifest = JSON.parse(readFileSync(join(dir, 'autoport.json'), 'utf8'))
  const runtime = RUNTIME_BY_TARGET[(manifest.target as keyof typeof RUNTIME_BY_TARGET)]
  const data = dataFiles(dir)
  // an alias names a converted entry, which has its file (postprocess.mjs)
  const programOf = (b: OutputBinary) => (
    (b.aliasOf ? manifest.binaries.find(x => x.name === b.aliasOf) : b) as OutputBinary & { file: string, sha256: string, bytes: number })
  const read = (file: string) => new Uint8Array(readFileSync(join(dir, file)))
  let refs: Record<string, string> = {}
  let libRoot: string | null = null
  if (formatOf(manifest.target) === 'wasm') {
    const stored = await putConvertedPackage(cas, { attr: manifest.attr, pname: manifest.pname, version: manifest.version,
      data: Object.keys(data ?? {}).sort(), commands: manifest.binaries }, path => data?.[path] ?? read(path))
    refs = stored.commands
    libRoot = stored.libRoot
  } else {
    for (const b of manifest.binaries) {
      const files: Record<string, Uint8Array> = { [`bin/${b.name}`]: read(programOf(b).file) }
      for (const [path, content] of Object.entries(data ?? {})) files[`lib/${path}`] = content
      refs[b.name] = (await putTreeDag(cas, files, 'public')).ref
    }
  }
  const commands: PackagedCommand[] = manifest.binaries.map(b => {
    const { file, sha256: digest, bytes } = programOf(b)
    const pkgRef = refs[b.name]
    if (pkgRef === undefined) throw new Error('AUTOPORT_COMMAND_REF_MISSING:' + b.name)
    const imports = formatOf(manifest.target) === 'wasm' ? extensionImports((read(file) as Uint8Array<ArrayBuffer>)) : []
    return { name: b.name, pkgRef, sha256: digest, bytes, ...(b.aliasOf ? { aliasOf: b.aliasOf } : {}), ...(b.limits ? { limits: b.limits } : {}), ...(imports.length ? { imports } : {}) }
  })
  const description = `${manifest.pname} ${manifest.version} (nixpkgs ${manifest.attr})`
  const pkg: PackageManifest = {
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
