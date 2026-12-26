// SPDX-License-Identifier: MIT
// `check`: decide, without building, whether and how a nixpkgs attribute converts.
//
// Inputs are eval-only facts (`autoport.info.<target>.<attr>`, see default.nix) and a scan of the
// package's own C/C++ sources. The verdict is a prediction; `convert` measures the real outcome.
import { execFile } from 'node:child_process'
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { ownedTempDir } from '../../scripts/owned-temp-dir.ts'
import { assertAttr, nix, nixErrorLine } from '../wasm-os/src/nix/nix.ts'

const run = promisify(execFile)
export const CHECK_FORMAT = 'chronolog-autoport-check/v1'
export const VERDICTS = Object.freeze(['wasi-A', 'wasi-posix', 'rv64-static', 'no'])

/** Guest-closure libraries whose purpose WASI Preview 1 lacks. */
export const BLOCKER_DEPS = Object.freeze({
  termios: ['ncurses', 'readline', 'libedit', 'slang', 'newt', 'libtermkey', 'unibilium', 'termcap'],
  'linux-only': ['systemd', 'libcap', 'acl', 'attr', 'libselinux', 'util-linux', 'util-linux-minimal', 'linux-pam',
    'audit', 'dbus', 'libseccomp', 'kmod', 'libusb', 'alsa-lib', 'wayland', 'libX11', 'libxcb', 'libdrm', 'mesa',
    'libpulseaudio', 'pipewire', 'eudev', 'libudev', 'lvm2', 'libnl'],
  threads: ['glib', 'libuv', 'boost', 'tbb', 'libevent', 'openmp', 'llvmPackages.openmp'],
  network: ['curl', 'openssl', 'gnutls', 'libssh2', 'c-ares', 'nghttp2', 'krb5', 'libpsl', 'openldap'],
})

/** Source patterns per capability, applied to C/C++/lex/yacc files outside tests and ports. */
export const SOURCE_PATTERNS = Object.freeze({
  processes: /\b(?:v?fork|execv[pe]?|execl[pe]?|posix_spawnp?|popen|system|waitpid|wait3|wait4|pipe2?|dup2?|kill|killpg|setsid|setpgid)\s*\(/gu,
  // Window-size ioctls are usually behind #ifdef TIOCGWINSZ and compile out; these do not.
  termios: /\b(?:tcgetattr|tcsetattr|cfmakeraw|cfsetospeed|openpty|forkpty)\s*\(/gu,
  network: /\b(?:socket|connect|bind|listen|accept|getaddrinfo|gethostbyname)\s*\(/gu,
  threads: /\bpthread_create\s*\(/gu,
  dlopen: /\bdlopen\s*\(/gu,
})
const SOURCE_EXTENSIONS = new Set(['.c', '.h', '.cc', '.cpp', '.cxx', '.hh', '.hpp', '.y', '.l', '.m'])
const SKIP_DIRS = /(?:^|\/)(?:tests?|autosetup|build-aux|tools?|testsuite|gnulib-tests|t|examples?|samples?|contrib|win32|windows|w32|vms|amiga|msdos|os2|djgpp|beos|haiku|macos|darwin|qnx|riscos|doc|docs|bench|benchmarks?|fuzz|third_party\/[^/]*test[^/]*)(?:\/|$)/u
// gnulib's process helpers exist in lib/ only when a module needs them; a call site in the program
// itself is what fails to link. Count gnulib replacement files separately.
// One subdirectory deep too: gnulib keeps glthread/ and malloc/ modules under lib/.
const GNULIB_FILE = /(?:^|\/)(?:lib|gl|gnulib|gnu)\/(?:[^/]+\/)?[^/]+\.[ch]$/u

export type Capability = keyof typeof SOURCE_PATTERNS
/** `files`: per capability, a few that use it */
export type SourceScan = { files: number, gnulibFiles: number, hits: Record<Capability, { count: number, files: string[] }> }

/** Count capability uses in an unpacked source tree. */
export function scanSourceTree(root: string, { maxFiles = 20000, maxBytes = 2 * 1024 * 1024 } = {}): SourceScan {
  const hits = (Object.fromEntries(Object.keys(SOURCE_PATTERNS).map(k => [k, { count: 0, files: ([] as string[]) }])) as SourceScan['hits'])
  let files = 0
  let gnulibFiles = 0
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (files >= maxFiles) return
      const path = join(dir, name)
      const rel = relative(root, path)
      let st
      try { st = statSync(path) } catch { continue }
      if (st.isDirectory()) { if (!SKIP_DIRS.test(rel)) walk(path); continue }
      if (!(SOURCE_EXTENSIONS.has(extname(name)) || /\.[ch]\.in$/u.test(name)) || st.size > maxBytes) continue
      files++
      const raw = readFileSync(path, 'latin1')
      if (GNULIB_FILE.test(rel) && raw.includes('Free Software Foundation')) { gnulibFiles++; continue }
      const text = raw.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, '')
      for (const [kind, re] of (Object.entries(SOURCE_PATTERNS) as [Capability, RegExp][])) {
        const n = text.match(re)?.length ?? 0
        if (n) {
          hits[kind].count += n
          if (hits[kind].files.length < 5) hits[kind].files.push(rel)
        }
      }
    }
  }
  walk(root)
  return { files, gnulibFiles, hits }
}

/** Unpack (or use) a source path and scan it. */
export async function scanSource(src: string, { timeoutMs = 120_000 } = {}) {
  let st
  try { st = statSync(src) } catch { return null }
  if (st.isDirectory()) return scanSourceTree(src)
  const dir = ownedTempDir('autoport-src-')
  try {
    if (src.endsWith('.zip')) {
      await run('unzip', ['-q', '-o', src, '-d', dir], { timeout: timeoutMs, maxBuffer: 1 << 24 })
      return scanSourceTree(dir)
    }
    await run('tar', ['-xf', src, '-C', dir, '--no-same-owner', '--no-same-permissions'], { timeout: timeoutMs, maxBuffer: 1 << 24 })
    return scanSourceTree(dir)
  } catch {
    return null
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// libchronolog-posix links these calls and fails them, so a program that can do without them converts.
const LIMITS = Object.freeze({
  threads: 'pthread_create fails with ENOTSUP: works if the program then does the work itself',
  network: 'there are no sockets (CONTRACT.md): works for what needs no connection',
})

const has = (list: readonly string[], names: readonly string[]) => names.filter(n => list.includes(n))

/**
 * Verdict from eval facts and a source scan. `posix`: a POSIX layer for processes and terminals is
 * linked into WASI builds (default.nix `posixHook`), which turns those blockers into needs.
 */
/** The eval facts of one target (default.nix `info`), or why it did not evaluate. */
export interface TargetFacts {
  error?: string // the rest is absent with it
  broken?: boolean
  available: boolean // `meta.platforms` includes the target
  go?: boolean
  rust?: boolean
  native: string[] // the build's native inputs
  closure: string[] // the guest closure's package names
  buildPlatformRuntime?: string[]
  pname?: string
  version?: string
  src?: string // the source's store path
}
export type Finding = { kind: string, detail: string }
/** `limits`: what converts but does not work in the result. */
export type WasiPrediction = { ok: boolean, blockers: Finding[], needs: Finding[], limits: Finding[], notes: string[] }
export type Rv64Prediction = { ok: boolean, blockers: Finding[], notes: string[] }
export interface Check {
  format: string // `CHECK_FORMAT`
  attr: string
  verdict: typeof VERDICTS[number]
  targets: { wasi: WasiPrediction, 'wasi-posix'?: WasiPrediction, rv64: Rv64Prediction }
  package: { pname?: string, version?: string } | null
}
/** the overlay's `autoport.recipe`, as far as `check` reads it */
export type Recipe = { posix?: boolean, goWasip1?: boolean }
export type CheckReport = Check & { recipe: Recipe | null, facts: { wasi: TargetFacts, rv64: TargetFacts, scan: SourceScan | null }, timing: { evalMs: number, scanMs: number } }

function wasiTarget(wasi: TargetFacts | null | undefined, scan: SourceScan | null, posix: boolean, goWasip1 = false): WasiPrediction {
  const w: WasiPrediction = { ok: false, blockers: [], needs: [], limits: [], notes: [] }
  if (!wasi || wasi.error) w.blockers.push({ kind: 'eval', detail: wasi?.error ?? 'not evaluated' })
  else {
    if (wasi.broken) w.blockers.push({ kind: 'broken', detail: 'meta.broken' })
    if (!wasi.available) w.notes.push('meta.platforms excludes wasm32-wasi; the converter ignores it')
    if (wasi.go && !goWasip1) w.blockers.push({ kind: 'go', detail: 'nixpkgs cannot cross-compile Go modules to wasip1' })
    else if (wasi.go) w.notes.push('Go: cross-compiled with GOOS=wasip1 GOARCH=wasm CGO_ENABLED=0')
    if (wasi.native.some(n => /^ghc\b|^ghc-/.test(n))) w.blockers.push({ kind: 'haskell', detail: 'no GHC for wasip1 in nixpkgs' })
    if (wasi.rust) w.notes.push('Rust: cross-compiled directly to wasm32-wasip1')
    for (const [kind, names] of Object.entries(BLOCKER_DEPS)) {
      const found = has(wasi.closure, names)
      if (!found.length) continue
      if (kind === 'termios' && posix) w.needs.push({ kind: 'posix-termios', detail: found.join(', ') })
      else if (kind === 'network' && posix) w.limits.push({ kind, detail: `${LIMITS.network}; guest closure has ${found.join(', ')}` })
      else w.blockers.push({ kind, detail: `guest closure has ${found.join(', ')}` })
    }
    if (wasi.buildPlatformRuntime?.length) w.notes.push(`script interpreters from the build platform: ${wasi.buildPlatformRuntime.join(', ')}`)
    if (scan) {
      const { hits } = scan
      if (scan.files === 0 && !wasi.rust && !wasi.go) {
        const interp = wasi.buildPlatformRuntime?.filter(n => /perl|python|ruby|bash|lua|tcl/.test(n)) ?? []
        w.blockers.push({ kind: 'script-only', detail: interp.length ? `no C sources; a ${interp.join('/')} program` : 'no C or C++ sources' })
      }
      for (const kind of (['processes', 'termios'] as const)) {
        if (!hits[kind].count) continue
        const detail = `${hits[kind].count} call sites, e.g. ${hits[kind].files.slice(0, 2).join(', ')}`
        if (posix) { if (!w.needs.some(n => n.kind === `posix-${kind}`)) w.needs.push({ kind: `posix-${kind}`, detail }) }
        else w.blockers.push({ kind, detail })
      }
      for (const kind of (['threads', 'network'] as const)) {
        if (!hits[kind].count) continue
        const detail = `${hits[kind].count} call sites, e.g. ${hits[kind].files.slice(0, 2).join(', ')}`
        if (!posix) w.blockers.push({ kind, detail })
        else if (!w.limits.some(l => l.kind === kind)) w.limits.push({ kind, detail: `${LIMITS[kind]}; ${detail}` })
      }
      if (hits.dlopen.count) w.notes.push('dlopen: plugins cannot load; static parts only')
    } else w.notes.push('sources not scanned')
    w.ok = w.blockers.length === 0
  }
  return w
}

export interface ClassifyOptions {
  attr: string
  wasi?: TargetFacts | null
  rv64?: TargetFacts | null
  scan?: SourceScan | null
  posix?: boolean
  goWasip1?: boolean
}
/**
 * The verdict for one attribute from its eval facts and source scan. `posix`: the overlay has the
 * libchronolog-posix target, which turns process and terminal use into needs instead of blockers.
 */
export function classify({ attr, wasi, rv64, scan = null, posix = false, goWasip1 = false }: ClassifyOptions): Check {
  const w = wasiTarget(wasi, scan, false, goWasip1)
  const p = posix ? wasiTarget(wasi, scan, true, goWasip1) : null
  const r: Rv64Prediction = { ok: false, blockers: [], notes: [] }
  if (!rv64 || rv64.error) r.blockers.push({ kind: 'eval', detail: rv64?.error ?? 'not evaluated' })
  else {
    if (rv64.broken) r.blockers.push({ kind: 'broken', detail: 'meta.broken' })
    if (!rv64.available) r.blockers.push({ kind: 'platforms', detail: 'meta.platforms excludes riscv64-linux' })
    if (rv64.native.some(n => /^ghc\b|^ghc-/.test(n))) r.blockers.push({ kind: 'haskell', detail: 'no static GHC cross compiler' })
    if (scan?.files === 0) r.notes.push('no C sources: the result may be scripts only')
    r.ok = r.blockers.length === 0
  }
  const verdict = w.ok ? 'wasi-A' : p?.ok ? 'wasi-posix' : r.ok ? 'rv64-static' : 'no'
  return { format: CHECK_FORMAT, attr, verdict, targets: { wasi: w, ...(p ? { 'wasi-posix': p } : {}), rv64: r },
    package: wasi && !wasi.error ? { pname: wasi.pname, version: wasi.version } : rv64 && !rv64.error ? { pname: rv64.pname, version: rv64.version } : null }
}

export type NixOptions = { cwd?: string, timeoutMs?: number }

async function evalInfo(flake: string, target: 'wasi' | 'rv64', attr: string, opts: NixOptions): Promise<TargetFacts> {
  const res = await nix(['eval', '--json', `${flake}#autoport.info.${target}.${attr}`], opts)
  // the other facts are absent with an error
  if (!res.ok) return ({ error: nixErrorLine(res.stderr) } as TargetFacts)
  return JSON.parse(res.stdout)
}

/**
 * Evaluate `recipe` and `info.{wasi,rv64}.<attr>` for all `attrs` in ONE `nix eval` call,
 * avoiding 3*N separate flake evaluations. Falls back to per-attr eval only if the batch
 * expression itself errors (e.g. an attr whose Nix evaluation throws).
 */
async function evalBatch(flake: string, attrs: string[], opts: NixOptions): Promise<{ recipe: Recipe, items: Record<string, { wasi: TargetFacts, rv64: TargetFacts }> } | null> {
  const list = attrs.map(a => JSON.stringify(a)).join(' ')
  const apply = `a: let safe = t: k: let e = builtins.tryEval (builtins.deepSeq a.info.\${t}.\${k} a.info.\${t}.\${k}); in if e.success then e.value else { error = "eval failed"; }; in { recipe = a.recipe; items = builtins.listToAttrs (map (k: { name = k; value = { wasi = safe "wasi" k; rv64 = safe "rv64" k; }; }) [ ${list} ]); }`
  const res = await nix(['eval', '--json', `${flake}#autoport`, '--apply', apply], opts)
  if (!res.ok) return null
  return JSON.parse(res.stdout)
}

/** Fetch (not build) the package source and scan it. */
async function fetchAndScan(flake: string, attr: string, src: string | null, opts: NixOptions) {
  if (!src) return null
  let st: ReturnType<typeof statSync> | null = null
  try { st = statSync(src) } catch {}
  if (!st) {
    const res = await nix(['build', '--no-link', `${flake}#autoport.raw.wasi.${attr}.src`], opts)
    if (!res.ok) return null
  }
  return scanSource(src)
}

/** `checkMany(attrs)` evaluates all attributes in a single `nix eval` call, then optionally scans sources. */
export async function checkMany(attrs: string[], { flake = '.', cwd, scan = true, timeoutMs }: { flake?: string, cwd?: string, scan?: boolean, timeoutMs?: number } = {}) {
  for (const attr of attrs) assertAttr(attr)
  if (attrs.length === 0) return []
  const opts = { cwd, timeoutMs }
  const tEval = performance.now()
  const batch = await evalBatch(flake, attrs, opts)
  let recipe = batch?.recipe ?? null
  const perAttr: Map<string, { wasi: TargetFacts, rv64: TargetFacts }> = new Map()
  if (batch?.items) {
    for (const attr of attrs) {
      const item = batch.items[attr]
      if (item !== undefined) perAttr.set(attr, item)
    }
  } else {
    recipe = await nix(['eval', '--json', `${flake}#autoport.recipe`], opts).then(r => r.ok ? JSON.parse(r.stdout) : null)
    for (const attr of attrs) {
      const [wasi, rv64] = await Promise.all([evalInfo(flake, 'wasi', attr, opts), evalInfo(flake, 'rv64', attr, opts)])
      perAttr.set(attr, { wasi, rv64 })
    }
  }
  const evalMs = Math.round(performance.now() - tEval)
  const out: CheckReport[] = []
  for (const attr of attrs) {
    // filled for every attr above
    let { wasi, rv64 } = (perAttr.get(attr) as { wasi: TargetFacts, rv64: TargetFacts })
    if (wasi?.error === 'eval failed') wasi = await evalInfo(flake, 'wasi', attr, opts)
    if (rv64?.error === 'eval failed') rv64 = await evalInfo(flake, 'rv64', attr, opts)
    const src = wasi?.src ?? rv64?.src ?? null
    const tScan = performance.now()
    const scanned = scan ? await fetchAndScan(flake, attr, src, opts) : null
    const scanMs = Math.round(performance.now() - tScan)
    out.push({
      ...classify({ attr, wasi, rv64, scan: scanned, posix: recipe?.posix === true, goWasip1: recipe?.goWasip1 === true }),
      recipe,
      facts: { wasi, rv64, scan: scanned },
      timing: { evalMs, scanMs },
    })
  }
  return out
}

/** `check <attr>` for a flake checkout (default: this repository). */
export async function check(attr: string, { flake = '.', cwd, scan = true, timeoutMs }: { flake?: string, cwd?: string, scan?: boolean, timeoutMs?: number } = {}) {
  assertAttr(attr)
  const [one] = await checkMany([attr], { flake, cwd, scan, timeoutMs })
  return one
}
