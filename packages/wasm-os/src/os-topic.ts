//! The `os/<name>` topic: a svelte, Chronolog-native Wasm OS reducer (`wasi-proc-v3`).
//!
//! Zero emulated Linux kernel, zero 57 MiB initramfs, zero 256 MiB RAM checkpoints, zero boot
//! time: every command runs directly in `chronolog-shell.wasm` (or a hot-installed `/pkg/<name>`
//! Wasm tool) over demand-paged `chronolog/vfs` (`/mnt`), read-only CAS `/pkg`, ephemeral `/tmp`,
//! and direct `chronolog_proc` host imports (`log_query`, `sql_*`, `source_*`, `cas_*`, `spawn`).
//!
//! Commands:
//! - `account { name }`
//! - `installPackage { name, ref, description?, schema? }` (hot-install a CAS Wasm tool; zero reboots!)
//! - `removePackage { name }`
//! - `applyEnv { packages, remove, expected, policy?, seeds?, migration? }`: each package is
//!   `{ ref, description?, schema?, requiredBy? }`, the last why it is there (package-needs.ts)
//! - `run { command: { cmd | argv, stdin?, stdinBase64?, cwd?, env?, name? }, writes?, brings?, maxFuel?, applyDrive?, terminal?, asks?, answers? }`
//! - `exec { command: { argv, cwd?, env?, name? }, pid, tty: { cols, rows }, permissions?, writes? }`
//!
//! `exec` starts a terminal program as a foreground job: a resumable process in the OS's process
//! tree (`config.procs`, default `procs`) attached to the caller's terminal. It runs the
//! program's job build (`config.jobs[name]` for the image, `packages[name].job` for an installed
//! package), with the same account, environment and fuel ceiling as `run`, and sends the process tree
//! its `spawn`. The same write signs `<procs> start { pid }`, which runs it: a topic that only takes
//! commands could not hand the program's files on. Keystrokes, resizes and signals then go to the
//! process like any proc-tree process; it may be forked while it waits.
//!
//! `run { terminal: true }` is a program somebody starts in a terminal without knowing whether it will
//! ask them something. A run is faster than a job and its calls nest deeper, so it is one until the
//! program turns to its input: then nothing of it applies (`os:needs_terminal`) and it starts again as
//! a job. The program says so by the exit code NEEDS_TERMINAL, which no command ends with by itself.
//!
//! A run's fuel is the OS's ceiling (the policy's, or `config.maxFuel`; without either 1,000 G for a
//! member and 100 G for a visitor) unless the run asks for less, and its memory the descriptor's. Within them each program has its package's own limits
//! (`tool.limits`, pinned by the package ref), wherever it starts: the C/C++ toolchain's 2 GiB
//! and 1,000 G fuel (`CLANG_LIMITS`) apply to `cc` run by the shell, by make or by pip alike.
//!
//! The image (this reducer, its descriptor and job builds) is the binding's, not
//! the state's: an upgrade binds the topic again (`upgradeOs` in os.ts, the log's `bind` right),
//! which keeps the state, so no command here changes what a run may derive.
//!
//! A run answers with its record (`result`), of which the topic keeps the newest RESULTS_KEPT
//! (`config.results`, `osTopicConfig`): queries read them (`ctx.results`), commands never do. A run
//! that creates no account and needs no root keeps the state as it was, so runs on one OS go on at
//! once (Chronolog docs/PARALLEL_FOLDS.md). A later update of the same write reads the run's record
//! with `ctx.resultOf` (the sudo topic's `execute`).
//!
//! What a run writes beyond this topic (drive files, other topics) it returns as `applies`: the fold
//! hands each topic its commands right after it, in the same write, and nothing of them stays in this
//! state. A caller signs the run alone; `writes` is what the run may write. Each of those topics names
//! this one in its binding (`config.takesFrom`, COMMAND_SENDERS). `account` and `applyEnv` write to the
//! drive the same way.
//!
//! Root by consensus: with `config.sudo` naming the sudo vote topic, a `run` whose fact ends with
//! `<sudo> execute {id}` runs as root (`USER=root`, `UID=0`, `HOME=/root`) when that request
//! passed, belongs to the signer, is unused and names this run's exact argv and cwd. A root run
//! may install and remove any package. Its drive and other staged writes still apply as the signer.
//!
//! Packages from a run (`pkg add|remove`, `chronolog pkg install|remove`): it stages `installPackage {name, ref,
//! description?}` and `removePackage {name}` to this topic, and each counts as the signer's own command of that
//! name does, so a member needs nobody's vote for a free name. The environment names this topic
//! (`CHRONOLOG_OS_TOPIC`) and the names for which this run would need one (`CHRONOLOG_NEEDS_VOTE`).
//! A run goes out before anybody knows what it installs, and no package may be named here that nobody can get. So
//! the write that installs one names it in `brings`, which declares it as the write's content: the log takes it only
//! with that content. A run that installs what its write doesn't bring changes nothing and answers what is lacking
//! (`brings` of its record). Whoever sent it sends it again with these (run-write.ts).
//!
//! Queries:
//! - `null` / `{ query: 'state' }` — topic summary
//! - `{ query: 'image' }` — the digest of the image the binding runs (`config.image`), or null
//! - `{ query: 'result', operationId }` — settled result for one invocation (or `{ opId }`: the
//!   run whose write has that id, as a drive entry's `opId` names it). A result row keeps both
//!   ids: `opId` (the write's) and `factId` (the fact that carried it, as history names it)
//! - `{ query: 'wrote', path }` — the kept runs that wrote, created, moved or removed a drive path,
//!   newest first (a file's history, as far back as the kept results reach)
//!
//! A run's `result.reads` names each drive path it looked up (`/mnt/…`) with what it found there by
//! content, or null for a path that was not there (at most 64; past that only `readsOver`: how many,
//! or true where Chronolog no longer names them).
//! - `{ query: 'processes', trees: [topic], as?: { principal, identity, admin } }`: the processes of these trees that have not ended,
//!   with a number for each (processes.ts). A run that sends one a signal puts it at `chronolog/signals`, and it goes to the
//!   process's tree with the run's other writes; that tree says whether the signer may
//! - `{ query: 'describe' }` — unified `chronolog-tool/v1` descriptor for humans and agents

import { derive } from 'chronolog:derive'
import { sha256 } from 'chronolog:crypto'
import {
  claimAccount,
  runsKept,
  SYSTEM_NAMES,
  writesOf,
  GUEST_MAX_FUEL,
  identityKind,
  isAdmin,
  mayWrite,
  MEMBER_MAX_FUEL,
  OS_PATH,
  resolveAccountForRun,
  signerPrincipal as resolveSignerPrincipal,
  sudoExecution,
  sudoGrantCode,
  sending,
  guestPrincipal,
} from './accounts.ts'
import { processesOf, sendSignals, SIGNALS_TOPIC } from './processes.ts'

import type { CasRef, DriveRead, JsonObject, JobMap, KeptRun, OsAccount, OsConfig, OsPackage, OsPolicy, OsState, PackageRefs, PermissionRule, ProcPermissions, RanCommand, Refusal, RunCommand, RunUsage, SentCommands, StagedCommand, Tty, WantedRow } from './shapes.ts'
export type RunTx = import('./shapes.ts').OsTx<Record<string, unknown>>
export type RunContext = import('./shapes.ts').OsContext<OsConfig | undefined>
/**
 * What a command answers: the state after it, or `keep` for the state as it was; a run's record as
 * `result`; and the commands it sends to other topics.
 */
export type OsOutcome = Refusal | { ok: true, state?: OsState, keep?: true, result?: import('./shapes.ts').RunRecord | import('./shapes.ts').WantsRows | import('./shapes.ts').AsksOutside, applies?: SentCommands[] }
/** what a derivation looked up on its drive, by path */
export type ReadSet = Record<string, { kind: unknown, contentRef?: unknown, size?: unknown, target?: unknown } | null>
/** What the shell derivation answers: a refusal code, or how the command ended and what it asks to write. */
export interface DerivedRun {
  rejected?: string
  /** The first request of the run to the outside that its input has no answer to: nothing else is said of it then. */
  asks?: import('./shapes.ts').AskedRequest
  exitCode: number
  stdout?: string
  stderr?: string
  stdoutRef?: CasRef
  stderrRef?: CasRef
  cwd?: string
  tmpRoot?: CasRef
  usage?: RunUsage
  commands?: readonly StagedCommand[] // for the drive
  writes?: Record<string, readonly StagedCommand[]> // for other topics
}
export type OsQuery = Record<string, unknown> & { query?: string, path?: string, opId?: string, operationId?: string, includeDescriptors?: boolean }
/** a checked job build */
export type Job = { descriptor: CasRef, argv: readonly string[], env: Readonly<Record<string, string>>, maxFuel?: number, effects?: readonly string[] }

export const OS_TOPIC_FORMAT = 'chronolog-os/v1'
export const TOOL_CONTRACT_FORMAT = 'chronolog-tool/v1'
export { FIRST_UID, RESULTS_KEPT } from './accounts.ts'

/**
 * The fuel of a job's first slice (its quantum): a job compiled with `polls: 'io+fuel'` stops after
 * it, so a program that never waits returns to the terminal between slices, and Ctrl-C ends it there.
 * A tenth of a second to a second of running. The device that steps it sizes the next ones (slice-fuel.ts).
 */
export const JOB_SLICE_FUEL = 1_000_000_000
const WRITE_TOPIC_RE = /^(?:db|sql|source|wm|mail|sudo|requests|procs)(\/[A-Za-z0-9_.-]+)?$/u
const CUSTOM_WRITE_TOPIC_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}(?:\/[A-Za-z0-9_.-]{1,64})*$/u
const FORBIDDEN_WRITE_TOPIC = (t: string) => t === 'vfs' || t === 'effects' || t.startsWith('os/')
// A package or command name, as the kernel accepts it: `c++` and `clang++` are names.
const PKG_NAME_RE = /^[A-Za-z0-9._+-]{1,64}$/u
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u
/** Beyond the 8 bits of an exit code (packages/wasm-os/crates/chronolog-js/quickjs_main.c). */
const NEEDS_TERMINAL = 65536
/** The terminal every client draws with, unless its caller names another. `clear`, `tput` and curses programs ask. */
const TERM = 'xterm-256color'
const RESERVED_ENV = new Set(['USER', 'UID', 'HOME', 'PWD', 'PATH', 'CHRONOLOG_PACKAGES', 'CHRONOLOG_PACKAGE_NEEDS', 'CHRONOLOG_ACCOUNTS', 'CHRONOLOG_PRINCIPAL',
  'CHRONOLOG_IDENTITY', 'CHRONOLOG_OS_TOPIC', 'CHRONOLOG_NEEDS_VOTE', 'CHRONOLOG_TERMINAL', 'CHRONOLOG_SHOWN', 'CHRONOLOG_ADMIN', 'CHRONOLOG_PROCESS', 'SUDO_USER', 'SUDO_UID'])
/** Where a program asks for rows of another domain (shown-rows.ts). No topic: nothing can be written there. */
const SHOWN_TOPIC = 'chronolog/shown'
/** The rows of one command, as JSON in its environment, which each process it starts gets. */
const MAX_SHOWN_CHARS = 65_536
const MAX_WANTED = 64
const isMount = (name: unknown): name is string => typeof name === 'string' && PKG_NAME_RE.test(name) &&
  name !== '.' && name !== '..' && !Object.prototype.hasOwnProperty.call(Object.prototype, name)
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** In CHRONOLOG_NEEDS_VOTE: every name. */
const EVERY_NAME = '*'
/** The packages one write may bring: a write declares at most 256 contents. */
const MAX_BROUGHT = 128
/** In `requiredBy`: somebody asked for the package itself (package-needs.ts). */
const ASKED = '*'
const MAX_REQUIRED_BY = 512
/** Why a package is installed (package-needs.ts): names of packages, and ASKED. */
const isRequiredBy = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= MAX_REQUIRED_BY && v.every(by => by === ASKED || isMount(by))
const COMMAND_FIELDS = new Set(['cmd', 'argv', 'stdin', 'stdinBase64', 'cwd', 'env', 'name'])
const EXEC_FIELDS = new Set(['command', 'pid', 'tty', 'permissions', 'writes', 'tmpRoot', 'persistTmp'])
const PID_RE = /^[A-Za-z0-9._-]{1,64}$/u
const PERMISSION_KEYS = ['compute', 'deliver', 'signal', 'fork']
const PERMISSION_RULES: ReadonlySet<unknown> = new Set(['owner', 'writers', 'anyone'])
// What a run's rejection may record. Chronolog's runner turns an unexpected exception in a quantum
// into `wasi:<its message, lowercased>`, and engines word those differently (V8 "maximum call
// stack size exceeded", Firefox "too much recursion"), so an engine's text would make replicas
// record different outcomes. A runner code is one lowercase word; anything else is one fixed code.
const RUNNER_CODE_RE = /^wasi:[a-z][a-z0-9_]{0,63}$/u
export const runnerCode = (rejected: unknown) => typeof rejected === 'string' && RUNNER_CODE_RE.test(rejected) ? rejected : 'wasi:quantum_failed'
/** The shell's job builds. */
const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash'])
const JOB_PERMISSIONS: Readonly<ProcPermissions> = Object.freeze({ compute: 'owner', deliver: 'owner', signal: 'owner', fork: 'owner' })

/** How many paths a run's `wrote` keeps. */
const WROTE_KEPT = 64

/** The drive paths a run's write list touches, sorted, once each, at most WROTE_KEPT (its `wrote`). */
function wrotePaths(commands: readonly StagedCommand[]) {
  const paths: Set<string> = new Set()
  for (const c of Array.isArray(commands) ? commands : []) {
    const args: Record<string, unknown> = c && typeof c.arguments === 'object' && c.arguments !== null ? c.arguments : {}
    for (const path of [args.path, args.from, args.to]) if (typeof path === 'string' && path.startsWith('/')) paths.add(path)
  }
  return [...paths].sort().slice(0, WROTE_KEPT)
}

/** How many drive paths a run's `result.reads` keeps; a run that looked up more keeps their count. */
const READS_KEPT = 64

/**
 * What a run read (its `result.reads`), from Chronolog's read set (`derive({ reads: true })`): each
 * drive path it looked up, by its path in the OS (`/mnt/…`), with what it found there by content
 * (`{ kind, contentRef, size }`, a symlink's `target`), or null for a path that was not there. The
 * same on an executing and a trusting replica. Whole or absent: past READS_KEPT paths the run keeps
 * `readsOver` (how many) instead, so nothing reads part of a run's inputs as all of them. Past what
 * Chronolog's read set holds, it names no path (`readSet` null), and `readsOver` is true.
 */
function runReads(readSet: { entries?: ReadSet | null } | null | undefined): { reads?: Record<string, DriveRead | null>, readsOver?: number | true } {
  const entries = readSet && typeof readSet.entries === 'object' && readSet.entries !== null ? readSet.entries : null
  if (entries === null) return { readsOver: true }
  const paths = Object.keys(entries).filter(p => p.startsWith('/')).sort()
  if (paths.length > READS_KEPT) return { readsOver: paths.length }
  const found = (e: ReadSet[string] | undefined): DriveRead | null => (e === null || e === undefined || typeof e !== 'object' ? null : {
    kind: String(e.kind), contentRef: typeof e.contentRef === 'string' ? e.contentRef : null, size: Number.isSafeInteger(e.size) ? Number(e.size) : 0,
    ...(typeof e.target === 'string' ? { target: e.target } : {}),
  })
  const reads: Record<string, DriveRead | null> = {}
  for (const p of paths) reads[p === '/' ? '/mnt' : `/mnt${p}`] = found(entries[p])
  return { reads }
}

const isStringMap = (v: unknown): v is Record<string, string> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string')
function sanitizeCallerEnv(raw: Record<string, string> | undefined) {
  if (!raw) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!RESERVED_ENV.has(k) && /^[A-Za-z_][A-Za-z_0-9]*$/u.test(k)) out[k] = v
  }
  return out
}

export function signerPrincipal(tx: import('./accounts.ts').AccountTx) {
  return resolveSignerPrincipal(tx, sha256)
}

function descriptorOf(ctx: RunContext) {
  const list = ctx.config && ctx.config.derive && ctx.config.derive.descriptors
  return Array.isArray(list) && typeof list[0] === 'string' ? list[0] : null
}

const standardWriteTopic = (t: string) => WRITE_TOPIC_RE.test(t)
const customWriteTopic = (t: string) => CUSTOM_WRITE_TOPIC_RE.test(t) && !FORBIDDEN_WRITE_TOPIC(t)

function commandOf(input: unknown): ({ argv: readonly string[], cmd?: undefined } | { argv?: undefined, cmd: string }) & Omit<RunCommand, 'argv' | 'cmd'> | null {
  const c = (input as RunCommand | null | undefined) // each field is checked below
  if (!c || typeof c !== 'object' || Object.keys(c).some(k => !COMMAND_FIELDS.has(k))) return null
  const argv = Array.isArray(c.argv) && c.argv.length > 0 && c.argv.every(a => typeof a === 'string') ? c.argv : null
  if (argv === null && typeof c.cmd !== 'string') return null
  if (c.stdin !== undefined && typeof c.stdin !== 'string') return null
  if (c.stdinBase64 !== undefined && typeof c.stdinBase64 !== 'string') return null
  if (c.cwd !== undefined && typeof c.cwd !== 'string') return null
  if (c.env !== undefined && !isStringMap(c.env)) return null
  if (c.name !== undefined && typeof c.name !== 'string') return null
  return {
    ...(argv !== null ? { argv } : { cmd: (c.cmd as string) }),
    ...(c.stdin !== undefined ? { stdin: c.stdin } : {}),
    ...(c.stdinBase64 !== undefined ? { stdinBase64: c.stdinBase64 } : {}),
    ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
    ...(c.env !== undefined ? { env: c.env } : {}),
    ...(c.name !== undefined ? { name: c.name } : {}),
  }
}

/** A site of `policy.network`, as network.ts writes it: an origin, or every host under a name. */
const SITE_RE = /^https?:\/\/(?:\*\.)?[^\s/?#@*]{1,253}$/u
function validPolicy(policy: unknown, limit = MEMBER_MAX_FUEL): policy is OsPolicy {
  if (!isObject(policy) || Object.keys(policy).some(k => !['maxFuel', 'writes', 'env', 'network'].includes(k))) return false
  const { maxFuel, writes, env, network } = policy
  if (maxFuel !== undefined && (typeof maxFuel !== 'number' || !Number.isSafeInteger(maxFuel) || maxFuel < 1 || maxFuel > limit)) return false
  if (writesOf(writes, customWriteTopic) === null) return false
  if (network !== undefined && network !== 'ask' && network !== 'any' && !(Array.isArray(network) && network.length <= 256 && network.every(site => typeof site === 'string' && SITE_RE.test(site)))) return false
  if (env !== undefined && (!isStringMap(env) || Object.keys(env).some(k => !/^[A-Za-z_][A-Za-z_0-9]*$/u.test(k)))) return false
  return true
}

/** Whether the signer may install packages under free names: a member may, unless the OS leaves it to its `administrators`. */
const installs = (tx: RunTx, ctx: RunContext): boolean => isAdmin(tx, ctx) ||
  (ctx.config?.installs !== 'administrators' && tx.guest === undefined && ctx.can?.('writer', tx.author) === true)

/**
 * Whether the signer may say what `/pkg/<name>` is. A member may for a name that nothing has yet, neither a package nor one of
 * the image's programs, and for what they installed themselves.
 */
function mayInstall(state: OsState, name: string, tx: RunTx, ctx: RunContext, imagePrograms?: ReadonlySet<string>): boolean {
  if (isAdmin(tx, ctx)) return true
  if (!installs(tx, ctx)) return false
  const held = state.packages && Object.hasOwn(state.packages, name) ? state.packages[name] : undefined
  if (held !== undefined) return held.addedBy === signerPrincipal(tx)
  const { jobs, programs } = ctx.config ?? {}
  if (isObject(jobs) && Object.hasOwn(jobs, name)) return false
  if (imagePrograms !== undefined) return !imagePrograms.has(name)
  return !(Array.isArray(programs) && programs.includes(name))
}

/** The names that are not the signer's to say (`mayInstall`), for CHRONOLOG_NEEDS_VOTE. What the image has under /pkg a run sees by itself. */
function needVote(state: OsState, tx: RunTx, ctx: RunContext): string[] {
  if (isAdmin(tx, ctx)) return []
  if (!installs(tx, ctx)) return [EVERY_NAME]
  const imagePrograms = new Set(Array.isArray(ctx.config?.programs) ? ctx.config.programs : [])
  const names = new Set([...Object.keys(state.packages ?? {}), ...Object.keys(isObject(ctx.config?.jobs) ? ctx.config.jobs : {})])
  return [...names].filter(name => !mayInstall(state, name, tx, ctx, imagePrograms)).sort()
}

/** A package somebody installs by itself. What needs the one it replaces needs it too. */
function packageEntry(input: { ref: CasRef, description?: unknown, schema?: unknown, job?: unknown }, prior: OsPackage | undefined, tx: RunTx, extra: { sudo?: string } = {}): OsPackage {
  return {
    ref: input.ref,
    ...(prior?.requiredBy ? { requiredBy: [...new Set([ASKED, ...prior.requiredBy])].sort() } : {}),
    ...(typeof input.description === 'string' ? { description: input.description } : {}),
    ...(input.schema && typeof input.schema === 'object' ? { schema: (input.schema as JsonObject) } : {}),
    ...(typeof input.job === 'string' ? { job: input.job } : {}),
    addedBy: signerPrincipal(tx),
    addedAtMs: tx.authorTimestampMs,
    ...extra,
  }
}

/** `installPackage` or `removePackage`, by itself or from a run. With `sudo`, a vote's request, it is root's. */
function changePackage(state: OsState, command: 'installPackage' | 'removePackage', input: Record<string, unknown>, tx: RunTx, ctx: RunContext, sudo: string | null = null): Refusal | { ok: true, state: OsState } {
  const { name, ref, job } = input
  if (!isMount(name)) return { ok: false, code: 'os:invalid_package_name' }
  if (sudo === null && !mayInstall(state, name, tx, ctx)) return { ok: false, code: 'os:admin_only' }
  const packages = { ...state.packages }
  if (command === 'installPackage') {
    if (typeof ref !== 'string' || !CAS_REF_RE.test(ref)) return { ok: false, code: 'os:invalid_package_ref' }
    // A job build runs only if the process tree also lists its descriptor (an admin binding).
    if (job !== undefined && (typeof job !== 'string' || !CAS_REF_RE.test(job))) return { ok: false, code: 'os:invalid_job' }
    packages[name] = packageEntry({ ...input, ref }, Object.hasOwn(packages, name) ? packages[name] : undefined, tx, sudo !== null ? { sudo } : {})
  } else {
    if (!Object.hasOwn(packages, name)) return { ok: false, code: 'os:unknown_package' }
    delete packages[name]
  }
  return { ok: true, state: { ...state, packages } }
}

/** The packages a run's write brings; null: not said as it should be. */
function broughtBy(brings: unknown): ReadonlySet<CasRef> | null {
  if (brings === undefined) return new Set()
  return Array.isArray(brings) && brings.length <= MAX_BROUGHT && brings.every(ref => typeof ref === 'string' && CAS_REF_RE.test(ref)) ? new Set(brings) : null
}

/**
 * What a run staged for this topic: its package changes, in order, all or none. `lacks`: the packages among them that its
 * write doesn't bring. `changes`: what each name is then (null: gone).
 */
function applyStagedPackages(state: OsState, staged: unknown, brought: ReadonlySet<CasRef>, tx: RunTx, ctx: RunContext, sudo: string | null): Refusal | { ok: true, state: OsState, changes: Record<string, CasRef | null>, lacks: CasRef[] } {
  let next = state
  const changes: Record<string, CasRef | null> = {}, lacks = new Set<CasRef>()
  for (const write of Array.isArray(staged) ? staged as (StagedCommand | null)[] : [null]) {
    const args = write?.arguments
    if (!write || !isObject(args) || (write.command !== 'installPackage' && write.command !== 'removePackage') ||
        Object.keys(args).some(k => !(write.command === 'installPackage' ? ['name', 'ref', 'description'] : ['name']).includes(k)) ||
        (args.description !== undefined && typeof args.description !== 'string')) return { ok: false, code: 'os:invalid_package_write' }
    const changed = changePackage(next, write.command, args, tx, ctx, sudo)
    if (!changed.ok) return changed
    next = changed.state
    const ref = write.command === 'installPackage' ? (args.ref as CasRef) : null
    changes[(args.name as string)] = ref
    if (ref !== null && !brought.has(ref)) lacks.add(ref)
  }
  return { ok: true, state: next, changes, lacks: [...lacks].sort() }
}

// Validate every mount against the same prior state. No partial changes on a stale diff.
function applyEnvironment(state: OsState, input: Record<string, unknown>, tx: RunTx, ctx: RunContext): OsOutcome {
  if (!isAdmin(tx, ctx)) return { ok: false, code: 'os:admin_only' }
  const { packages: add, expected, remove = [], policy, seeds = {}, migration } = input
  if (!isObject(add) || !isObject(expected) || !Array.isArray(remove) || !isStringMap(seeds)) {
    return { ok: false, code: 'os:invalid_environment' }
  }
  const names = [...Object.keys(add), ...remove]
  if (new Set(names).size !== names.length || !names.every(isMount)) return { ok: false, code: 'os:invalid_package_name' }
  if (names.some(name => (state.packages?.[name]?.ref ?? null) !== expected[name])) return { ok: false, code: 'os:stale_package' }
  if (policy !== undefined && !validPolicy(policy, ctx.config?.maxFuel)) return { ok: false, code: 'os:invalid_policy' }
  if (input.expectedRevision !== undefined && input.expectedRevision !== (state.envRevision ?? 0)) {
    return { ok: false, code: 'os:stale_environment' }
  }
  if (migration !== undefined && (typeof migration !== 'string' || !/^[0-9a-f]{64}$/u.test(migration))) {
    return { ok: false, code: 'os:invalid_migration' }
  }
  const packages = { ...state.packages }
  const addedBy = signerPrincipal(tx)
  for (const [name, item] of Object.entries(add)) {
    if (!isObject(item) || typeof item.ref !== 'string' || !CAS_REF_RE.test(item.ref)) return { ok: false, code: 'os:invalid_package_ref' }
    if (item.requiredBy !== undefined && !isRequiredBy(item.requiredBy)) return { ok: false, code: 'os:invalid_required_by' }
    packages[name] = {
      ref: item.ref, addedBy, addedAtMs: tx.authorTimestampMs,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      ...(isObject(item.schema) ? { schema: (item.schema as JsonObject) } : {}),
      ...(item.requiredBy !== undefined ? { requiredBy: item.requiredBy } : {}),
    }
  }
  for (const name of remove) delete packages[name]
  const commands: StagedCommand[] = []
  for (const [path, text] of Object.entries(seeds)) {
    if (!path.startsWith('/mnt/') || path.split('/').slice(2).some(p => !p || p === '.' || p === '..' || p.includes('\0'))) {
      return { ok: false, code: 'os:invalid_seed_path' }
    }
    commands.push({ command: 'writeFile', arguments: { path: path.slice(4), text, expectedVersion: 0, onConflict: 'reject' } })
  }
  return { ok: true, state: {
    ...state, packages, envRevision: (state.envRevision ?? 0) + 1,
    ...(policy !== undefined ? { policy: (policy as OsPolicy) } : {}),
    ...(migration !== undefined ? { migration: (migration as string) } : {}),
  }, ...sending(state.drive, commands) }
}

// Layer order: caller env (lowest, reserved keys stripped) < admin policy.env < system identity & package map (highest).
export interface CommandEnvOptions {
  command: { env?: Record<string, string> }
  cwd: string
  pkgRefs: PackageRefs
  account: OsAccount
  principal: string
  tx: RunTx
  sudo: string | null // the approved request of a root run
  self: string | null // this topic
  needsVote: readonly string[] // the names this command can't install or remove by itself
  admin: boolean // the signer administers the log
  pure: boolean // nothing of who runs it or when
}
/** The rows that came with a command, as its program reads them; null: more than an environment holds. */
function shownEnv(tx: RunTx): Record<string, string> | null {
  if (!tx.shown || tx.shown.length === 0) return {}
  const text = JSON.stringify(tx.shown)
  return text.length > MAX_SHOWN_CHARS ? null : { CHRONOLOG_SHOWN: text }
}

const isStep = (step: unknown): step is WantedRow['path'][number] => typeof step === 'string' || Number.isSafeInteger(step) ||
  (isObject(step) && Object.keys(step).length === 1 && typeof step.hex === 'string' && /^(?:[0-9a-f]{2})*$/u.test(step.hex))
/** The rows that a program asked for, once each; null: not asked as it should. */
function wantedRows(commands: readonly StagedCommand[]): WantedRow[] | null {
  const rows = new Map<string, WantedRow>()
  for (const { command, arguments: row } of commands) {
    if (command !== 'want' || !isObject(row) || Object.keys(row).length !== 2 || typeof row.domain !== 'string' ||
        !Array.isArray(row.path) || row.path.length === 0 || !row.path.every(isStep)) return null
    const wanted = { domain: row.domain, path: row.path }
    rows.set(JSON.stringify(wanted), wanted)
  }
  return rows.size > MAX_WANTED ? null : [...rows.values()]
}

function commandEnv(state: OsState, { command, cwd, pkgRefs, account, principal, tx, sudo, self, needsVote, admin, pure }: CommandEnvOptions) {
  const hasDynamicPkgs = Object.keys(pkgRefs).length > 0
  // Why packages are there, for `pkg remove`; nothing for those only asked for
  const needs = Object.fromEntries(Object.entries(state.packages ?? {}).filter(([, p]) => p?.requiredBy).map(([name, p]) => [name, p.requiredBy]))
  const env: Record<string, string> = pure
    ? {
        ...sanitizeCallerEnv(command.env),
        ...state.policy?.env,
        PWD: cwd,
        PATH: OS_PATH,
        ...(hasDynamicPkgs ? { CHRONOLOG_PACKAGES: JSON.stringify(pkgRefs) } : {}),
      }
    : {
        LANG: 'C.UTF-8',
        ...sanitizeCallerEnv(command.env),
        ...state.policy?.env,
        ...(sudo !== null
          ? { USER: 'root', UID: '0', HOME: '/root', SUDO_USER: account.user, SUDO_UID: String(account.uid) }
          : { USER: account.user, UID: String(account.uid), HOME: `/mnt/home/${account.user}` }),
        ...(Object.keys(needs).length ? { CHRONOLOG_PACKAGE_NEEDS: JSON.stringify(needs) } : {}),
        ...(self !== null ? { CHRONOLOG_OS_TOPIC: self } : {}),
        CHRONOLOG_NEEDS_VOTE: JSON.stringify(needsVote),
        CHRONOLOG_PRINCIPAL: principal,
        CHRONOLOG_IDENTITY: identityKind(tx),
        ...(admin ? { CHRONOLOG_ADMIN: '1' } : {}),
        PWD: cwd,
        // What a person installs for themselves (`npm i -g`, `pip install --user`) comes last: it stands in for no command of the OS
        PATH: sudo !== null ? OS_PATH : `${OS_PATH}:/mnt/home/${account.user}/.local/bin`,
        ...(hasDynamicPkgs ? { CHRONOLOG_PACKAGES: JSON.stringify(pkgRefs) } : {}),
      }
  delete env.CHRONOLOG_ACCOUNTS
  return env
}

/** This topic, as the write names it. */
function selfTopic(tx: RunTx): string | null {
  const topic = tx.updates?.[tx.updateIndex]?.topic
  return typeof topic === 'string' && topic.startsWith('os/') ? topic : null
}

function packageRefs(state: OsState) {
  const pkgRefs: PackageRefs = {}
  for (const [k, v] of Object.entries(state.packages ?? {})) if (v && typeof v.ref === 'string') pkgRefs[k] = v.ref
  return pkgRefs
}

/**
 * The most fuel this run may use: the policy's number, else the binding's, else by who signed the
 * write. All of it is in the log, so every device that runs it applies the same one.
 */
function fuelCeiling(state: OsState, ctx: RunContext, tx: RunTx) {
  return state.policy?.maxFuel ?? ctx.config?.maxFuel ?? (identityKind(tx) === 'member' ? MEMBER_MAX_FUEL : GUEST_MAX_FUEL)
}

/**
 * The job build of a terminal program: an installed package's own (`job`), else the image's
 * (`config.jobs[name]`). An image entry is a descriptor ref or `{ descriptor, argv?, env?, maxFuel? }`:
 * `argv` replaces the command name (a launcher such as `ipython` → `python3 -m chronolog_ipython`),
 * `env` is the program's own environment under the account's, and `maxFuel` is the program's own
 * per-input budget, set by whoever bound the OS.
 */
export function jobOf(state: { packages?: Record<string, OsPackage> }, config: { jobs?: JobMap } | undefined, program: unknown): Job | null {
  const name = typeof program === 'string' && program.startsWith('/pkg/') ? program.slice(5) : program
  if (!isMount(name)) return null
  const installed = state.packages && Object.hasOwn(state.packages, name) ? state.packages[name] : null
  const raw = installed ? installed.job : isObject(config?.jobs) && Object.hasOwn(config.jobs, name) ? config.jobs[name] : undefined
  const entry: Partial<import('./shapes.ts').JobSpec> | undefined = typeof raw === 'string' ? { descriptor: raw } : raw
  if (!isObject(entry) || typeof entry.descriptor !== 'string' || !CAS_REF_RE.test(entry.descriptor)) return null
  if (entry.argv !== undefined && !(Array.isArray(entry.argv) && entry.argv.length > 0 && entry.argv.every(a => typeof a === 'string'))) return null
  if (entry.maxFuel !== undefined && !(Number.isSafeInteger(entry.maxFuel) && entry.maxFuel > 0)) return null
  if (entry.env !== undefined && !(isObject(entry.env) && Object.values(entry.env).every(v => typeof v === 'string'))) return null
  if (entry.effects !== undefined && !(Array.isArray(entry.effects) && entry.effects.every(e => typeof e === 'string'))) return null
  return { descriptor: entry.descriptor, argv: entry.argv ?? [name], env: entry.env ?? {},
    ...(entry.maxFuel !== undefined ? { maxFuel: entry.maxFuel } : {}),
    ...(entry.effects !== undefined ? { effects: entry.effects } : {}) }
}

function jobPermissions(raw: unknown): Readonly<ProcPermissions> | null {
  if (raw === undefined) return JOB_PERMISSIONS
  if (!isObject(raw) || Object.keys(raw).some(k => !PERMISSION_KEYS.includes(k))) return null
  const out = { ...JOB_PERMISSIONS }
  for (const [k, rule] of Object.entries(raw)) {
    if (!PERMISSION_RULES.has(rule)) return null
    out[(k as keyof ProcPermissions)] = (rule as PermissionRule)
  }
  return out
}

function execCommand(state: OsState, input: Record<string, unknown>, tx: RunTx, ctx: RunContext): OsOutcome {
  if (Object.keys(input).some(k => !EXEC_FIELDS.has(k))) return { ok: false, code: 'os:invalid_exec' }
  const command = commandOf(input.command)
  if (command === null || command.argv === undefined || command.argv.length > 256 ||
      command.stdin !== undefined || command.stdinBase64 !== undefined) return { ok: false, code: 'os:invalid_command' }
  if (typeof input.pid !== 'string' || !PID_RE.test(input.pid)) return { ok: false, code: 'os:invalid_pid' }
  const tty = (input.tty as Partial<Tty> | undefined)
  if (!isObject(tty) || Object.keys(tty).some(k => k !== 'cols' && k !== 'rows') ||
      ![tty.cols, tty.rows].every(n => n !== undefined && Number.isSafeInteger(n) && n > 0 && n <= 512)) return { ok: false, code: 'os:invalid_tty' }
  const permissions = jobPermissions(input.permissions)
  if (permissions === null) return { ok: false, code: 'os:invalid_permissions' }
  // The topics the job may write (`chronolog.execute` to db, say), as for `run`. They become the
  // process's `topicWrites` with the drive, so its files still apply.
  const allowCustomWrites = Array.isArray(state.policy?.writes)
  const writes = writesOf(input.writes, allowCustomWrites ? customWriteTopic : standardWriteTopic)
  if (writes === null) return { ok: false, code: 'os:invalid_writes' }
  if (allowCustomWrites && writes.some(t => !state.policy?.writes?.includes(t))) return { ok: false, code: 'os:write_denied' }
  // A root job would keep root's identity for every later keystroke: sudo runs one command.
  if (sudoExecution(tx, ctx.config?.sudo) !== null) return { ok: false, code: 'os:sudo_exec_unsupported' }
  const job = jobOf(state, ctx.config, command.argv[0])
  if (job === null) return { ok: false, code: 'os:not_a_terminal_program' }
  const argv = [...job.argv, ...command.argv.slice(1)]
  if (argv.length > 256) return { ok: false, code: 'os:invalid_command' }
  // Only the OS binding decides how to address jobs, never the caller
  const route = ctx.config?.procs ?? 'procs'
  const procs = route === 'proc-tree/' ? route + input.pid : route
  // The program starts in this write or not at all, so no exec result names a process that never ran
  if (!tx.updates?.slice(tx.updateIndex + 1).some(u => u?.topic === procs && u.input?.command === 'start' &&
      u.input?.arguments?.pid === input.pid)) return { ok: false, code: 'os:exec_unstarted' }

  if (input.answers !== undefined && !Array.isArray(input.answers)) return { ok: false, code: 'os:invalid_answers' }

  const inputTmpRoot = input.tmpRoot === undefined || input.tmpRoot === null ? undefined : (typeof input.tmpRoot === 'string' && CAS_REF_RE.test(input.tmpRoot) ? input.tmpRoot as CasRef : null)
  if (inputTmpRoot === null) return { ok: false, code: 'os:invalid_tmp_root' }
  if (input.persistTmp !== undefined && typeof input.persistTmp !== 'boolean') return { ok: false, code: 'os:invalid_tmp_root' }
  const persistTmp = input.persistTmp === true || inputTmpRoot !== undefined

  const resolved = resolveAccountForRun(state, tx, ctx, command.name, { systemNames: SYSTEM_NAMES, codePrefix: 'os', sha256 })
  if (!resolved.ok) return { ok: false, code: (resolved.code as string) }
  // ok: the fields are set
  const { principal, accounts, nextUid, account } = (resolved as Required<typeof resolved>)
  const cwd = command.cwd && command.cwd.startsWith('/') ? command.cwd : '/mnt'
  const pkgRefs = packageRefs(state)
  // The program's own environment (a launcher's PYTHONHOME, say), under the account's.
  const shown = shownEnv(tx)
  if (shown === null) return { ok: false, code: 'os:shown_too_large' }
  const env = { TERM, ...job.env, ...commandEnv(state, { command, cwd, pkgRefs, account, principal, tx, sudo: null, self: selfTopic(tx), needsVote: [EVERY_NAME], admin: isAdmin(tx, ctx), pure: false }), ...shown,
    // Which one it is itself in the OS's list. Its tree lets one that knows send signals to the others
    ...(SHELLS.has(argv[0] as string) && procs.startsWith('proc-tree/') ? { CHRONOLOG_PROCESS: `${procs} ${input.pid}` } : {}) }
  // (A process writes nothing to this topic, so it installs only by a vote.)
  // A job runs in slices until it waits or exits. Each input gets the whole budget (per-transition):
  // past it the input is refused and the process stays at its last checkpoint. Between slices it
  // is yielded, the device's scheduler steps it, and a signal (Ctrl-C) lands at the boundary.
  const maxFuel = job.maxFuel ?? fuelCeiling(state, ctx, tx)
  const spawn = {
    pid: input.pid, descriptorRef: job.descriptor, lifecycle: 'resident', entry: '_start', wasi: true,
    argv, env, tty: { cols: tty.cols, rows: tty.rows },
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel, quantumFuel: Math.min(maxFuel, JOB_SLICE_FUEL) },
    permissions, runFirstQuantum: true,
    // Installed packages, mounted at /pkg over the image's, which the job's descriptor pins.
    packages: pkgRefs,
    ...(writes.length > 0 ? { capabilities: { topicWrites: [...new Set([state.drive, ...writes])].sort() } } : {}),
    ...(inputTmpRoot !== undefined ? { tmpRoot: inputTmpRoot } : {}),
    ...(persistTmp ? { persistTmp: true } : {}),
  }
  return {
    ok: true,
    ...(accounts !== state.accounts || nextUid !== state.nextUid ? { state: { ...state, accounts, nextUid } } : { keep: true }),
    applies: [{ topic: procs, commands: [{ command: 'spawn', arguments: spawn }] }],
    result: {
      // This write's id, which the drive stamps on what it wrote
      opId: tx.opId,
      principal,
      user: account.user,
      command: { argv: command.argv, ...(command.cwd !== undefined ? { cwd: command.cwd } : {}) },
      result: { exitCode: null, stdout: '', stderr: '', cwd, user: account.user, usage: null, job: { topic: procs, pid: input.pid } },
    },
  }
}

const ranCommand = ({ argv, cmd, cwd }: RunCommand): RanCommand => ({ ...(argv !== undefined ? { argv } : { cmd }), ...(cwd !== undefined ? { cwd } : {}) })

function runCommand(state: OsState, input: Record<string, unknown>, tx: RunTx, ctx: RunContext): OsOutcome {
  const fn = descriptorOf(ctx)
  if (fn === null) return { ok: false, code: 'os:no_descriptor' }
  const command = commandOf(input.command)
  if (command === null) return { ok: false, code: 'os:invalid_command' }
  const terminal = input.terminal === true
  if (terminal && (command.argv === undefined || command.stdin !== undefined || command.stdinBase64 !== undefined)) return { ok: false, code: 'os:invalid_command' }
  if (terminal && jobOf(state, ctx.config, command.argv?.[0]) === null) return { ok: false, code: 'os:not_a_terminal_program' }
  const allowCustomWrites = Array.isArray(state.policy?.writes)
  const writes = writesOf(input.writes, allowCustomWrites ? customWriteTopic : standardWriteTopic)
  if (writes === null) return { ok: false, code: 'os:invalid_writes' }
  if (allowCustomWrites && writes.some(t => !state.policy?.writes?.includes(t))) return { ok: false, code: 'os:write_denied' }
  const brought = broughtBy(input.brings)
  if (brought === null) return { ok: false, code: 'os:invalid_brings' }

  const resolved = resolveAccountForRun(state, tx, ctx, command.name, { systemNames: SYSTEM_NAMES, codePrefix: 'os', sha256 })
  if (!resolved.ok) return { ok: false, code: (resolved.code as string) }
  // ok: the fields are set
  const { principal, accounts, nextUid, account } = (resolved as Required<typeof resolved>)

  // Root by consensus: decided from the prior sudo state before anything runs.
  const sudo = sudoExecution(tx, ctx.config?.sudo)
  const self = selfTopic(tx)
  if (sudo !== null) {
    if (input.pure === true || tx.updateIndex !== 0 || self === null) {
      return { ok: false, code: 'os:sudo_execute_outside_run' }
    }
    const requests = (ctx.topic((ctx.config?.sudo as string)) as import('./os-services-topic.ts').SudoState | undefined)?.requests
    const request = requests && Object.hasOwn(requests, sudo) ? requests[sudo] ?? null : null
    // Refused before it runs when its time is over. That it isn't is for `execute` to say, the last part of
    // this write: the deadline is the sudo topic's.
    const denied = sudoGrantCode(request, principal, { argv: command.argv, cwd: command.cwd }, timeMs => tx.authorTimestampMs < timeMs)
    if (denied !== null) return { ok: false, code: `os:${denied}` }
  }

  const pkgRefs = packageRefs(state)
  const hasDynamicPkgs = Object.keys(pkgRefs).length > 0
  const pureMode = input.pure === true
  const cwd = command.cwd && command.cwd.startsWith('/') ? command.cwd : '/mnt'
  const shown = shownEnv(tx)
  if (shown === null) return { ok: false, code: 'os:shown_too_large' }
  const needsVote = sudo !== null ? [] : needVote(state, tx, ctx)
  const env = { ...commandEnv(state, { command, cwd, pkgRefs, account, principal, tx, sudo, self, needsVote, admin: isAdmin(tx, ctx), pure: pureMode }), ...shown }
  if (terminal) Object.assign(env, { CHRONOLOG_TERMINAL: '1', TERM: env.TERM ?? TERM })
  const args = command.argv !== undefined ? command.argv : ['sh', '-c', command.cmd]
  const ceiling = fuelCeiling(state, ctx, tx)
  const maxFuel = typeof input.maxFuel === 'number' && Number.isSafeInteger(input.maxFuel) && input.maxFuel > 0 ? Math.min(input.maxFuel, ceiling) : ceiling

  const inputTmpRoot = input.tmpRoot === undefined || input.tmpRoot === null ? undefined : (typeof input.tmpRoot === 'string' && CAS_REF_RE.test(input.tmpRoot) ? input.tmpRoot as CasRef : null)
  if (inputTmpRoot === null) return { ok: false, code: 'os:invalid_tmp_root' }
  const persistTmp = input.persistTmp === true || inputTmpRoot !== undefined

  const drive = ctx.topic(state.drive)
  const answer = derive<{ output: DerivedRun, reads: { entries?: ReadSet } | null }>({
    fn,
    reads: true,
    inputs: {
      args,
      env,
      ...(command.stdinBase64 !== undefined ? { stdinBase64: command.stdinBase64 } : command.stdin !== undefined ? { stdin: command.stdin } : {}),
      ...(inputTmpRoot !== undefined ? { tmpRoot: inputTmpRoot } : {}),
      ...(persistTmp ? { persistTmp: true } : {}),
      writes: [...writes, ...(self !== null && !pureMode && !needsVote.includes(EVERY_NAME) ? [self] : []), ...(pureMode ? [] : [SIGNALS_TOPIC]), ...(input.asks === true ? [SHOWN_TOPIC] : [])],
      // What its programs asked of the outside, and got (Chronolog docs/PROC_HTTP.md, "In a one-shot run")
      ...(input.answers !== undefined ? { answers: input.answers } : {}),
      ...(hasDynamicPkgs ? { packages: pkgRefs } : {}),
      ...(ctx.config && typeof ctx.config.chronologFs === 'object' && ctx.config.chronologFs !== null ? { chronologFs: ctx.config.chronologFs } : {}),
      // Every mounted file has its own inode: Clang tells headers apart by inode, and the image's
      // clang mounts libchronolog-posix's stdio.h ahead of wasi-libc's (#include_next).
      packageInodes: 'path-v1',
      timeMs: pureMode ? 0 : tx.clockMs,
      intentId: pureMode ? '0'.repeat(64) : tx.opId,
      maxFuel,
    },
    context: { drive, ...(!pureMode ? { accounts } : {}) },
  })
  // With `reads: true` derive answers `{ output, reads }` (reads null: more than a read set holds)
  const out = answer.output
  if (out.rejected !== undefined) return { ok: false, code: `os:${runnerCode(out.rejected)}` }
  // Nothing of the run applies: it is made again with the answer
  if (out.asks !== undefined) return { ok: true, keep: true, result: { opId: tx.opId, principal, user: account.user, asks: out.asks, result: null } }
  if (terminal && out.exitCode === NEEDS_TERMINAL) return { ok: false, code: 'os:needs_terminal' }

  const staged: Record<string, readonly StagedCommand[]> = out.writes && typeof out.writes === 'object' ? { ...out.writes } : {}
  const wanted = Object.hasOwn(staged, SHOWN_TOPIC) ? staged[SHOWN_TOPIC] : undefined
  if (wanted !== undefined && !writes.includes(SHOWN_TOPIC)) {
    // Nothing of the run applies: what it did was without these rows
    const wants = wantedRows(wanted)
    return wants === null ? { ok: false, code: 'os:invalid_want' } : { ok: true, keep: true, result: { opId: tx.opId, principal, user: account.user, wants, result: null } }
  }
  const user = sudo !== null ? 'root' : account.user
  let next = state
  let changes: Record<string, CasRef | null> | null = null
  if (self !== null && !writes.includes(self) && Object.hasOwn(staged, self)) {
    const changed = applyStagedPackages(state, staged[self], brought, tx, ctx, sudo)
    if (!changed.ok) return changed
    // Nothing of the run applies: the log may not have these packages
    if (changed.lacks.length > 0) return { ok: true, keep: true, result: {
      opId: tx.opId, principal, user, command: ranCommand(command), ...(sudo !== null ? { sudo } : {}), brings: changed.lacks,
      result: { exitCode: null, stdout: '', stderr: '', cwd, user, usage: out.usage ?? null } } }
    next = changed.state
    changes = changed.changes
    delete staged[self]
  }
  const undeclared = Object.keys(staged).find(t => t !== SIGNALS_TOPIC && !writes.includes(t))
  if (undeclared !== undefined) return { ok: false, code: 'os:undeclared_write', detail: undeclared }

  const driveCommands = Array.isArray(out.commands) ? out.commands : []
  // `applyDrive: false` leaves the drive as it was: a preview build that takes its outputs from the
  // answer (`unsaved`) and never needs them on the drive
  const saves = input.applyDrive !== false
  const applies = sendSignals(sending(state.drive, saves ? driveCommands : [], staged).applies ?? [])
  if (applies === null) return { ok: false, code: 'os:invalid_signal' }
  const result = {
    exitCode: out.exitCode,
    stdout: out.stdout ?? '',
    stderr: out.stderr ?? '',
    // A stream too large for the run's output is a blob it names (runOnOs reads it back).
    ...(typeof out.stdoutRef === 'string' ? { stdoutRef: out.stdoutRef } : {}),
    ...(typeof out.stderrRef === 'string' ? { stderrRef: out.stderrRef } : {}),
    cwd: out.cwd ?? '/',
    ...(typeof out.tmpRoot === 'string' ? { tmpRoot: out.tmpRoot } : {}),
    user,
    usage: out.usage ?? null,
    ...runReads(answer.reads),
  }
  // The run changes the state only for a new account or its packages; otherwise it stays as it
  // was, and runs on this OS go on at once (Chronolog docs/PARALLEL_FOLDS.md)
  const modifies = accounts !== state.accounts || nextUid !== state.nextUid || next !== state
  return {
    ok: true,
    ...(modifies ? { state: { ...next, accounts, nextUid } } : { keep: true }),
    result: {
      // This write's id, which the drive stamps on what it wrote
      opId: tx.opId,
      principal,
      user,
      command: ranCommand(command),
      ...(sudo !== null ? { sudo } : {}),
      ...(changes !== null ? { packages: changes } : {}),
      // The drive paths this run wrote (provenance: which command made a file)
      wrote: wrotePaths(driveCommands),
      ...(!saves && driveCommands.length > 0 ? { unsaved: driveCommands } : {}),
      result,
    },
    ...(applies.length > 0 ? { applies } : {}),
  }
}

export default {
  reduce(state: OsState | null | undefined, tx: RunTx, ctx: RunContext): OsOutcome {
    if (!state || state.format !== OS_TOPIC_FORMAT) return { ok: false, code: 'os:uninitialized' }
    if (!mayWrite(tx, ctx)) return { ok: false, code: 'os:not_owner' }
    const input = tx.payload
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, code: 'os:invalid_input' }

    if (tx.intent === 'exec') return execCommand(state, input, tx, ctx)
    if (tx.intent === 'run') return runCommand(state, input, tx, ctx)
    if (tx.intent === 'applyEnv') return applyEnvironment(state, input, tx, ctx)

    if (tx.intent === 'account') {
      const claimed = claimAccount(state, tx, ctx, input.name, { systemNames: SYSTEM_NAMES, codePrefix: 'os', sha256 })
      if (!claimed.ok) return { ok: false, code: (claimed.code as string) }
      // ok: the fields are set
      const { user, accounts, nextUid } = (claimed as Required<typeof claimed>)
      return { ok: true, state: { ...state, accounts, nextUid },
        ...sending(state.drive, [{ command: 'mkdir', arguments: { path: `/home/${user}`, recursive: true } }]) }
    }

    if (tx.intent === 'installPackage' || tx.intent === 'removePackage') return changePackage(state, tx.intent, input, tx, ctx)

    return { ok: false, code: 'os:unknown_command' }
  },

  query(state: OsState | null | undefined, q: OsQuery | null | undefined, ctx: RunContext) {
    if (!state) return null
    if (q?.query === 'jobs') {
      // The commands a terminal runs as foreground/external-effect jobs.
      const names = new Set([...Object.keys(isObject(ctx?.config?.jobs) ? ctx.config.jobs : {}),
        ...Object.entries(state.packages ?? {}).filter(([, p]) => typeof p?.job === 'string').map(([n]) => n)])
      const jobs: (string | { name: string, descriptor: CasRef })[] = []
      for (const name of [...names].sort()) {
        const job = jobOf(state, ctx?.config, name)
        if (job) jobs.push(q.includeDescriptors === true ? { name, descriptor: job.descriptor } : name)
      }
      return jobs
    }
    if (q?.query === 'jobCapabilities') {
      const names = new Set([...Object.keys(isObject(ctx?.config?.jobs) ? ctx.config.jobs : {}),
        ...Object.entries(state.packages ?? {}).filter(([, p]) => typeof p?.job === 'string').map(([n]) => n)])
      const out: Record<string, { effects: readonly string[], maxFuel?: number }> = {}
      for (const name of [...names].sort()) {
        const job = jobOf(state, ctx?.config, name)
        if (job === null) continue
        out[name] = { effects: job.effects ?? ['tty'], ...(job.maxFuel !== undefined ? { maxFuel: job.maxFuel } : {}) }
      }
      return out
    }
    if (q?.query === 'image') {
      // The digest of the image this OS runs (`upgradeOs` in os.ts); null before images had one.
      return typeof ctx?.config?.image === 'string' ? ctx.config.image : null
    }
    if (q?.query === 'processes') {
      return processesOf(Array.isArray(q.trees) ? q.trees : [], isObject(q.as) ? q.as : {},
        { stateOf: topic => ctx.topic(topic), accounts: state.accounts, sha256, principalOf: id => guestPrincipal(id, sha256) })
    }
    if (q?.query === 'environment') {
      return { packages: state.packages, policy: state.policy ?? {}, drive: state.drive,
        migration: state.migration ?? null, envRevision: state.envRevision ?? 0, keepsRequiredBy: true, processes: ctx.config?.procs ?? 'procs' }
    }
    if (q && typeof q === 'object' && q.query === 'result') {
      const kept = (runsKept(ctx) as KeptRun[])
      return (typeof q.opId === 'string' ? kept.find(r => r.opId === q.opId) : kept.find(r => r.operationId === q.operationId)) ?? null
    }
    if (q && typeof q === 'object' && q.query === 'wrote') {
      const { path } = q
      if (typeof path !== 'string') return []
      return (runsKept(ctx) as KeptRun[]).filter(r => r.wrote?.includes(path)).reverse()
    }
    if (q && typeof q === 'object' && q.query === 'describe') {
      return {
        format: TOOL_CONTRACT_FORMAT,
        kind: 'wasm-os',
        profile: 'wasi-proc-v3',
        runtime: 'chronolog-shell/cposix-v1',
        drive: state.drive,
        capabilities: ['vfs', 'sql', 'source', 'cas', 'git', 'spawn'],
        builtins: [
          'sh', 'git', 'chronolog', 'pkg', 'ls', 'cat', 'echo', 'printf', 'mkdir', 'rm', 'cp', 'mv',
          'touch', 'head', 'tail', 'wc', 'grep', 'rg', 'awk', 'xargs', 'sort', 'uniq', 'tr',
          'cut', 'tee', 'find', 'stat', 'diff', 'sed', 'jq', 'sha256sum', 'sha1sum', 'base64',
          'test', 'uname', 'whoami', 'sudo', 'eval', 'patch', 'cmp', 'comm', 'realpath',
          'tar', 'gzip', 'gunzip', 'zcat', 'zstd', 'unzstd', 'zstdcat',
        ],
        packages: Object.entries(state.packages || {}).map(([name, info]) => ({
          name,
          ref: info.ref,
          description: info.description ?? null,
          schema: info.schema ?? null,
        })),
        commands: {
          run: {
            description: 'Execute a shell command or argv invocation in deterministic Wasm over /mnt, /pkg, /tmp and chronolog_proc',
            inputSchema: {
              type: 'object',
              properties: {
                command: {
                  type: 'object',
                  properties: {
                    cmd: { type: 'string' },
                    argv: { type: 'array', items: { type: 'string' } },
                    cwd: { type: 'string' },
                    env: { type: 'object' },
                    stdin: { type: 'string' },
                  },
                },
                writes: { type: 'array', items: { type: 'string' } },
              },
              required: ['command'],
            },
          },
          exec: {
            description: 'Start a terminal program as a foreground resumable job in the OS process tree',
          },
          account: {
            description: 'Claim a named Unix account and create its home directory',
          },
          installPackage: {
            description: 'Hot-install an immutable CAS Wasm binary or package at /pkg/<name> (zero reboots)',
          },
          removePackage: {
            description: 'Remove a previously installed /pkg/<name> package',
          },
          applyEnv: { description: 'Apply an admin-approved package diff and OS policy atomically' },
        },
        supportsBranchPreview: true,
      }
    }
    return {
      format: state.format,
      drive: state.drive,
      accounts: state.accounts,
      packages: state.packages,
      results: runsKept(ctx),
    }
  },
}
