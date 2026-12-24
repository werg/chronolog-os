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
//!   `{ ref, description?, schema?, requiredBy? }`, the last why it is there (package-needs.mjs)
//! - `run { command: { cmd | argv, stdin?, stdinBase64?, cwd?, env?, name? }, writes?, maxFuel?, applyDrive?, terminal? }`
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
//! `run { terminal: true }` is a program somebody starts in a terminal without knowing whether it will
//! ask them something. A run is faster than a job and its calls nest deeper, so it is one until the
//! program turns to its input: then nothing of it applies (`os:needs_terminal`) and it starts again as
//! a job. The program says so by the exit code NEEDS_TERMINAL, which no command ends with by itself.
//!
//! A run's fuel is the OS's ceiling (the policy's, or `config.maxFuel`; without either 1,000 G for a
//! member and 100 G for a visitor) unless the run asks for less, and its memory the descriptor's. Within them each program has its package's own limits
//! (`tool.limits`, pinned by the package ref), wherever it starts: the C/C++ toolchain's 256 MiB
//! and 20 G fuel apply to `cc` run by the shell, by make or by pip alike.
//!
//! The image (this reducer, its descriptor and job builds) is the binding's, not
//! the state's: an upgrade binds the topic again (`upgradeOs` in os.mjs, the log's `bind` right),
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
//! may stage `installPackage {name, ref, description?}` and `removePackage {name}` to this topic
//! (`chronolog pkg install|remove`). Its drive and other staged writes still apply as the signer.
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
//! - `{ query: 'describe' }` — unified `chronolog-tool/v1` descriptor for humans and agents

import { read as blobRead, size as blobSize } from 'chronolog:blob'
import { derive } from 'chronolog:derive'
import { sha256 } from 'chronolog:crypto'
import { get as prollyGet } from 'chronolog:prolly'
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
} from './accounts.mjs'

/** @import { CasRef, DriveRead, JsonObject, JobMap, KeptRun, OsAccount, OsConfig, OsPackage, OsPolicy, OsState, PackageRefs, PermissionRule, ProcPermissions, RanCommand, Refusal, RunCommand, RunUsage, SentCommands, StagedCommand, Tty } from './shapes.mjs' */
/** @typedef {import('./shapes.mjs').OsTx<Record<string, unknown>>} RunTx */
/** @typedef {import('./shapes.mjs').OsContext<OsConfig | undefined>} RunContext */
/**
 * What a command answers: the state after it, or `keep` for the state as it was; a run's record as
 * `result`; and the commands it sends to other topics.
 * @typedef {Refusal | { ok: true, state?: OsState, keep?: true, result?: import('./shapes.mjs').RunRecord, applies?: SentCommands[] }} OsOutcome
 */
/** @typedef {Record<string, { kind: unknown, contentRef?: unknown, size?: unknown, target?: unknown } | null>} ReadSet what a derivation looked up on its drive, by path */
/**
 * What the shell derivation answers: a refusal code, or how the command ended and what it asks to write.
 * @typedef {object} DerivedRun
 * @property {string} [rejected]
 * @property {number} exitCode
 * @property {string} [stdout]
 * @property {string} [stderr]
 * @property {CasRef} [stdoutRef]
 * @property {CasRef} [stderrRef]
 * @property {string} [cwd]
 * @property {RunUsage} [usage]
 * @property {readonly StagedCommand[]} [commands] for the drive
 * @property {Record<string, readonly StagedCommand[]>} [writes] for other topics
 */
/** @typedef {Record<string, unknown> & { query?: string, path?: string, opId?: string, operationId?: string, includeDescriptors?: boolean }} OsQuery */
/** @typedef {{ descriptor: CasRef, argv: readonly string[], env: Readonly<Record<string, string>>, maxFuel?: number, effects?: readonly string[] }} Job a checked job build */

export const OS_TOPIC_FORMAT = 'chronolog-os/v1'
export const TOOL_CONTRACT_FORMAT = 'chronolog-tool/v1'
export { FIRST_UID, RESULTS_KEPT } from './accounts.mjs'

/**
 * The fuel of one slice of a job (its quantum): a job compiled with `polls: 'io+fuel'` stops after
 * it, so a program that never waits returns to the terminal between slices and Ctrl-C ends it at
 * the next one. PROVISIONAL until measured: about a second of a browser's metered Wasm.
 */
export const JOB_SLICE_FUEL = 1_000_000_000
const WRITE_TOPIC_RE = /^(?:db|sql|source|wm|mail|sudo|procs)(\/[A-Za-z0-9_.-]+)?$/u
const CUSTOM_WRITE_TOPIC_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}(?:\/[A-Za-z0-9_.-]{1,64})*$/u
const FORBIDDEN_WRITE_TOPIC = (/** @type {string} */ t) => t === 'vfs' || t === 'effects' || t.startsWith('os/') || t.startsWith('vm/')
// A package or command name, as the kernel accepts it: `c++` and `clang++` are names.
const PKG_NAME_RE = /^[A-Za-z0-9._+-]{1,64}$/u
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u
/** Beyond the 8 bits of an exit code (packages/wasm-os/crates/chronolog-js/quickjs_main.c). */
const NEEDS_TERMINAL = 65536
const RESERVED_ENV = new Set(['USER', 'UID', 'HOME', 'PWD', 'PATH', 'CHRONOLOG_PACKAGES', 'CHRONOLOG_PACKAGE_NEEDS', 'CHRONOLOG_ACCOUNTS', 'CHRONOLOG_PRINCIPAL',
  'CHRONOLOG_IDENTITY', 'CHRONOLOG_OS_TOPIC', 'CHRONOLOG_TERMINAL', 'SUDO_USER', 'SUDO_UID'])
/** @param {unknown} name @returns {name is string} */
const isMount = name => typeof name === 'string' && PKG_NAME_RE.test(name) &&
  name !== '.' && name !== '..' && !Object.prototype.hasOwnProperty.call(Object.prototype, name)
/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v)
/** In `requiredBy`: somebody asked for the package itself (package-needs.mjs). */
const ASKED = '*'
const MAX_REQUIRED_BY = 512
/** Why a package is installed (package-needs.mjs): names of packages, and ASKED. @param {unknown} v @returns {v is string[]} */
const isRequiredBy = v => Array.isArray(v) && v.length > 0 && v.length <= MAX_REQUIRED_BY && v.every(by => by === ASKED || isMount(by))
const COMMAND_FIELDS = new Set(['cmd', 'argv', 'stdin', 'stdinBase64', 'cwd', 'env', 'name'])
const EXEC_FIELDS = new Set(['command', 'pid', 'tty', 'permissions', 'writes'])
const PID_RE = /^[A-Za-z0-9._-]{1,64}$/u
const PERMISSION_KEYS = ['compute', 'deliver', 'signal', 'fork']
/** @type {ReadonlySet<unknown>} */
const PERMISSION_RULES = new Set(['owner', 'writers', 'anyone'])
// What a run's rejection may record. Chronolog's runner turns an unexpected exception in a quantum
// into `wasi:<its message, lowercased>`, and engines word those differently (V8 "maximum call
// stack size exceeded", Firefox "too much recursion"), so an engine's text would make replicas
// record different outcomes. A runner code is one lowercase word; anything else is one fixed code.
const RUNNER_CODE_RE = /^wasi:[a-z][a-z0-9_]{0,63}$/u
export const runnerCode = (/** @type {unknown} */ rejected) => typeof rejected === 'string' && RUNNER_CODE_RE.test(rejected) ? rejected : 'wasi:quantum_failed'
/** @type {Readonly<ProcPermissions>} */
const JOB_PERMISSIONS = Object.freeze({ compute: 'owner', deliver: 'owner', signal: 'owner', fork: 'owner' })

/** How many paths a run's `wrote` keeps. */
const WROTE_KEPT = 64

/** The drive paths a run's write list touches, sorted, once each, at most WROTE_KEPT (its `wrote`). @param {readonly StagedCommand[]} commands */
function wrotePaths(commands) {
  /** @type {Set<string>} */
  const paths = new Set()
  for (const c of Array.isArray(commands) ? commands : []) {
    /** @type {Record<string, unknown>} */
    const args = c && typeof c.arguments === 'object' && c.arguments !== null ? c.arguments : {}
    for (const path of [args.path, args.from, args.to]) if (typeof path === 'string' && path.startsWith('/')) paths.add(path)
  }
  return [...paths].sort().slice(0, WROTE_KEPT)
}

/**
 * What a run names to stage a file's mode (`chmod`, chronolog-shell's access.rs): WASI cannot change
 * one, so the program hands it over as a topic write. No topic has this name.
 */
const DRIVE_MODES = '/mnt'

/**
 * Whether a run's `delete` takes the drive path `path`. One with `paths` takes what that list
 * (`chronolog-path-list/v1`) names below its path, and leaves the rest of the folder.
 * @param {{ path?: unknown, paths?: unknown } | null | undefined} args
 * @returns {(path: string) => boolean}
 */
function deleted(args) {
  const dir = args?.path
  if (typeof dir !== 'string') return () => false
  if (typeof args?.paths !== 'string') return path => path === dir || path.startsWith(dir + '/')
  const bytes = blobRead(args.paths, 0, blobSize(args.paths) ?? 0)
  let text = ''
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode.apply(null, /** @type {any} */ (bytes.subarray(at, at + 8192)))
  const base = dir === '/' ? '/' : dir + '/'
  const gone = new Set(JSON.parse(text).paths.map((/** @type {string} */ name) => base + name))
  return path => {
    for (let at = path; at !== ''; at = at.slice(0, at.lastIndexOf('/'))) if (gone.has(at)) return true
    return false
  }
}

/**
 * The drive commands for the modes a run staged, the last for each path; null when it staged
 * anything else there. They go after the run's files. A file that is not there at the end would
 * refuse the whole apply (`vfs:not_found`), so what the run is seen to have left without one is dropped.
 * A run that read too much to say what (`reads` null) is seen by the drive it started from.
 * @param {unknown} entries @param {Array<Record<string, any>>} commands @param {ReadSet | null | undefined} reads
 * @param {{ treeRoot?: string | null } | null | undefined} drive
 */
function modeCommands(entries, commands, reads, drive) {
  /** @type {Map<string, number>} */
  const modes = new Map()
  for (const entry of Array.isArray(entries) ? entries : [null]) {
    const { path, mode } = entry?.command === 'chmod' ? entry.arguments ?? {} : {}
    if (typeof path !== 'string' || !path.startsWith('/')) return null
    if (mode === null) modes.delete(path)
    else if (Number.isSafeInteger(mode) && mode >= 0 && mode <= 0o7777) modes.set(path, mode)
    else return null
  }
  if (modes.size === 0) return []
  const removes = commands.map(c => c.command === 'delete' ? deleted(c.arguments) : null)
  /** @param {string} path @param {unknown} dir */
  const within = (path, dir) => typeof dir === 'string' && (path === dir || path.startsWith(dir + '/'))
  /** @param {string} path */
  const there = path => {
    let known = reads ? !Object.hasOwn(reads, path) || reads[path] !== null
      : typeof drive?.treeRoot === 'string' && prollyGet(drive.treeRoot, path) !== null
    for (const [i, { command, arguments: args }] of commands.entries()) {
      if (command === 'delete' ? removes[i]?.(path) : command === 'move' && within(path, args?.from)) known = false
      else if (command === 'move' ? within(path, args?.to) : command === 'writeTree' ? within(path, args?.path) : args?.path === path) known = true
    }
    return known
  }
  return [...modes].filter(([path]) => there(path)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, mode]) => ({ command: 'chmod', arguments: { path, mode } }))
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
 * @param {{ entries?: ReadSet | null } | null | undefined} readSet
 * @returns {{ reads?: Record<string, DriveRead | null>, readsOver?: number | true }}
 */
function runReads(readSet) {
  const entries = readSet && typeof readSet.entries === 'object' && readSet.entries !== null ? readSet.entries : null
  if (entries === null) return { readsOver: true }
  const paths = Object.keys(entries).filter(p => p.startsWith('/')).sort()
  if (paths.length > READS_KEPT) return { readsOver: paths.length }
  /** @param {ReadSet[string]} e @returns {DriveRead | null} */
  const found = e => (e === null || typeof e !== 'object' ? null : {
    kind: String(e.kind), contentRef: typeof e.contentRef === 'string' ? e.contentRef : null, size: Number.isSafeInteger(e.size) ? Number(e.size) : 0,
    ...(typeof e.target === 'string' ? { target: e.target } : {}),
  })
  /** @type {Record<string, DriveRead | null>} */
  const reads = {}
  for (const p of paths) reads[p === '/' ? '/mnt' : `/mnt${p}`] = found(entries[p])
  return { reads }
}

/** @param {unknown} v @returns {v is Record<string, string>} */
const isStringMap = v => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string')
/** @param {Record<string, string> | undefined} raw */
function sanitizeCallerEnv(raw) {
  if (!raw) return {}
  /** @type {Record<string, string>} */
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!RESERVED_ENV.has(k) && /^[A-Za-z_][A-Za-z_0-9]*$/u.test(k)) out[k] = v
  }
  return out
}

/** @param {import('./accounts.mjs').AccountTx} tx */
export function signerPrincipal(tx) {
  return resolveSignerPrincipal(tx, sha256)
}

/** @param {RunContext} ctx */
function descriptorOf(ctx) {
  const list = ctx.config && ctx.config.derive && ctx.config.derive.descriptors
  return Array.isArray(list) && typeof list[0] === 'string' ? list[0] : null
}

const standardWriteTopic = (/** @type {string} */ t) => WRITE_TOPIC_RE.test(t)
const customWriteTopic = (/** @type {string} */ t) => CUSTOM_WRITE_TOPIC_RE.test(t) && !FORBIDDEN_WRITE_TOPIC(t)

/**
 * @param {unknown} input
 * @returns {({ argv: readonly string[], cmd?: undefined } | { argv?: undefined, cmd: string }) & Omit<RunCommand, 'argv' | 'cmd'> | null}
 */
function commandOf(input) {
  const c = /** @type {RunCommand | null | undefined} */ (input) // each field is checked below
  if (!c || typeof c !== 'object' || Object.keys(c).some(k => !COMMAND_FIELDS.has(k))) return null
  const argv = Array.isArray(c.argv) && c.argv.length > 0 && c.argv.every(a => typeof a === 'string') ? c.argv : null
  if (argv === null && typeof c.cmd !== 'string') return null
  if (c.stdin !== undefined && typeof c.stdin !== 'string') return null
  if (c.stdinBase64 !== undefined && typeof c.stdinBase64 !== 'string') return null
  if (c.cwd !== undefined && typeof c.cwd !== 'string') return null
  if (c.env !== undefined && !isStringMap(c.env)) return null
  if (c.name !== undefined && typeof c.name !== 'string') return null
  return {
    ...(argv !== null ? { argv } : { cmd: /** @type {string} */ (c.cmd) }),
    ...(c.stdin !== undefined ? { stdin: c.stdin } : {}),
    ...(c.stdinBase64 !== undefined ? { stdinBase64: c.stdinBase64 } : {}),
    ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
    ...(c.env !== undefined ? { env: c.env } : {}),
    ...(c.name !== undefined ? { name: c.name } : {}),
  }
}

/** @param {unknown} policy @returns {policy is OsPolicy} */
function validPolicy(policy, limit = MEMBER_MAX_FUEL) {
  if (!isObject(policy) || Object.keys(policy).some(k => !['maxFuel', 'writes', 'env'].includes(k))) return false
  const { maxFuel, writes, env } = policy
  if (maxFuel !== undefined && (typeof maxFuel !== 'number' || !Number.isSafeInteger(maxFuel) || maxFuel < 1 || maxFuel > limit)) return false
  if (writesOf(writes, customWriteTopic) === null) return false
  if (env !== undefined && (!isStringMap(env) || Object.keys(env).some(k => !/^[A-Za-z_][A-Za-z_0-9]*$/u.test(k)))) return false
  return true
}

/**
 * A package somebody installs by itself. What needs the one it replaces needs it too.
 * @param {{ ref: CasRef, description?: unknown, schema?: unknown, job?: unknown }} input @param {OsPackage | undefined} prior
 * @param {RunTx} tx @param {{ sudo?: string }} [extra] @returns {OsPackage}
 */
function packageEntry(input, prior, tx, extra = {}) {
  return {
    ref: input.ref,
    ...(prior?.requiredBy ? { requiredBy: [...new Set([ASKED, ...prior.requiredBy])].sort() } : {}),
    ...(typeof input.description === 'string' ? { description: input.description } : {}),
    ...(input.schema && typeof input.schema === 'object' ? { schema: /** @type {JsonObject} */ (input.schema) } : {}),
    ...(typeof input.job === 'string' ? { job: input.job } : {}),
    addedBy: signerPrincipal(tx),
    addedAtMs: tx.authorTimestampMs,
    ...extra,
  }
}

// A root run's staged package changes, applied in order to this topic's own package map.
/**
 * @param {Record<string, OsPackage>} packages
 * @param {readonly (StagedCommand | null)[]} writes
 * @param {RunTx} tx
 * @param {string} sudo
 * @returns {Refusal | { ok: true, packages: Record<string, OsPackage> }}
 */
function applyRootPackages(packages, writes, tx, sudo) {
  const next = { ...packages }
  for (const write of writes) {
    const args = write?.arguments
    if (!write || !isObject(args) || !isMount(args.name)) return { ok: false, code: 'os:invalid_package_name' }
    if (write.command === 'installPackage') {
      if (Object.keys(args).some(k => !['name', 'ref', 'description'].includes(k)) ||
          typeof args.ref !== 'string' || !CAS_REF_RE.test(args.ref) ||
          (args.description !== undefined && typeof args.description !== 'string')) return { ok: false, code: 'os:invalid_package_ref' }
      next[args.name] = packageEntry({ ...args, ref: args.ref }, next[args.name], tx, { sudo })
    } else if (write.command === 'removePackage') {
      if (Object.keys(args).length !== 1 || !Object.hasOwn(next, args.name)) return { ok: false, code: 'os:unknown_package' }
      delete next[args.name]
    } else {
      return { ok: false, code: 'os:invalid_package_write' }
    }
  }
  return { ok: true, packages: next }
}

// Validate every mount against the same prior state. No partial changes on a stale diff.
/** @param {OsState} state @param {Record<string, unknown>} input @param {RunTx} tx @param {RunContext} ctx @returns {OsOutcome} */
function applyEnvironment(state, input, tx, ctx) {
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
      ...(isObject(item.schema) ? { schema: /** @type {JsonObject} */ (item.schema) } : {}),
      ...(item.requiredBy !== undefined ? { requiredBy: item.requiredBy } : {}),
    }
  }
  for (const name of remove) delete packages[name]
  /** @type {StagedCommand[]} */
  const commands = []
  for (const [path, text] of Object.entries(seeds)) {
    if (!path.startsWith('/mnt/') || path.split('/').slice(2).some(p => !p || p === '.' || p === '..' || p.includes('\0'))) {
      return { ok: false, code: 'os:invalid_seed_path' }
    }
    commands.push({ command: 'writeFile', arguments: { path: path.slice(4), text, expectedVersion: 0, onConflict: 'reject' } })
  }
  return { ok: true, state: {
    ...state, packages, envRevision: (state.envRevision ?? 0) + 1,
    ...(policy !== undefined ? { policy: /** @type {OsPolicy} */ (policy) } : {}),
    ...(migration !== undefined ? { migration: /** @type {string} */ (migration) } : {}),
  }, ...sending(state.drive, commands) }
}

// Layer order: caller env (lowest, reserved keys stripped) < admin policy.env < system identity & package map (highest).
/**
 * @typedef {object} CommandEnvOptions
 * @property {{ env?: Record<string, string> }} command
 * @property {string} cwd
 * @property {PackageRefs} pkgRefs
 * @property {OsAccount} account
 * @property {string} principal
 * @property {RunTx} tx
 * @property {string | null} sudo the approved request of a root run
 * @property {string | null} self this topic, for a root run
 * @property {boolean} pure nothing of who runs it or when
 */
/** @param {OsState} state @param {CommandEnvOptions} options */
function commandEnv(state, { command, cwd, pkgRefs, account, principal, tx, sudo, self, pure }) {
  const hasDynamicPkgs = Object.keys(pkgRefs).length > 0
  // Why packages are there, for `pkg remove`; nothing for those only asked for
  const needs = Object.fromEntries(Object.entries(state.packages ?? {}).filter(([, p]) => p?.requiredBy).map(([name, p]) => [name, p.requiredBy]))
  /** @type {Record<string, string>} */
  const env = pure
    ? {
        ...sanitizeCallerEnv(command.env),
        ...state.policy?.env,
        PWD: cwd,
        PATH: OS_PATH,
        ...(hasDynamicPkgs ? { CHRONOLOG_PACKAGES: JSON.stringify(pkgRefs) } : {}),
      }
    : {
        ...sanitizeCallerEnv(command.env),
        ...state.policy?.env,
        ...(sudo !== null
          ? { USER: 'root', UID: '0', HOME: '/root', SUDO_USER: account.user, SUDO_UID: String(account.uid), CHRONOLOG_OS_TOPIC: /** @type {string} */ (self) }
          : { USER: account.user, UID: String(account.uid), HOME: `/mnt/home/${account.user}` }),
        ...(Object.keys(needs).length ? { CHRONOLOG_PACKAGE_NEEDS: JSON.stringify(needs) } : {}),
        CHRONOLOG_PRINCIPAL: principal,
        CHRONOLOG_IDENTITY: identityKind(tx),
        PWD: cwd,
        PATH: OS_PATH,
        ...(hasDynamicPkgs ? { CHRONOLOG_PACKAGES: JSON.stringify(pkgRefs) } : {}),
      }
  delete env.CHRONOLOG_ACCOUNTS
  return env
}

/** @param {OsState} state */
function packageRefs(state) {
  /** @type {PackageRefs} */
  const pkgRefs = {}
  for (const [k, v] of Object.entries(state.packages ?? {})) if (v && typeof v.ref === 'string') pkgRefs[k] = v.ref
  return pkgRefs
}

/**
 * The most fuel this run may use: the policy's number, else the binding's, else by who signed the
 * write. All of it is in the log, so every device that runs it applies the same one.
 * @param {OsState} state @param {RunContext} ctx @param {RunTx} tx
 */
function fuelCeiling(state, ctx, tx) {
  return state.policy?.maxFuel ?? ctx.config?.maxFuel ?? (identityKind(tx) === 'member' ? MEMBER_MAX_FUEL : GUEST_MAX_FUEL)
}

/**
 * The job build of a terminal program: an installed package's own (`job`), else the image's
 * (`config.jobs[name]`). An image entry is a descriptor ref or `{ descriptor, argv?, env?, maxFuel? }`:
 * `argv` replaces the command name (a launcher such as `ipython` → `python3 -m chronolog_ipython`),
 * `env` is the program's own environment under the account's, and `maxFuel` is the program's own
 * per-input budget, set by whoever bound the OS.
 * @param {{ packages?: Record<string, OsPackage> }} state
 * @param {{ jobs?: JobMap } | undefined} config
 * @param {unknown} program
 * @returns {Job | null}
 */
export function jobOf(state, config, program) {
  const name = typeof program === 'string' && program.startsWith('/pkg/') ? program.slice(5) : program
  if (!isMount(name)) return null
  const installed = state.packages && Object.hasOwn(state.packages, name) ? state.packages[name] : null
  const raw = installed ? installed.job : isObject(config?.jobs) && Object.hasOwn(config.jobs, name) ? config.jobs[name] : undefined
  /** @type {Partial<import('./shapes.mjs').JobSpec> | undefined} */
  const entry = typeof raw === 'string' ? { descriptor: raw } : raw
  if (!isObject(entry) || typeof entry.descriptor !== 'string' || !CAS_REF_RE.test(entry.descriptor)) return null
  if (entry.argv !== undefined && !(Array.isArray(entry.argv) && entry.argv.length > 0 && entry.argv.every(a => typeof a === 'string'))) return null
  if (entry.maxFuel !== undefined && !(Number.isSafeInteger(entry.maxFuel) && entry.maxFuel > 0)) return null
  if (entry.env !== undefined && !(isObject(entry.env) && Object.values(entry.env).every(v => typeof v === 'string'))) return null
  if (entry.effects !== undefined && !(Array.isArray(entry.effects) && entry.effects.every(e => typeof e === 'string'))) return null
  return { descriptor: entry.descriptor, argv: entry.argv ?? [name], env: entry.env ?? {},
    ...(entry.maxFuel !== undefined ? { maxFuel: entry.maxFuel } : {}),
    ...(entry.effects !== undefined ? { effects: entry.effects } : {}) }
}

/** @param {unknown} raw @returns {Readonly<ProcPermissions> | null} */
function jobPermissions(raw) {
  if (raw === undefined) return JOB_PERMISSIONS
  if (!isObject(raw) || Object.keys(raw).some(k => !PERMISSION_KEYS.includes(k))) return null
  const out = { ...JOB_PERMISSIONS }
  for (const [k, rule] of Object.entries(raw)) {
    if (!PERMISSION_RULES.has(rule)) return null
    out[/** @type {keyof ProcPermissions} */ (k)] = /** @type {PermissionRule} */ (rule)
  }
  return out
}

/** @param {OsState} state @param {Record<string, unknown>} input @param {RunTx} tx @param {RunContext} ctx @returns {OsOutcome} */
function execCommand(state, input, tx, ctx) {
  if (Object.keys(input).some(k => !EXEC_FIELDS.has(k))) return { ok: false, code: 'os:invalid_exec' }
  const command = commandOf(input.command)
  if (command === null || command.argv === undefined || command.argv.length > 256 ||
      command.stdin !== undefined || command.stdinBase64 !== undefined) return { ok: false, code: 'os:invalid_command' }
  if (typeof input.pid !== 'string' || !PID_RE.test(input.pid)) return { ok: false, code: 'os:invalid_pid' }
  const tty = /** @type {Partial<Tty> | undefined} */ (input.tty)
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

  const resolved = resolveAccountForRun(state, tx, ctx, command.name, { systemNames: SYSTEM_NAMES, codePrefix: 'os', sha256 })
  if (!resolved.ok) return { ok: false, code: /** @type {string} */ (resolved.code) }
  // ok: the fields are set
  const { principal, accounts, nextUid, account } = /** @type {Required<typeof resolved>} */ (resolved)
  const cwd = command.cwd && command.cwd.startsWith('/') ? command.cwd : '/mnt'
  const pkgRefs = packageRefs(state)
  // The program's own environment (a launcher's PYTHONHOME, say), under the account's.
  const env = { ...job.env, ...commandEnv(state, { command, cwd, pkgRefs, account, principal, tx, sudo: null, self: null, pure: false }) }
  // A job runs in slices until it waits or exits. Each input gets the whole budget (per-transition):
  // past it the input is refused and the process stays at its last checkpoint. Between slices it
  // is yielded, the device's scheduler steps it, and a signal (Ctrl-C) lands at the boundary.
  const maxFuel = job.maxFuel ?? fuelCeiling(state, ctx, tx)
  const spawn = {
    pid: input.pid, descriptorRef: job.descriptor, lifecycle: 'resident', entry: '_start', wasi: true,
    argv, env, cwd, tty: { cols: tty.cols, rows: tty.rows },
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel, quantumFuel: Math.min(maxFuel, JOB_SLICE_FUEL) },
    permissions, runFirstQuantum: true,
    // Installed packages, mounted at /pkg over the image's, which the job's descriptor pins.
    packages: pkgRefs,
    ...(writes.length > 0 ? { capabilities: { topicWrites: [...new Set([state.drive, ...writes])].sort() } } : {}),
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

/** @param {OsState} state @param {Record<string, unknown>} input @param {RunTx} tx @param {RunContext} ctx @returns {OsOutcome} */
function runCommand(state, input, tx, ctx) {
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

  const resolved = resolveAccountForRun(state, tx, ctx, command.name, { systemNames: SYSTEM_NAMES, codePrefix: 'os', sha256 })
  if (!resolved.ok) return { ok: false, code: /** @type {string} */ (resolved.code) }
  // ok: the fields are set
  const { principal, accounts, nextUid, account } = /** @type {Required<typeof resolved>} */ (resolved)

  // Root by consensus: decided from the prior sudo state before anything runs.
  const sudo = sudoExecution(tx, ctx.config?.sudo)
  const self = sudo === null ? null : tx.updates[tx.updateIndex]?.topic
  if (sudo !== null) {
    if (input.pure === true || tx.updateIndex !== 0 || typeof self !== 'string' || !self.startsWith('os/')) {
      return { ok: false, code: 'os:sudo_execute_outside_run' }
    }
    const requests = /** @type {import('./os-services-topic.mjs').SudoState | undefined} */ (ctx.topic(/** @type {string} */ (ctx.config?.sudo)))?.requests
    const request = requests && Object.hasOwn(requests, sudo) ? requests[sudo] : null
    // Refused before it runs when its time is over. That it isn't is for `execute` to say, the last part of
    // this write: the deadline is the sudo topic's.
    const denied = sudoGrantCode(request, principal, { argv: command.argv, cwd: command.cwd }, timeMs => tx.authorTimestampMs < timeMs)
    if (denied !== null) return { ok: false, code: `os:${denied}` }
  }

  const pkgRefs = packageRefs(state)
  const hasDynamicPkgs = Object.keys(pkgRefs).length > 0
  const pureMode = input.pure === true
  const cwd = command.cwd && command.cwd.startsWith('/') ? command.cwd : '/mnt'
  const env = commandEnv(state, { command, cwd, pkgRefs, account, principal, tx, sudo, self, pure: pureMode })
  if (terminal) env.CHRONOLOG_TERMINAL = '1'
  const args = command.argv !== undefined ? command.argv : ['sh', '-c', command.cmd]
  const ceiling = fuelCeiling(state, ctx, tx)
  const maxFuel = typeof input.maxFuel === 'number' && Number.isSafeInteger(input.maxFuel) && input.maxFuel > 0 ? Math.min(input.maxFuel, ceiling) : ceiling

  const drive = ctx.topic(state.drive)
  const answer = derive({
    fn,
    reads: true,
    inputs: {
      args,
      env,
      cwd,
      ...(command.stdinBase64 !== undefined ? { stdinBase64: command.stdinBase64 } : command.stdin !== undefined ? { stdin: command.stdin } : {}),
      writes: [...writes, DRIVE_MODES, ...(sudo !== null ? [self] : [])],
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
  const out = /** @type {DerivedRun} */ (answer.output)
  if (out.rejected !== undefined) return { ok: false, code: `os:${runnerCode(out.rejected)}` }
  if (terminal && out.exitCode === NEEDS_TERMINAL) return { ok: false, code: 'os:needs_terminal' }

  /** @type {Record<string, readonly StagedCommand[]>} */
  const staged = out.writes && typeof out.writes === 'object' ? { ...out.writes } : {}
  const modes = modeCommands(staged[DRIVE_MODES] ?? [], Array.isArray(out.commands) ? out.commands : [], answer.reads?.entries,
    /** @type {{ treeRoot?: string | null } | null | undefined} */ (drive))
  if (modes === null) return { ok: false, code: 'os:invalid_mode' }
  delete staged[DRIVE_MODES]
  let packages = state.packages
  if (sudo !== null && self && Object.hasOwn(staged, self)) {
    const changed = applyRootPackages(state.packages ?? {}, Array.isArray(staged[self]) ? staged[self] : [null], tx, sudo)
    if (!changed.ok) return changed
    packages = changed.packages
    delete staged[self]
  }
  const undeclared = Object.keys(staged).find(t => !writes.includes(t))
  if (undeclared !== undefined) return { ok: false, code: 'os:undeclared_write', detail: undeclared }
  const user = sudo !== null ? 'root' : account.user

  const ran = command.argv !== undefined ? { argv: command.argv } : { cmd: command.cmd }
  const driveCommands = [...(Array.isArray(out.commands) ? out.commands : []), ...modes]
  // `applyDrive: false` leaves the drive as it was: a preview build that takes its outputs from the
  // answer (`unsaved`) and never needs them on the drive
  const saves = input.applyDrive !== false
  const result = {
    exitCode: out.exitCode,
    stdout: out.stdout ?? '',
    stderr: out.stderr ?? '',
    // A stream too large for the run's output is a blob it names (runOnOs reads it back).
    ...(typeof out.stdoutRef === 'string' ? { stdoutRef: out.stdoutRef } : {}),
    ...(typeof out.stderrRef === 'string' ? { stderrRef: out.stderrRef } : {}),
    cwd: typeof out.cwd === 'string' && out.cwd.startsWith('/') ? out.cwd : cwd,
    user,
    usage: out.usage ?? null,
    ...runReads(answer.reads),
  }
  // The run changes the state only for a new account or root's packages; otherwise it stays as it
  // was, and runs on this OS go on at once (Chronolog docs/PARALLEL_FOLDS.md)
  const changes = accounts !== state.accounts || nextUid !== state.nextUid || packages !== state.packages
  return {
    ok: true,
    ...(changes ? { state: {
      ...state,
      accounts,
      nextUid,
      ...(packages !== state.packages ? { packages } : {}),
    } } : { keep: true }),
    result: {
      // This write's id, which the drive stamps on what it wrote
      opId: tx.opId,
      principal,
      user,
      command: { ...ran, ...(command.cwd !== undefined ? { cwd: command.cwd } : {}) },
      ...(sudo !== null ? { sudo } : {}),
      // The drive paths this run wrote (provenance: which command made a file)
      wrote: wrotePaths(driveCommands),
      ...(!saves && driveCommands.length > 0 ? { unsaved: driveCommands } : {}),
      result,
    },
    ...sending(state.drive, saves ? driveCommands : [], staged),
  }
}

export default {
  /** @param {OsState | null | undefined} state @param {RunTx} tx @param {RunContext} ctx @returns {OsOutcome} */
  reduce(state, tx, ctx) {
    if (!state || state.format !== OS_TOPIC_FORMAT) return { ok: false, code: 'os:uninitialized' }
    if (!mayWrite(tx, ctx)) return { ok: false, code: 'os:not_owner' }
    const input = tx.payload
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, code: 'os:invalid_input' }

    if (tx.intent === 'exec') return execCommand(state, input, tx, ctx)
    if (tx.intent === 'run') return runCommand(state, input, tx, ctx)
    if (tx.intent === 'applyEnv') return applyEnvironment(state, input, tx, ctx)

    if (tx.intent === 'account') {
      const claimed = claimAccount(state, tx, ctx, input.name, { systemNames: SYSTEM_NAMES, codePrefix: 'os', sha256 })
      if (!claimed.ok) return { ok: false, code: /** @type {string} */ (claimed.code) }
      // ok: the fields are set
      const { user, accounts, nextUid } = /** @type {Required<typeof claimed>} */ (claimed)
      return { ok: true, state: { ...state, accounts, nextUid },
        ...sending(state.drive, [{ command: 'mkdir', arguments: { path: `/home/${user}`, recursive: true } }]) }
    }

    if (tx.intent === 'installPackage') {
      if (!isAdmin(tx, ctx)) return { ok: false, code: 'os:admin_only' }
      if (!isMount(input.name)) return { ok: false, code: 'os:invalid_package_name' }
      if (typeof input.ref !== 'string' || !CAS_REF_RE.test(input.ref)) return { ok: false, code: 'os:invalid_package_ref' }
      // A job build runs only if the process tree also lists its descriptor (an admin binding).
      if (input.job !== undefined && (typeof input.job !== 'string' || !CAS_REF_RE.test(input.job))) return { ok: false, code: 'os:invalid_job' }
      const packages = { ...(state.packages || {}), [input.name]: packageEntry({ ...input, ref: input.ref }, state.packages?.[input.name], tx) }
      return { ok: true, state: { ...state, packages } }
    }

    if (tx.intent === 'removePackage') {
      if (!isAdmin(tx, ctx)) return { ok: false, code: 'os:admin_only' }
      if (typeof input.name !== 'string' || !state.packages || state.packages[input.name] === undefined) {
        return { ok: false, code: 'os:unknown_package' }
      }
      const packages = { ...state.packages }
      delete packages[input.name]
      return { ok: true, state: { ...state, packages } }
    }

    return { ok: false, code: 'os:unknown_command' }
  },

  /** @param {OsState | null | undefined} state @param {OsQuery | null | undefined} q @param {RunContext} ctx */
  query(state, q, ctx) {
    if (!state) return null
    if (q?.query === 'jobs') {
      // The commands a terminal runs as foreground/external-effect jobs.
      const names = new Set([...Object.keys(isObject(ctx?.config?.jobs) ? ctx.config.jobs : {}),
        ...Object.entries(state.packages ?? {}).filter(([, p]) => typeof p?.job === 'string').map(([n]) => n)])
      /** @type {(string | { name: string, descriptor: CasRef })[]} */
      const jobs = []
      for (const name of [...names].sort()) {
        const job = jobOf(state, ctx?.config, name)
        if (job) jobs.push(q.includeDescriptors === true ? { name, descriptor: job.descriptor } : name)
      }
      return jobs
    }
    if (q?.query === 'jobCapabilities') {
      const names = new Set([...Object.keys(isObject(ctx?.config?.jobs) ? ctx.config.jobs : {}),
        ...Object.entries(state.packages ?? {}).filter(([, p]) => typeof p?.job === 'string').map(([n]) => n)])
      /** @type {Record<string, { effects: readonly string[], maxFuel?: number }>} */
      const out = {}
      for (const name of [...names].sort()) {
        const job = jobOf(state, ctx?.config, name)
        if (job === null) continue
        out[name] = { effects: job.effects ?? ['tty'], ...(job.maxFuel !== undefined ? { maxFuel: job.maxFuel } : {}) }
      }
      return out
    }
    if (q?.query === 'image') {
      // The digest of the image this OS runs (`upgradeOs` in os.mjs); null before images had one.
      return typeof ctx?.config?.image === 'string' ? ctx.config.image : null
    }
    if (q?.query === 'accountCount') {
      return { count: Object.keys(state.accounts).length }
    }
    if (q?.query === 'environment') {
      return { packages: state.packages, policy: state.policy ?? {}, drive: state.drive,
        migration: state.migration ?? null, envRevision: state.envRevision ?? 0, keepsRequiredBy: true }
    }
    if (q && typeof q === 'object' && q.query === 'result') {
      const kept = /** @type {KeptRun[]} */ (runsKept(ctx))
      return (typeof q.opId === 'string' ? kept.find(r => r.opId === q.opId) : kept.find(r => r.operationId === q.operationId)) ?? null
    }
    if (q && typeof q === 'object' && q.query === 'wrote') {
      const { path } = q
      if (typeof path !== 'string') return []
      return /** @type {KeptRun[]} */ (runsKept(ctx)).filter(r => r.wrote?.includes(path)).reverse()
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
          installPackage: {
            description: 'Hot-install an immutable CAS Wasm binary or package at /pkg/<name> (zero reboots)',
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
