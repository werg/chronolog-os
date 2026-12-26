// SPDX-License-Identifier: MIT
// Browser/Worker safe (zero `node:*` imports).
// Generalized Tier 1 Process Template Pool (Zygote / forkserver) over `chronolog/proc-tree`.
//
// Heavy resident programs (CPython notebook kernels, Python/IPython REPLs, Pi coding agent,
// interactive SQLite/QuickJS REPLs) boot once into a write-protected clean `waiting (stdin)`
// template process keyed by `(program, descriptorRef, argv, canonicalEnv, cwd, tty.raw)`.
// Every subsequent launch O(1) copy-on-write forks that template in one atomic fact
// (`fork` + `setPermissions` + `resize` with SIGWINCH) with zero boot fuel.

import { observeOperation, queryOptionalTopic, writeAndWatch } from './operation.mjs'
import { resolveTopicDomain } from './internal/util.mjs'
import { processTreeTopic, PYTHON_EXECUTABLE, PYTHON_FUEL, pythonEnv } from './jobs.mjs'

export const TEMPLATE_PREFIX = 'tpl-'
export const DEFAULT_TEMPLATE_MAX = 8
export const DEFAULT_TEMPLATE_START_QUANTA = 8
export const DEFAULT_TEMPLATE_TTY = Object.freeze({ cols: 80, rows: 24, raw: false })

/**
 * Curated heavy resident programs eligible for automatic (`policy: 'auto'`) O(1) template reuse.
 * Short one-shot CLI commands (`ls`, `cat`, `rg`, etc.) run directly in `chronolog-shell.wasm`.
 */
export const DEFAULT_TEMPLATE_PROGRAMS = Object.freeze([
  'python-kernel',
  'python3',
  'python',
  'ipython',
  'pi',
  'sqlite3',
  'node',
  'js',
])
const DEFAULT_SET = new Set(DEFAULT_TEMPLATE_PROGRAMS)

/**
 * Shared template permissions: writers can O(1) fork and finish booting a yielding template,
 * but normal writers can NEVER deliver stdin into it (preventing cross-user state poisoning).
 */
export const TEMPLATE_PERMISSIONS = Object.freeze({
  compute: 'writers',
  deliver: 'admins',
  signal: 'admins',
  fork: 'writers',
})

const PID_RE = /^[A-Za-z0-9._-]{1,64}$/u
const CAS_REF_RE = /^cas:sha256-([0-9a-f]{64})$/u
/** @import { CasRef, CommandUpdate, JobMap, JobSpec, LogSession, OsApp, OsConfig, PackageRefs, ProcPermissions, ProcRecord, ProcTreeState, ProcView, TopicReader, Tty } from './shapes.mjs' */
/** @typedef {(proc: ProcView) => boolean} ReadyCheck whether a waiting program finished starting */
/** @typedef {{ argv?: readonly string[], env?: Readonly<Record<string, string>>, cwd?: string }} LaunchProfile */
/** @typedef {boolean | 'auto' | 'always' | 'never'} TemplatePolicy */
/** @typedef {Error & { code: string, reason?: string | null }} TemplateError */
/**
 * What decides whether two launches can share a booted process.
 * @typedef {object} TemplateProfile
 * @property {string} [program]
 * @property {string} [descriptorRef]
 * @property {readonly string[]} [argv]
 * @property {Readonly<Record<string, string>>} [env]
 * @property {string} [cwd]
 * @property {Partial<Tty> | null} [tty]
 * @property {Readonly<PackageRefs> | null} [packages]
 * @property {number | null} [maxFuel]
 * @property {number | null} [quantumFuel]
 */
/**
 * A program a template pool boots, and how to tell that it is ready.
 * @typedef {TemplateProfile & { descriptorRef: CasRef, templatePid?: string | null, templatePermissions?: Partial<ProcPermissions>,
 *   readyCheck?: ReadyCheck | null }} TemplateSpec
 */
/** @typedef {{ check: (procs: Record<string, ProcView>) => void, signal?: AbortSignal | null }} TemplateApplyOptions `check` sees the processes the write left */
/**
 * How a pool reads and writes the process tree.
 * @typedef {object} TemplateTransport
 * @property {(pid: string) => Promise<ProcView | null | undefined>} get
 * @property {() => Promise<Record<string, ProcView> | null | undefined>} [list]
 * @property {(updates: CommandUpdate[], options: TemplateApplyOptions) => Promise<Record<string, ProcView | null> | null | undefined | void>} apply
 */

/** @template T @param {T} value @returns {value is Exclude<T, null | undefined | string | number | boolean | readonly unknown[]> & Record<string, unknown>} */
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
/** @param {string} topic @param {string} command @param {Record<string, unknown>} args @returns {CommandUpdate} */
const procUpdate = (topic, command, args) => ({ topic, command, input: { command, arguments: args } })
/** @param {ProcView | null | undefined} proc */
const waitingForInput = proc => proc?.status === 'waiting' && (proc.waitReason === 'stdin' || proc.waitReason === 'input')

/** The jobs an OS topic is bound with. @param {Partial<Pick<LogSession, 'authority'>> | null | undefined} log @param {string} osTopic @returns {JobMap | undefined} */
function boundJobs(log, osTopic) {
  return /** @type {OsConfig | null | undefined} */ (log?.authority?.latest?.()?.registers?.bindings?.get(osTopic)?.config)?.jobs
}

/** @param {string} code @param {string} message @param {{ reason?: string | null }} [extra] @returns {TemplateError} */
function templateError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code: 'template:' + code, ...extra })
}

/** Deterministic 32-bit FNV-1a hex digest (8 lowercase hex chars) for browser-safe profile keying. @param {string} text */
function fnv32Hex(text) {
  let h = 2166136261 >>> 0
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/**
 * Canonical profile string determining whether two launches can safely share one booted template.
 * @param {TemplateProfile} [profile]
 */
export function templateProfileKey({ program = 'proc', descriptorRef = '', argv = [], env = {}, cwd = '/mnt', tty = DEFAULT_TEMPLATE_TTY, packages, maxFuel, quantumFuel } = {}) {
  const sortedEnv = Object.entries(record(env) ? env : {})
    .filter(([, v]) => v !== undefined && v !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => [String(k), String(v)])
  return JSON.stringify({
    program: String(program),
    descriptorRef: String(descriptorRef),
    argv: Array.isArray(argv) ? argv.map(String) : [],
    env: sortedEnv,
    ...(record(packages) && Object.keys(packages).length > 0 && {
      packages: Object.keys(packages).sort().map(key => [key, packages[key]]),
    }),
    ...(Number.isSafeInteger(maxFuel) && { maxFuel, quantumFuel: quantumFuel ?? maxFuel }),
    cwd: String(cwd ?? '/mnt'),
    raw: Boolean(tty?.raw),
  })
}

/**
 * Deterministic, upgrade-safe PID for a clean process template.
 * Embeds 12 hex of `descriptorRef` + 8 hex of canonical boot profile, so any OS/Python/program
 * upgrade or boot-env change automatically misses superseded templates.
 * @param {TemplateProfile} [spec]
 */
export function templatePidFor(spec = {}) {
  const match = CAS_REF_RE.exec(spec.descriptorRef ?? '')
  if (!match) throw templateError('invalid_descriptor', 'Template requires a valid cas:sha256-... descriptorRef.')
  const prog = String(spec.program ?? 'proc').toLowerCase().replace(/[^a-z0-9._-]/gu, '').slice(0, 16) || 'proc'
  const desc12 = match[1].slice(0, 12)
  const prof8 = fnv32Hex(templateProfileKey(spec))
  const pid = `${TEMPLATE_PREFIX}${prog}-${desc12}-${prof8}`
  if (!PID_RE.test(pid)) throw templateError('invalid_pid', 'Invalid template process id.')
  return pid
}

/**
 * Decide whether a program should automatically reuse a pre-booted template under `policy`.
 * @param {string | null | undefined} program
 * @param {{ policy?: TemplatePolicy, programs?: Set<string> | readonly string[] }} [options]
 */
export function shouldUseTemplate(program, { policy = 'auto', programs = DEFAULT_SET } = {}) {
  if (policy === 'never' || policy === false) return false
  if (policy === 'always' || policy === true) return true
  if (policy !== 'auto') throw templateError('invalid_policy', `Unknown template policy: ${String(policy)}`)
  const base = String(program ?? '').split('/').at(-1) ?? ''
  return programs instanceof Set ? programs.has(base) : Array.isArray(programs) && programs.includes(base)
}

/**
 * Verify that `proc` is a strictly clean, unpoisoned booted template eligible for O(1) CoW forking:
 * - currently live and waiting on stdin/input,
 * - matches `descriptorRef` (when recorded),
 * - has NEVER received any delivered user input (`lastInput == null` and empty inbox), and
 * - satisfies optional program-specific `readyCheck(proc)` (e.g. `isCleanKernelTemplate`).
 */
/** Canonical sorted `[key, value]` pairs of an environment, as template PIDs hash it. @param {unknown} env */
function canonicalEnv(env) {
  return JSON.stringify(Object.entries(record(env) ? env : {})
    .filter(([, v]) => v !== undefined && v !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => [String(k), String(v)]))
}

/**
 * Whether `proc` was started with exactly `argv`, `env` and `cwd`.
 * @param {ProcView | null | undefined} proc
 * @param {LaunchProfile} [profile]
 */
export function templateProfileMatches(proc, { argv = [], env = {}, cwd = '/mnt' } = {}) {
  return record(proc) && Array.isArray(proc.argv) &&
    JSON.stringify(proc.argv.map(String)) === JSON.stringify((Array.isArray(argv) ? argv : []).map(String)) &&
    canonicalEnv(proc.env) === canonicalEnv(env) && proc.cwd === String(cwd ?? '/mnt')
}

/**
 * Whether `proc` is a clean shared template to fork: waiting for input, untouched since boot and,
 * unless `shared: false`, booted by an administrator through a template spawn (the proc-tree
 * reducer marks only those `sharedTemplate`, from the program's own start). With `profile`, it must
 * also have started with exactly that `argv`, `env` and `cwd`. Any writer can create other
 * processes, so a fork from an unmarked one could run someone else's startup code.
 * @template {ProcView} P
 * @param {P | null | undefined} proc
 * @param {{ descriptorRef?: CasRef | null, readyCheck?: ReadyCheck | null, profile?: LaunchProfile | null, shared?: boolean }} [options]
 * @returns {proc is P & { status: 'waiting' }}
 */
export function isCleanTemplateProcess(proc, { descriptorRef = null, readyCheck = null, profile = null, shared = true } = {}) {
  if (!record(proc) || !waitingForInput(proc)) return false
  if (shared && proc.sharedTemplate !== true) return false
  if (profile && !templateProfileMatches(proc, profile)) return false
  if (typeof descriptorRef === 'string' && proc.descriptorRef !== descriptorRef) return false
  if (proc.lastInput !== undefined && proc.lastInput !== null) return false
  if (Array.isArray(proc.inbox) && proc.inbox.length > 0) return false
  if (typeof readyCheck === 'function' && !readyCheck(proc)) return false
  return true
}

/**
 * Enforce write-protection on shared template permissions (normal writers can never deliver stdin).
 * @param {Partial<ProcPermissions> | null} [permissions]
 * @returns {ProcPermissions}
 */
export function normalizeTemplatePermissions(permissions = null) {
  /** @type {ProcPermissions} */
  const base = { ...TEMPLATE_PERMISSIONS, ...(record(permissions) ? permissions : {}) }
  if (base.deliver === 'writers' || base.deliver === 'anyone' || base.deliver === 'members') {
    base.deliver = 'admins'
  }
  if (base.signal === 'writers' || base.signal === 'anyone' || base.signal === 'members' || base.signal === 'owner') {
    base.signal = 'admins'
  }
  return base
}

/**
 * Whether two process permission objects match across the four standard actions.
 * @param {Partial<ProcPermissions> | null | undefined} left
 * @param {Partial<ProcPermissions> | null | undefined} right
 */
export function sameTemplatePermissions(left, right) {
  if (!record(left) || !record(right)) return false
  return /** @type {const} */ (['compute', 'deliver', 'signal', 'fork']).every(action =>
    JSON.stringify(left[action] ?? null) === JSON.stringify(right[action] ?? null))
}

/**
 * The argv and env of the interactive CPython REPL template for an OS's `python3` job.
 * @param {Partial<JobSpec> | null} [pyJob]
 * @returns {{ argv: string[], env: Record<string, string> }}
 */
export function pythonReplProfile(pyJob = null) {
  return {
    argv: Array.isArray(pyJob?.argv) && pyJob.argv.length > 0 ? [...pyJob.argv] : [PYTHON_EXECUTABLE],
    env: { ...pythonEnv(), ...(record(pyJob?.env) ? pyJob?.env : {}) },
  }
}

/** Deterministic shared template PID for an interactive CPython REPL built from `descriptorRef`. @param {CasRef | null | undefined} descriptorRef */
export function pythonReplTemplatePid(descriptorRef) {
  if (typeof descriptorRef !== 'string' || !CAS_REF_RE.test(descriptorRef)) return null
  return `tpl-python-repl-${descriptorRef.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`
}

/**
 * Build the `procs` spawn update for a clean template process (neutral canonical 80x24 TTY).
 * @param {Omit<TemplateProfile, 'program'> & { topic?: string, pid: string, descriptorRef: CasRef, permissions?: Partial<ProcPermissions> | null }} options
 */
export function templateSpawnUpdates({
  topic = 'procs',
  pid,
  descriptorRef,
  argv = [],
  env = {},
  cwd = '/mnt',
  tty = DEFAULT_TEMPLATE_TTY,
  maxFuel,
  quantumFuel = maxFuel,
  permissions = TEMPLATE_PERMISSIONS,
  packages = null,
}) {
  if (!PID_RE.test(pid ?? '')) throw templateError('invalid_pid', 'Invalid template process id.')
  if (!CAS_REF_RE.test(descriptorRef ?? '')) throw templateError('invalid_descriptor', 'Template requires a valid cas:sha256-... descriptorRef.')
  const normalizedTty = {
    cols: DEFAULT_TEMPLATE_TTY.cols,
    rows: DEFAULT_TEMPLATE_TTY.rows,
    raw: Boolean(tty?.raw),
  }
  const halt = Number.isSafeInteger(maxFuel)
    ? { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel, quantumFuel: Number.isSafeInteger(quantumFuel) ? quantumFuel : maxFuel }
    : { mode: 'quantum', fuelPolicy: 'per-transition' }
  return [procUpdate(topic, 'spawn', {
    pid,
    descriptorRef,
    lifecycle: 'resident',
    entry: '_start',
    wasi: true,
    args: [...argv],
    argv: [...argv],
    env: { ...(record(env) ? env : {}) },
    cwd: cwd ?? '/mnt',
    tty: normalizedTty,
    halt,
    permissions: normalizeTemplatePermissions(permissions),
    ...(record(packages) && Object.keys(packages).length > 0 ? { packages } : {}),
    runFirstQuantum: true,
  })]
}

/**
 * @typedef {object} TemplateForkUpdatesOptions
 * @property {string} [topic]
 * @property {string} templatePid
 * @property {number | null} [fromStep]
 * @property {CasRef | null} [fromCheckpointRoot]
 * @property {string} childPid
 * @property {Partial<ProcPermissions> | null} [permissions]
 * @property {Partial<Tty> | null} [tty]
 * @property {string | { data: string, kind?: string, step?: boolean } | null} [initialInput]
 */
/**
 * Build an atomic single-fact O(1) CoW fork from a clean template with post-fork personalization:
 * `fork` -> optional `setPermissions` (restore interactive deliver rights for child) -> optional
 * `resize` (SIGWINCH) -> optional `initialInput` (`deliver` with `step: true` in the same fact).
 * @param {TemplateForkUpdatesOptions} options
 */
export function templateForkUpdates({
  topic = 'procs',
  templatePid,
  fromStep = null,
  fromCheckpointRoot = null,
  childPid,
  permissions = null,
  tty = null,
  initialInput = null,
}) {
  if (!PID_RE.test(templatePid ?? '') || !PID_RE.test(childPid ?? '')) {
    throw templateError('invalid_pid', 'Invalid template or child process id.')
  }
  /** @type {{ pid: string, childPid: string, fromStep?: number | null, fromCheckpointRoot?: CasRef | null }} */
  const forkArgs = { pid: templatePid, childPid }
  if (Number.isSafeInteger(fromStep)) forkArgs.fromStep = fromStep
  if (CAS_REF_RE.test(fromCheckpointRoot ?? '')) forkArgs.fromCheckpointRoot = fromCheckpointRoot
  const updates = [procUpdate(topic, 'fork', forkArgs)]
  if (record(permissions)) {
    updates.push(procUpdate(topic, 'setPermissions', { pid: childPid, permissions }))
  }
  if (record(tty) && Number.isSafeInteger(tty.cols) && Number.isSafeInteger(tty.rows) &&
      (tty.cols !== DEFAULT_TEMPLATE_TTY.cols || tty.rows !== DEFAULT_TEMPLATE_TTY.rows)) {
    // Raw/TUI programs redraw on SIGWINCH; cooked line-mode REPLs (Python, SQLite, JS)
    // update tty dimensions with `signal: false` so a fork stays in `waiting (stdin)` with
    // zero wasted post-fork SIGWINCH quanta.
    updates.push(procUpdate(topic, 'resize', { pid: childPid, cols: tty.cols, rows: tty.rows, signal: Boolean(tty.raw) }))
  }
  if (typeof initialInput === 'string' && initialInput.length > 0) {
    updates.push(procUpdate(topic, 'deliver', { pid: childPid, kind: 'stdin', data: initialInput, step: true }))
  } else if (record(initialInput) && typeof initialInput.data === 'string' && initialInput.data.length > 0) {
    updates.push(procUpdate(topic, 'deliver', {
      pid: childPid,
      kind: typeof initialInput.kind === 'string' ? initialInput.kind : 'stdin',
      data: initialInput.data,
      step: initialInput.step !== false,
    }))
  }
  return updates
}

/**
 * Build an atomic single-fact O(1) CoW fork from a clean template with post-fork personalization
 * and optional co-committed updates (e.g. a window manager `openWindow` command).
 * @param {TemplateForkUpdatesOptions & { extraUpdates?: readonly import('./shapes.mjs').LogTopicUpdate[] }} options
 * @returns {import('./shapes.mjs').LogTopicUpdate[]}
 */
export function warmTemplateForkUpdates({
  topic = 'procs',
  templatePid,
  fromStep = null,
  fromCheckpointRoot = null,
  childPid,
  permissions = null,
  tty = null,
  initialInput = null,
  extraUpdates = [],
}) {
  /** @type {import('./shapes.mjs').LogTopicUpdate[]} */
  const updates = templateForkUpdates({
    topic,
    templatePid,
    fromStep,
    fromCheckpointRoot,
    childPid,
    permissions,
    tty,
    initialInput,
  })
  if (Array.isArray(extraUpdates) && extraUpdates.length > 0) updates.push(...extraUpdates)
  return updates
}

/** Collect all `cas:sha256-...` hex hashes referenced by an OS job spec (descriptor + packages). @param {CasRef | JobSpec | null | undefined} jobSpec @returns {string[]} */
export function collectJobContentHashes(jobSpec) {
  /** @type {Set<string>} */
  const hashes = new Set()
  const add = (/** @type {unknown} */ ref) => {
    const m = typeof ref === 'string' ? /^(?:cas:sha256-)?([0-9a-f]{64})$/u.exec(ref) : null
    if (m) hashes.add(m[1])
  }
  if (typeof jobSpec === 'string') add(jobSpec)
  else if (record(jobSpec)) {
    add(jobSpec.descriptor)
    if (record(jobSpec.packages)) {
      for (const pkgRef of Object.values(jobSpec.packages)) add(pkgRef)
    }
  }
  return [...hashes]
}

/** @typedef {{ role?: string, key?: string }} TemplateMember who asks to fork */
/** @param {ProcView} proc @param {TemplateMember | null} [member] */
function memberCanForkTemplate(proc, member = null) {
  if (!member) return true
  const forkRule = proc?.permissions?.fork ?? 'owner'
  if (forkRule === 'anyone') return true
  if (forkRule === 'writers') return member.role === 'owner' || member.role === 'admin' || member.role === 'writer'
  if (forkRule === 'admins') return member.role === 'owner' || member.role === 'admin'
  if (forkRule === 'owner') return Boolean(member.key && proc.owner === member.key)
  return false
}

/** @typedef {Partial<TopicReader> & Partial<Pick<LogSession, 'authority'>>} TemplateSource a session or its log: what templates are looked up in */
/**
 * @typedef {object} TemplateLookup
 * @property {string | null} [program]
 * @property {CasRef | null} [descriptorRef]
 * @property {readonly string[] | null} [argv]
 * @property {Readonly<Record<string, string>> | null} [env]
 * @property {Readonly<Record<string, Readonly<Record<string, ProcView>>>> | null} [trees] processes already read, by topic and pid
 * @property {TemplateSource | null} [session]
 * @property {TemplateMember | null} [member]
 * @property {ReadyCheck | null} [readyCheck]
 * @property {boolean} [queryOnDemand]
 * @property {string} [osTopic]
 */
/** @typedef {TemplateLookup & Pick<TemplateProfile, 'cwd' | 'tty' | 'maxFuel' | 'quantumFuel' | 'packages'>} FindWarmProcessTemplateOptions */
/**
 * Find a clean, fork-eligible warm template process for `program`, either from an already-read
 * `trees` map or lazily on demand via `session.query(processTreeTopic(pid), ...)` so cold boots
 * never have to materialize dormant `proc-tree/tpl-*` topics upfront.
 * @param {FindWarmProcessTemplateOptions} [options]
 * @returns {Promise<{ topic: string, pid: string, proc: ProcView } | null>}
 */
export async function findWarmProcessTemplate({
  program,
  descriptorRef = null,
  argv = null,
  env = null,
  cwd = '/mnt/shared',
  tty = DEFAULT_TEMPLATE_TTY,
  maxFuel = null,
  quantumFuel = null,
  packages = null,
  trees = null,
  session = null,
  member = null,
  readyCheck = null,
  queryOnDemand = true,
  osTopic = 'os/desktop',
} = {}) {
  const base = String(program ?? '').split('/').at(-1)
  const isPythonRepl = base === 'python' || base === 'python3'
  /** @type {ReadyCheck | null} */
  const effectiveReady = readyCheck ?? (isPythonRepl
    ? p => typeof p?.stdout === 'string' && p.stdout.endsWith('>>> ')
    : null)
  // Each candidate PID with the exact argv, env and cwd its template was booted with.
  /** @type {{ pid: string, profile: LaunchProfile }[]} */
  const candidates = []
  if (typeof descriptorRef === 'string' && CAS_REF_RE.test(descriptorRef)) {
    if (isPythonRepl) {
      const pyPid = pythonReplTemplatePid(descriptorRef)
      const pyJob = boundJobs(session, osTopic)?.python3
      if (pyPid) candidates.push({ pid: pyPid, profile: { ...pythonReplProfile(record(pyJob) ? pyJob : null), cwd } })
    }
    const resolvedArgv = Array.isArray(argv) && argv.length > 0 ? argv : [base || 'proc']
    const resolvedEnv = record(env) ? env : {}
    const genericPid = templatePidFor({
      program: base || 'proc',
      descriptorRef,
      argv: resolvedArgv,
      env: resolvedEnv,
      cwd,
      tty,
      packages: record(packages) ? packages : null,
      ...(Number.isSafeInteger(maxFuel) ? { maxFuel, quantumFuel: quantumFuel ?? maxFuel } : {}),
    })
    if (!candidates.some(c => c.pid === genericPid)) {
      candidates.push({ pid: genericPid, profile: { argv: resolvedArgv, env: resolvedEnv, cwd } })
    }
  }

  /** @param {ProcView | null | undefined} proc @param {LaunchProfile} profile @returns {proc is ProcView & { status: 'waiting' }} */
  const accepts = (proc, profile) =>
    isCleanTemplateProcess(proc, { descriptorRef, readyCheck: effectiveReady, profile }) &&
    Number.isSafeInteger(proc?.step) &&
    CAS_REF_RE.test(proc?.checkpointRoot ?? '') &&
    memberCanForkTemplate(proc, member)

  // 1. Check already-materialized trees first (zero RPCs).
  if (record(trees)) {
    for (const { pid, profile } of candidates) {
      const topic = processTreeTopic(pid)
      const proc = trees[topic]?.[pid]
      if (accepts(proc, profile)) return { topic, pid, proc }
    }
  }

  // 2. Lazily query deterministic template topic(s) on demand when not in snapshot.
  if (queryOnDemand && typeof session?.query === 'function') {
    for (const { pid, profile } of candidates) {
      const topic = processTreeTopic(pid)
      const proc = /** @type {ProcView | null} */ (
        await queryOptionalTopic(/** @type {TopicReader} */ (session), topic, { query: 'get', arguments: { pid, history: 'refs' } }))
      if (accepts(proc, profile)) return { topic, pid, proc }
    }
  }
  return null
}

/** Derive a deterministic post-fork RNG seed from `(childPid, checkpointRoot)` so sibling forks never collide. @param {string} childPid @param {string | null} [checkpointRoot] */
export function deterministicForkSeed(childPid, checkpointRoot = '') {
  return `fork:${childPid}:${fnv32Hex(`${childPid}:${checkpointRoot ?? ''}`)}`
}

/**
 * @typedef {object} CreateProcessTemplatePoolOptions
 * @property {TemplateTransport} transport
 * @property {string} [topic]
 * @property {number} [maxTemplates]
 * @property {number} [startQuanta]
 * @property {Partial<ProcPermissions>} [defaultPermissions]
 */
/**
 * @typedef {object} TemplateItem
 * @property {string} pid
 * @property {CasRef | null} descriptorRef
 * @property {string | null} status
 * @property {number | null} step
 * @property {CasRef | null} checkpointRoot
 * @property {boolean} clean
 */
/** @typedef {{ pid: string, proc: ProcView, step: number | null, checkpointRoot: CasRef | null, reused: boolean }} WarmedTemplate */
/** @typedef {({ ok: true, program: string | null } & WarmedTemplate) | { ok: false, program: string | null, code: string, message: string }} WarmedProgram */
/**
 * @typedef {object} LaunchedProcess
 * @property {string} pid
 * @property {ProcView | null | undefined} proc
 * @property {boolean} forkedFromTemplate
 * @property {string | null} templatePid
 * @property {string | null} reseed for the program's random generator: a fork shares its template's
 */
/**
 * @typedef {object} ForkOrSpawnOptions
 * @property {string} childPid
 * @property {TemplatePolicy} [policy]
 * @property {boolean} [autoSeed]
 * @property {Partial<Tty> | null} [tty]
 * @property {Partial<ProcPermissions> | null} [permissions]
 * @property {AbortSignal | null} [signal]
 */
/**
 * @typedef {object} ProcessTemplatePool
 * @property {(spec: TemplateSpec, options?: { signal?: AbortSignal | null }) => Promise<WarmedTemplate>} warm
 * @property {(specs: readonly TemplateSpec[], options?: { signal?: AbortSignal | null }) => Promise<WarmedProgram[]>} warmMany
 * @property {(spec: TemplateSpec, options: ForkOrSpawnOptions) => Promise<LaunchedProcess>} forkOrSpawn
 * @property {() => Promise<TemplateItem[]>} list
 * @property {(keep?: { keepDescriptors?: readonly CasRef[], keepPids?: readonly string[] }) => Promise<string[]>} evictStale answers the pids it ended
 */
/**
 * Generalized semi-automatic Process Template Pool over any `procs` transport
 * (`{ get(pid), list?(), apply(updates, opts) }`).
 * @param {CreateProcessTemplatePoolOptions} options
 * @returns {ProcessTemplatePool}
 */
export function createProcessTemplatePool({
  transport,
  topic = 'procs',
  maxTemplates = DEFAULT_TEMPLATE_MAX,
  startQuanta = DEFAULT_TEMPLATE_START_QUANTA,
  defaultPermissions = TEMPLATE_PERMISSIONS,
} = /** @type {CreateProcessTemplatePoolOptions} */ ({})) {
  if (!transport || typeof transport.get !== 'function' || typeof transport.apply !== 'function') {
    throw templateError('invalid_transport', 'Template pool requires a transport with get() and apply().')
  }
  if (!Number.isSafeInteger(maxTemplates) || maxTemplates < 1) {
    throw templateError('invalid_limit', 'maxTemplates must be a positive integer.')
  }

  /** @returns {Promise<TemplateItem[]>} */
  async function list() {
    if (typeof transport.list !== 'function') return []
    const all = (await transport.list()) ?? {}
    return Object.values(all)
      .filter(/** @returns {proc is ProcView & { pid: string }} */ proc => record(proc) && typeof proc.pid === 'string' && proc.pid.startsWith(TEMPLATE_PREFIX))
      .map(proc => ({
        pid: proc.pid,
        descriptorRef: proc.descriptorRef ?? null,
        status: proc.status ?? null,
        step: proc.step ?? null,
        checkpointRoot: proc.checkpointRoot ?? null,
        clean: isCleanTemplateProcess(proc, { shared: false }),
      }))
  }

  /** @param {string} pid @param {CommandUpdate[]} updates @param {{ readyCheck?: ReadyCheck | null, signal?: AbortSignal | null }} [options] */
  async function runToReady(pid, updates, { readyCheck = null, signal = null } = {}) {
    let procs = (await transport.apply(updates, { check: () => {}, signal })) || null
    let proc = procs?.[pid] ?? await transport.get(pid)
    const ready = (/** @type {ProcView | null | undefined} */ p) => !!p && waitingForInput(p) && (typeof readyCheck !== 'function' || readyCheck(p))
    for (let q = 1; !ready(proc) && q < startQuanta; q++) {
      if (!proc || proc.status === 'exited' || proc.status === 'killed') break
      if (waitingForInput(proc)) break
      procs = (await transport.apply([procUpdate(topic, 'step', { pid })], { check: () => {}, signal })) || null
      proc = procs?.[pid] ?? await transport.get(pid)
    }
    return proc
  }

  /** Ensure a clean booted template exists for `spec`, returning its PID and checkpoint basis. */
  const profileOf = (/** @type {TemplateSpec} */ spec) => ({ argv: spec.argv ?? [], env: spec.env ?? {}, cwd: spec.cwd ?? '/mnt' })

  /** @param {TemplateSpec} spec @param {{ signal?: AbortSignal | null }} [options] @returns {Promise<WarmedTemplate>} */
  async function warm(spec, { signal = null } = {}) {
    const pid = spec.templatePid ?? templatePidFor(spec)
    const existing = await transport.get(pid)
    if (isCleanTemplateProcess(existing, { descriptorRef: spec.descriptorRef, readyCheck: spec.readyCheck, profile: profileOf(spec) })) {
      return {
        pid,
        proc: existing,
        step: existing.step ?? null,
        checkpointRoot: existing.checkpointRoot ?? null,
        reused: true,
      }
    }
    if (existing) {
      throw templateError('dirty', `Template ${pid} already exists and is not a clean ready process.`)
    }
    const live = (await list()).filter(item => item.status !== 'exited' && item.status !== 'killed')
    if (live.length >= maxTemplates) {
      throw templateError('pool_full', `Template pool is at its limit of ${maxTemplates} live templates.`)
    }
    const updates = templateSpawnUpdates({
      topic,
      pid,
      descriptorRef: spec.descriptorRef,
      argv: spec.argv ?? [],
      env: spec.env ?? {},
      cwd: spec.cwd ?? '/mnt',
      tty: spec.tty ?? DEFAULT_TEMPLATE_TTY,
      maxFuel: spec.maxFuel,
      quantumFuel: spec.quantumFuel,
      permissions: spec.templatePermissions ?? defaultPermissions,
      packages: spec.packages ?? null,
    })
    const proc = await runToReady(pid, updates, { readyCheck: spec.readyCheck, signal })
    if (!isCleanTemplateProcess(proc, { descriptorRef: spec.descriptorRef, readyCheck: spec.readyCheck, profile: profileOf(spec) })) {
      throw templateError('start_failed', `Template ${pid} did not reach a clean ready state.`)
    }
    return {
      pid,
      proc,
      step: proc.step ?? null,
      checkpointRoot: proc.checkpointRoot ?? null,
      reused: false,
    }
  }

  /**
   * Launch `childPid` for `spec`: O(1) CoW forks a clean template when available (seeding once when
   * `autoSeed: true`), bundling `fork` + `setPermissions` + `resize` in one atomic fact.
   * Falls back cleanly to a direct cold spawn when `policy: 'never'` or template seeding is unavailable.
   * @param {TemplateSpec} spec
   * @param {ForkOrSpawnOptions} options
   * @returns {Promise<LaunchedProcess>}
   */
  async function forkOrSpawn(spec, {
    childPid,
    policy = 'auto',
    autoSeed = true,
    tty = null,
    permissions = null,
    signal = null,
  } = /** @type {ForkOrSpawnOptions} */ ({})) {
    if (!PID_RE.test(childPid ?? '')) throw templateError('invalid_pid', 'Invalid child process id.')
    // A resize can change dimensions, never the line discipline. Use the
    // effective terminal mode for both the lookup and a possible cold boot.
    tty = { ...DEFAULT_TEMPLATE_TTY, ...spec.tty, ...tty }
    spec = { ...spec, tty }
    const useTpl = shouldUseTemplate(spec.program ?? spec.argv?.[0] ?? '', { policy })
    if (useTpl) {
      const tplPid = spec.templatePid ?? templatePidFor(spec)
      let tpl = await transport.get(tplPid)
      if (!tpl && autoSeed) {
        try {
          const warmed = await warm(spec, { signal })
          tpl = warmed.proc
        } catch (error) {
          const err = /** @type {TemplateError | undefined} */ (error)
          // Only an administrator boots a shared template: anyone else launches cold.
          if (err?.code === 'template:pool_full' || err?.code === 'template:dirty' ||
              (err?.code === 'template:refused' && err.reason === 'proc:template_admin_required')) tpl = null
          else throw err
        }
      }
      if (isCleanTemplateProcess(tpl, { descriptorRef: spec.descriptorRef, readyCheck: spec.readyCheck, profile: profileOf(spec) })) {
        const updates = templateForkUpdates({
          topic,
          templatePid: tplPid,
          fromStep: tpl.step,
          fromCheckpointRoot: tpl.checkpointRoot,
          childPid,
          // Match proc-tree spawn defaults even for partial overrides.
          permissions: { compute: 'writers', deliver: 'owner', signal: 'owner', fork: 'owner', ...permissions },
          tty,
        })
        const procs = (await transport.apply(updates, { check: () => {}, signal })) || null
        const child = procs?.[childPid] ?? await transport.get(childPid)
        if (!child) throw templateError('fork_failed', `Failed to fork child ${childPid} from template ${tplPid}.`)
        const ready = waitingForInput(child) ? child : await runToReady(childPid, [procUpdate(topic, 'step', { pid: childPid })], { readyCheck: spec.readyCheck, signal })
        return {
          pid: childPid,
          proc: ready,
          forkedFromTemplate: true,
          templatePid: tplPid,
          reseed: deterministicForkSeed(childPid, ready?.checkpointRoot ?? tpl.checkpointRoot ?? ''),
        }
      }
    }
    const coldUpdates = [procUpdate(topic, 'spawn', {
      pid: childPid,
      descriptorRef: spec.descriptorRef,
      lifecycle: 'resident',
      entry: '_start',
      wasi: true,
      args: [...(spec.argv ?? [])],
      argv: [...(spec.argv ?? [])],
      env: { ...(record(spec.env) ? spec.env : {}) },
      cwd: spec.cwd ?? '/mnt',
      tty: {
        cols: tty?.cols ?? spec.tty?.cols ?? DEFAULT_TEMPLATE_TTY.cols,
        rows: tty?.rows ?? spec.tty?.rows ?? DEFAULT_TEMPLATE_TTY.rows,
        raw: Boolean(tty?.raw ?? spec.tty?.raw),
      },
      halt: Number.isSafeInteger(spec.maxFuel)
        ? { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: spec.maxFuel, quantumFuel: spec.quantumFuel ?? spec.maxFuel }
        : { mode: 'quantum', fuelPolicy: 'per-transition' },
      ...(record(permissions) ? { permissions } : {}),
      ...(record(spec.packages) && Object.keys(spec.packages).length > 0 ? { packages: spec.packages } : {}),
      runFirstQuantum: true,
    })]
    const proc = await runToReady(childPid, coldUpdates, { readyCheck: spec.readyCheck, signal })
    return { pid: childPid, proc, forkedFromTemplate: false, templatePid: null, reseed: null }
  }

  /** Pre-warm several program templates sequentially, collecting results without aborting on one miss. */
  /** @param {readonly TemplateSpec[]} specs @param {{ signal?: AbortSignal | null }} [options] */
  async function warmMany(specs, { signal = null } = {}) {
    /** @type {WarmedProgram[]} */
    const results = []
    for (const spec of specs) {
      try {
        results.push({ ok: true, program: spec.program ?? null, ...(await warm(spec, { signal })) })
      } catch (failure) {
        const error = /** @type {TemplateError | undefined} */ (failure)
        results.push({ ok: false, program: spec.program ?? null, code: error?.code ?? 'template:error', message: error?.message ?? String(failure) })
      }
    }
    return results
  }

  /** Kill superseded or dirty template processes whose descriptorRef is not in `keepDescriptors`. */
  /** @param {{ keepDescriptors?: readonly CasRef[], keepPids?: readonly string[] }} [keep] */
  async function evictStale({ keepDescriptors = [], keepPids = [] } = {}) {
    const keepDescSet = new Set(keepDescriptors)
    const keepPidSet = new Set(keepPids)
    /** @type {string[]} */
    const evicted = []
    for (const item of await list()) {
      if (item.status === 'exited' || item.status === 'killed') continue
      if (keepPidSet.has(item.pid)) continue
      if (item.clean && item.descriptorRef && keepDescSet.has(item.descriptorRef)) continue
      await transport.apply([procUpdate(topic, 'signal', { pid: item.pid, signal: 'SIGKILL' })], { check: () => {} })
      evicted.push(item.pid)
    }
    return evicted
  }

  return { warm, warmMany, forkOrSpawn, list, evictStale }
}

/**
 * Create a template-pool transport directly over a Chronolog `LogApplicationSession`.
 * @param {OsApp} app
 * @param {{ topic?: string, domain?: string, attest?: boolean }} [options]
 * @returns {Required<TemplateTransport>}
 */
export function procTreeTemplateTransport(app, { topic = 'procs', domain: rawDomain, attest = true } = {}) {
  const domain = resolveTopicDomain(app, topic, rawDomain)
  const get = (/** @type {string} */ pid) => /** @type {Promise<ProcRecord | null>} */ (app.query(topic, { query: 'get', arguments: { pid } }))
  return {
    get,
    async list() {
      const state = /** @type {ProcTreeState | null} */ (await app.query(topic, { query: 'list', arguments: {} }))
      return state?.procs ?? {}
    },
    async apply(updates, { check, signal = null } = /** @type {TemplateApplyOptions} */ ({})) {
      if (signal?.aborted) throw templateError('aborted', 'Template operation was cancelled.')
      const { op, accepted, reason } = await writeAndWatch(app).write({ domain, attest, updates, ...(signal && { signal }) })
      if (!accepted) throw templateError('refused', String(reason ?? 'Template operation was refused.'), { reason })
      const pids = new Set(/** @type {string[]} */ (updates.filter(u => u.topic === topic).map(u => u.input?.arguments?.childPid ?? u.input?.arguments?.pid).filter(Boolean)))
      /** @type {Record<string, ProcRecord>} */
      const procs = {}
      // An accepted command names a process of the tree
      for (const pid of pids) procs[pid] = /** @type {ProcRecord} */ (await observeOperation(op, 'readback', () => get(pid)))
      check?.(procs)
      return procs
    },
  }
}

// A concurrent input, exit or policy change can land before caughtUp returns.
/** @param {ProcView | null | undefined} proc @param {(proc: ProcView | null | undefined) => boolean} isClean @param {Partial<ProcPermissions>} permissions */
export function reconciledTemplate(proc, isClean, permissions) {
  return isClean(proc) && sameTemplatePermissions(proc?.permissions, permissions)
}

/**
 * What pre-booting a warm template answers; the fields a path does not produce are absent.
 * @typedef {object} WarmTemplate
 * @property {string | null} pid null when there is nothing to boot (`skipped` says why)
 * @property {string} [topic]
 * @property {number | null} [step]
 * @property {boolean} [reused]
 * @property {boolean} [ready]
 * @property {boolean} [permissionsUpdated]
 * @property {string} [skipped]
 */
/**
 * @typedef {object} WarmTemplateOptions
 * @property {string} [domain]
 * @property {string} [osTopic] whose jobs `jobName` names
 * @property {Pick<OsApp, 'session'> | null} [parent] the session a fork was made from: a branch holds no
 *   bindings, and only the same job spec finds the parent's template
 * @property {string | null} [jobName]
 * @property {CasRef | null} [descriptorRef]
 * @property {string | null} [templatePid]
 * @property {readonly string[] | null} [argv]
 * @property {Readonly<Record<string, string>> | null} [env]
 * @property {string} [cwd]
 * @property {Partial<Tty> | null} [tty]
 * @property {number | null} [maxFuel]
 * @property {number | null} [quantumFuel]
 * @property {Partial<ProcPermissions> | null} [permissions]
 * @property {Readonly<PackageRefs> | null} [packages]
 * @property {ReadyCheck | null} [readyCheck]
 * @property {boolean} [includeHistory] read the whole step history back, not only its references
 * @property {number} [startQuanta]
 * @property {string} [operationPrefix]
 * @property {boolean} [prefetchContent]
 */
/**
 * Pre-boot (or reconcile permissions on) a shared warm process template on its own
 * `proc-tree/<templatePid>` topic so every interactive launch (`python3`, `python-kernel`,
 * `sqlite3`, `js`, etc.) gets an instant O(1) CoW fork instead of cold-booting Wasm from scratch.
 * Idempotent: reconciles `setPermissions` when room policy widens (e.g. `write-anonymous`)
 * without disturbing the clean checkpoint.
 * @param {OsApp} app
 * @param {WarmTemplateOptions} [options]
 * @returns {Promise<WarmTemplate>}
 */
export async function ensureWarmProcessTemplate(app, {
  domain: rawDomain,
  osTopic = 'os/desktop',
  jobName = null,
  descriptorRef = null,
  templatePid = null,
  argv = null,
  env = null,
  cwd = '/mnt/shared',
  tty = DEFAULT_TEMPLATE_TTY,
  maxFuel = null,
  quantumFuel = null,
  permissions = null,
  packages = null,
  parent = null,
  readyCheck = null,
  includeHistory = typeof readyCheck === 'function',
  startQuanta = DEFAULT_TEMPLATE_START_QUANTA,
  operationPrefix = 'proc.prewarm',
  prefetchContent = true,
} = {}) {
  const domain = resolveTopicDomain(parent ?? app, osTopic, rawDomain)
  const bindingJobs = boundJobs((parent ?? app).session, osTopic)
  const boundJob = typeof jobName === 'string' && record(bindingJobs) ? bindingJobs[jobName] : null
  const jobSpec = typeof boundJob === 'string' ? null : boundJob
  let resolved = typeof descriptorRef === 'string' ? descriptorRef : null
  if (resolved === null && boundJob != null) {
    resolved = typeof boundJob === 'string' ? boundJob : boundJob?.descriptor ?? null
  }
  if (typeof resolved !== 'string' || !CAS_REF_RE.test(resolved)) {
    return { pid: null, skipped: jobName ? `no_${jobName}_job` : 'no_descriptor' }
  }
  const resolvedEnv = { ...(record(jobSpec?.env) ? jobSpec.env : {}), ...(record(env) ? env : {}) }
  const resolvedArgv = Array.isArray(argv) && argv.length > 0
    ? [...argv]
    : (Array.isArray(jobSpec?.argv) && jobSpec.argv.length > 0 ? [...jobSpec.argv] : [jobName ?? 'proc'])
  const resolvedPackages = record(packages) ? packages : (record(jobSpec?.packages) ? jobSpec.packages : null)
  if (prefetchContent && typeof app.session?.fetchContent === 'function') {
    const hashes = collectJobContentHashes({ descriptor: resolved, ...(resolvedPackages ? { packages: resolvedPackages } : {}) })
    if (hashes.length > 0) await app.session.fetchContent(hashes)
  }
  const resolvedTty = { ...DEFAULT_TEMPLATE_TTY, ...(record(tty) ? tty : {}) }
  const tplPid = typeof templatePid === 'string' && PID_RE.test(templatePid)
    ? templatePid
    : templatePidFor({
        program: jobName ?? resolvedArgv[0] ?? 'proc',
        descriptorRef: resolved,
        argv: resolvedArgv,
        env: resolvedEnv,
        cwd,
        tty: resolvedTty,
        packages: resolvedPackages,
        ...(Number.isSafeInteger(maxFuel) ? { maxFuel, quantumFuel: quantumFuel ?? maxFuel } : {}),
      })
  const topic = processTreeTopic(tplPid)
  const tplPerms = normalizeTemplatePermissions(permissions)
  // Only a template booted by an administrator with exactly this argv, env and cwd is reused or has
  // its permissions reconciled; any other process at this PID is reported, never approved.
  /** @param {ProcView | null | undefined} proc @returns {proc is ProcView & { status: 'waiting' }} */
  const isClean = proc => isCleanTemplateProcess(proc, { descriptorRef: resolved, readyCheck,
    profile: { argv: resolvedArgv, env: resolvedEnv, cwd } })
  const request = { query: 'get', arguments: { pid: tplPid, ...(includeHistory ? {} : { history: 'refs' }) } }
  const apply = async (/** @type {CommandUpdate[]} */ updates) => {
    const { op, accepted, rejectionCode } = await writeAndWatch(app).write({
      domain,
      operationId: `${operationPrefix}.${globalThis.crypto.randomUUID()}`,
      attest: true,
      updates,
    }, { after: 'caughtUp' })
    if (!accepted) throw new Error(String(rejectionCode ?? 'prewarm refused'))
    return observeOperation(op, 'readback', () => /** @type {Promise<ProcView | null>} */ (app.query(topic, request)))
  }
  const existing = /** @type {ProcView | null} */ (await queryOptionalTopic(app, topic, request))
  if (isClean(existing)) {
    const needsPerms = (permissions != null || existing.permissions != null) && !sameTemplatePermissions(existing.permissions, tplPerms)
    if (needsPerms) {
      const updated = await apply([procUpdate(topic, 'setPermissions', { pid: tplPid, permissions: tplPerms })])
      const result = { pid: tplPid, topic, step: updated?.step ?? null }
      if (!reconciledTemplate(updated, isClean, tplPerms)) return { ...result, reused: false, skipped: 'stale' }
      return { ...result, reused: true, ready: true, permissionsUpdated: true }
    }
    return { pid: tplPid, topic, step: existing.step ?? null, reused: true, ready: true }
  }
  if (existing && existing.status !== 'exited' && existing.status !== 'killed') {
    const foreign = isCleanTemplateProcess(existing, { descriptorRef: resolved, readyCheck, shared: false })
    return { pid: tplPid, topic, step: existing.step ?? null, reused: false, skipped: foreign ? 'foreign' : 'dirty' }
  }
  let proc = await apply(templateSpawnUpdates({
    topic,
    pid: tplPid,
    descriptorRef: resolved,
    argv: resolvedArgv,
    env: resolvedEnv,
    cwd,
    tty: resolvedTty,
    ...(Number.isSafeInteger(maxFuel) ? { maxFuel, quantumFuel: Number.isSafeInteger(quantumFuel) ? quantumFuel : maxFuel } : {}),
    permissions: tplPerms,
    packages: resolvedPackages,
  }))
  for (let q = 1; !isClean(proc) && q < startQuanta; q++) {
    if (!proc || proc.status === 'exited' || proc.status === 'killed' || waitingForInput(proc)) break
    proc = await apply([procUpdate(topic, 'step', { pid: tplPid })])
  }
  return { pid: tplPid, topic, step: proc?.step ?? null, reused: false, ready: isClean(proc) }
}

/**
 * Pre-boot (or reconcile permissions on) the shared interactive CPython REPL template
 * (`tpl-python-repl-<hash>`) via `ensureWarmProcessTemplate`.
 * @param {OsApp} app
 * @param {Pick<WarmTemplateOptions, 'domain' | 'osTopic' | 'jobName' | 'descriptorRef' | 'cwd' | 'permissions' | 'prefetchContent' | 'parent'>} [options]
 * @returns {Promise<WarmTemplate>}
 */
export async function ensureWarmPythonRepl(app, {
  domain,
  osTopic = 'os/desktop',
  descriptorRef = null,
  cwd = '/mnt/shared',
  permissions = null,
  prefetchContent = true,
  parent = null,
} = {}) {
  const pyJob = boundJobs((parent ?? app).session, osTopic)?.python3
  const resolved = typeof descriptorRef === 'string'
    ? descriptorRef
    : (typeof pyJob === 'string' ? pyJob : pyJob?.descriptor ?? null)
  if (typeof resolved !== 'string' || !CAS_REF_RE.test(resolved)) {
    return { pid: null, skipped: 'no_python_job' }
  }
  const { argv, env } = pythonReplProfile(record(pyJob) ? pyJob : null)
  return ensureWarmProcessTemplate(app, {
    parent,
    domain,
    osTopic,
    jobName: 'python3',
    descriptorRef: resolved,
    templatePid: pythonReplTemplatePid(resolved),
    argv,
    env,
    cwd,
    maxFuel: PYTHON_FUEL,
    quantumFuel: PYTHON_FUEL,
    permissions,
    readyCheck: p => typeof p?.stdout === 'string' && p.stdout.endsWith('>>> '),
    includeHistory: false,
    operationPrefix: 'python.prewarm',
    prefetchContent,
  })
}

/**
 * Sequentially pre-boot (or reconcile permissions on) a list of configured OS runtime templates
 * with independent error isolation per program. Hydrates all referenced job/package CAS trees first.
 * @param {OsApp} app
 * @param {Pick<WarmTemplateOptions, 'domain' | 'osTopic' | 'cwd' | 'permissions' | 'parent'> & { jobs?: readonly (string | WarmTemplateOptions)[],
 *   onError?: ((program: string, error: unknown) => void) | null }} [options]
 * @returns {Promise<Record<string, WarmTemplate & { error?: unknown }>>} by job name
 */
export async function ensureWarmProgramTemplates(app, {
  jobs = ['python3'],
  domain: rawDomain,
  osTopic = 'os/desktop',
  cwd = '/mnt/shared',
  permissions = null,
  parent = null,
  onError = null,
} = {}) {
  const domain = resolveTopicDomain(parent ?? app, osTopic, rawDomain)
  const bindingJobs = boundJobs((parent ?? app).session, osTopic)
  if (record(bindingJobs) && typeof app.session?.fetchContent === 'function') {
    /** @type {Set<string>} */
    const hashes = new Set()
    for (const entry of jobs) {
      const name = typeof entry === 'string' ? entry : entry?.jobName
      if (typeof name === 'string' && bindingJobs[name]) {
        for (const h of collectJobContentHashes(bindingJobs[name])) hashes.add(h)
      }
    }
    if (hashes.size > 0) {
      try { await app.session.fetchContent([...hashes]) }
      catch (error) { onError?.('prefetch', error) }
    }
  }
  /** @type {Record<string, WarmTemplate & { error?: unknown }>} */
  const results = {}
  for (const entry of jobs) {
    const spec = typeof entry === 'string' ? { jobName: entry } : entry
    const name = spec?.jobName ?? 'proc'
    try {
      if (name === 'python3' || name === 'python') {
        results[name] = await ensureWarmPythonRepl(app, { domain, osTopic, cwd, permissions, parent, prefetchContent: false, ...spec })
      } else {
        results[name] = await ensureWarmProcessTemplate(app, { domain, osTopic, cwd, permissions, parent, prefetchContent: false, ...spec })
      }
    } catch (error) {
      results[name] = { pid: null, error }
      onError?.(name, error)
    }
  }
  return results
}
