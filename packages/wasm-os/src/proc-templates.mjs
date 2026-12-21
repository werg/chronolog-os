// SPDX-License-Identifier: MIT
// Browser/Worker safe (zero `node:*` imports).
// Generalized Tier 1 Process Template Pool (Zygote / forkserver) over `chronolog/proc-tree`.
//
// Heavy resident programs (CPython notebook kernels, Python/IPython REPLs, Pi coding agent,
// interactive SQLite/QuickJS REPLs) boot once into a write-protected clean `waiting (stdin)`
// template process keyed by `(program, descriptorRef, argv, canonicalEnv, cwd, tty.raw)`.
// Every subsequent launch O(1) copy-on-write forks that template in one atomic fact
// (`fork` + `setPermissions` + `resize` with SIGWINCH) with zero boot fuel.

import { observeOperation, submitOperation, queryOptionalTopic, refusalReason } from './operation.mjs'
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
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const procUpdate = (topic, command, args) => ({ topic, command, input: { command, arguments: args } })
const waitingForInput = proc => proc?.status === 'waiting' && (proc.waitReason === 'stdin' || proc.waitReason === 'input')

function templateError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code: 'template:' + code, ...extra })
}

/** Deterministic 32-bit FNV-1a hex digest (8 lowercase hex chars) for browser-safe profile keying. */
function fnv32Hex(text) {
  let h = 2166136261 >>> 0
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/**
 * @typedef {object} TemplateProfileKeyOptions
 * @property {string} [program]
 * @property {string} [descriptorRef]
 * @property {any[]} [argv]
 * @property {Record<string, any>} [env]
 * @property {string} [cwd]
 * @property {any} [tty]
 * @property {any} [packages]
 * @property {any} [maxFuel]
 * @property {any} [quantumFuel]
 */
/** Canonical profile string determining whether two launches can safely share one booted template. */
export function templateProfileKey(/** @type {TemplateProfileKeyOptions} */ { program = 'proc', descriptorRef = '', argv = [], env = {}, cwd = '/mnt', tty = DEFAULT_TEMPLATE_TTY, packages, maxFuel, quantumFuel } = {}) {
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

/** Decide whether a program should automatically reuse a pre-booted template under `policy`. */
export function shouldUseTemplate(program, /** @type {{ policy?: boolean | 'auto' | 'always' | 'never', programs?: Set<string> | readonly string[] }} */ { policy = 'auto', programs = DEFAULT_SET } = {}) {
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
/** Canonical sorted `[key, value]` pairs of an environment, as template PIDs hash it. */
function canonicalEnv(env) {
  return JSON.stringify(Object.entries(record(env) ? env : {})
    .filter(([, v]) => v !== undefined && v !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => [String(k), String(v)]))
}

/** Whether `proc` was started with exactly `argv`, `env` and `cwd`. */
export function templateProfileMatches(proc, /** @type {{ argv?: any[], env?: Record<string, any>, cwd?: string }} */ { argv = [], env = {}, cwd = '/mnt' } = {}) {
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
 */
export function isCleanTemplateProcess(proc, /** @type {{ descriptorRef?: any, readyCheck?: any, profile?: any, shared?: boolean }} */ { descriptorRef = null, readyCheck = null, profile = null, shared = true } = {}) {
  if (!record(proc) || !waitingForInput(proc)) return false
  if (shared && proc.sharedTemplate !== true) return false
  if (profile && !templateProfileMatches(proc, profile)) return false
  if (typeof descriptorRef === 'string' && proc.descriptorRef !== descriptorRef) return false
  if (proc.lastInput !== undefined && proc.lastInput !== null) return false
  if (Array.isArray(proc.inbox) && proc.inbox.length > 0) return false
  if (typeof readyCheck === 'function' && !readyCheck(proc)) return false
  return true
}

/** Enforce write-protection on shared template permissions (normal writers can never deliver stdin). */
export function normalizeTemplatePermissions(permissions = null) {
  /** @type {Record<string, any>} */
  const base = { ...TEMPLATE_PERMISSIONS, ...(record(permissions) ? permissions : {}) }
  if (base.deliver === 'writers' || base.deliver === 'anyone' || base.deliver === 'members') {
    base.deliver = 'admins'
  }
  if (base.signal === 'writers' || base.signal === 'anyone' || base.signal === 'members' || base.signal === 'owner') {
    base.signal = 'admins'
  }
  return base
}

/** Whether two process permission objects match across the four standard actions. */
export function sameTemplatePermissions(left, right) {
  if (!record(left) || !record(right)) return false
  return ['compute', 'deliver', 'signal', 'fork'].every(action =>
    JSON.stringify(left[action] ?? null) === JSON.stringify(right[action] ?? null))
}

/** The argv and env of the interactive CPython REPL template for an OS's `python3` job. */
/** @param {Record<string, any> | null} [pyJob] */
export function pythonReplProfile(pyJob = null) {
  return {
    argv: Array.isArray(pyJob?.argv) && pyJob.argv.length > 0 ? [...pyJob.argv] : [PYTHON_EXECUTABLE],
    env: { ...pythonEnv(), ...(record(pyJob?.env) ? pyJob?.env : {}) },
  }
}

/** Deterministic shared template PID for an interactive CPython REPL built from `descriptorRef`. */
export function pythonReplTemplatePid(descriptorRef) {
  if (typeof descriptorRef !== 'string' || !CAS_REF_RE.test(descriptorRef)) return null
  return `tpl-python-repl-${descriptorRef.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`
}

/**
 * @typedef {object} TemplateSpawnUpdatesOptions
 * @property {string} [topic]
 * @property {any} [pid]
 * @property {any} [descriptorRef]
 * @property {any[]} [argv]
 * @property {Record<string, any>} [env]
 * @property {string} [cwd]
 * @property {any} [tty]
 * @property {any} [maxFuel]
 * @property {any} [quantumFuel]
 * @property {any} [permissions]
 * @property {any} [packages]
 */
/** Build the `procs` spawn update for a clean template process (neutral canonical 80x24 TTY). */
export function templateSpawnUpdates(/** @type {TemplateSpawnUpdatesOptions} */ {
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
 * @property {any} [templatePid]
 * @property {any} [fromStep]
 * @property {any} [fromCheckpointRoot]
 * @property {any} [childPid]
 * @property {any} [permissions]
 * @property {any} [tty]
 * @property {any} [initialInput]
 */
/**
 * Build an atomic single-fact O(1) CoW fork from a clean template with post-fork personalization:
 * `fork` -> optional `setPermissions` (restore interactive deliver rights for child) -> optional
 * `resize` (SIGWINCH) -> optional `initialInput` (`deliver` with `step: true` in the same fact).
 */
export function templateForkUpdates(/** @type {TemplateForkUpdatesOptions} */ {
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
 * @typedef {object} WarmTemplateForkUpdatesOptions
 * @property {string} [topic]
 * @property {any} [templatePid]
 * @property {any} [fromStep]
 * @property {any} [fromCheckpointRoot]
 * @property {any} [childPid]
 * @property {any} [permissions]
 * @property {any} [tty]
 * @property {any} [initialInput]
 * @property {any[]} [extraUpdates]
 */
/**
 * Build an atomic single-fact O(1) CoW fork from a clean template with post-fork personalization
 * and optional co-committed updates (e.g. a window manager `openWindow` command).
 */
export function warmTemplateForkUpdates(/** @type {WarmTemplateForkUpdatesOptions} */ {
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

/** Collect all `cas:sha256-...` hex hashes referenced by an OS job spec (descriptor + packages). */
export function collectJobContentHashes(jobSpec) {
  const hashes = new Set()
  const add = ref => {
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

/** @param {any} proc @param {{ role?: string, key?: string } | null} [member] */
function memberCanForkTemplate(proc, member = null) {
  if (!member) return true
  const forkRule = proc?.permissions?.fork ?? 'owner'
  if (forkRule === 'anyone') return true
  if (forkRule === 'writers') return member.role === 'owner' || member.role === 'admin' || member.role === 'writer'
  if (forkRule === 'admins') return member.role === 'owner' || member.role === 'admin'
  if (forkRule === 'owner') return Boolean(member.key && proc.owner === member.key)
  return false
}

/**
 * @typedef {object} FindWarmProcessTemplateOptions
 * @property {any} [program]
 * @property {any} [descriptorRef]
 * @property {any} [argv]
 * @property {any} [env]
 * @property {string} [cwd]
 * @property {any} [tty]
 * @property {any} [maxFuel]
 * @property {any} [quantumFuel]
 * @property {any} [packages]
 * @property {any} [trees]
 * @property {any} [session]
 * @property {any} [member]
 * @property {any} [readyCheck]
 * @property {boolean} [queryOnDemand]
 * @property {string} [osTopic]
 */
/**
 * Find a clean, fork-eligible warm template process for `program`, either from an already-read
 * `trees` map or lazily on demand via `session.query(processTreeTopic(pid), ...)` so cold boots
 * never have to materialize dormant `proc-tree/tpl-*` topics upfront.
 */
export async function findWarmProcessTemplate(/** @type {FindWarmProcessTemplateOptions} */ {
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
  const effectiveReady = readyCheck ?? (isPythonRepl
    ? p => typeof p?.stdout === 'string' && p.stdout.endsWith('>>> ')
    : null)
  // Each candidate PID with the exact argv, env and cwd its template was booted with.
  const candidates = []
  if (typeof descriptorRef === 'string' && CAS_REF_RE.test(descriptorRef)) {
    if (isPythonRepl) {
      const pyPid = pythonReplTemplatePid(descriptorRef)
      const pyJob = session?.authority?.latest?.()?.registers?.bindings?.get(osTopic)?.config?.jobs?.python3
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
      const proc = await queryOptionalTopic(session, topic, { query: 'get', arguments: { pid, history: 'refs' } })
      if (accepts(proc, profile)) return { topic, pid, proc }
    }
  }
  return null
}

/** Derive a deterministic post-fork RNG seed from `(childPid, checkpointRoot)` so sibling forks never collide. */
export function deterministicForkSeed(childPid, checkpointRoot = '') {
  return `fork:${childPid}:${fnv32Hex(`${childPid}:${checkpointRoot ?? ''}`)}`
}

/**
 * @typedef {object} CreateProcessTemplatePoolOptions
 * @property {any} [transport]
 * @property {string} [topic]
 * @property {any} [maxTemplates]
 * @property {any} [startQuanta]
 * @property {any} [defaultPermissions]
 */
/**
 * Generalized semi-automatic Process Template Pool over any `procs` transport
 * (`{ get(pid), list?(), apply(updates, opts) }`).
 */
export function createProcessTemplatePool(/** @type {CreateProcessTemplatePoolOptions} */ {
  transport,
  topic = 'procs',
  maxTemplates = DEFAULT_TEMPLATE_MAX,
  startQuanta = DEFAULT_TEMPLATE_START_QUANTA,
  defaultPermissions = TEMPLATE_PERMISSIONS,
} = {}) {
  if (!transport || typeof transport.get !== 'function' || typeof transport.apply !== 'function') {
    throw templateError('invalid_transport', 'Template pool requires a transport with get() and apply().')
  }
  if (!Number.isSafeInteger(maxTemplates) || maxTemplates < 1) {
    throw templateError('invalid_limit', 'maxTemplates must be a positive integer.')
  }

  async function list() {
    if (typeof transport.list !== 'function') return []
    const all = (await transport.list()) ?? {}
    return Object.values(all)
      .filter(proc => record(proc) && typeof proc.pid === 'string' && proc.pid.startsWith(TEMPLATE_PREFIX))
      .map(proc => ({
        pid: proc.pid,
        descriptorRef: proc.descriptorRef ?? null,
        status: proc.status ?? null,
        step: proc.step ?? null,
        checkpointRoot: proc.checkpointRoot ?? null,
        clean: isCleanTemplateProcess(proc, { shared: false }),
      }))
  }

  async function runToReady(pid, updates, /** @type {{ readyCheck?: any, signal?: any }} */ { readyCheck = null, signal = null } = {}) {
    let procs = await transport.apply(updates, { check: () => {}, signal })
    let proc = procs?.[pid] ?? await transport.get(pid)
    const ready = p => waitingForInput(p) && (typeof readyCheck !== 'function' || readyCheck(p))
    for (let q = 1; !ready(proc) && q < startQuanta; q++) {
      if (!proc || proc.status === 'exited' || proc.status === 'killed') break
      if (waitingForInput(proc)) break
      procs = await transport.apply([procUpdate(topic, 'step', { pid })], { check: () => {}, signal })
      proc = procs?.[pid] ?? await transport.get(pid)
    }
    return proc
  }

  /** Ensure a clean booted template exists for `spec`, returning its PID and checkpoint basis. */
  const profileOf = spec => ({ argv: spec.argv ?? [], env: spec.env ?? {}, cwd: spec.cwd ?? '/mnt' })

  async function warm(spec, /** @type {{ signal?: any }} */ { signal = null } = {}) {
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
   */
  async function forkOrSpawn(spec, /** @type {{ childPid?: any, policy?: boolean | 'auto' | 'always' | 'never', autoSeed?: boolean, tty?: any, permissions?: any, signal?: any }} */ {
    childPid,
    policy = 'auto',
    autoSeed = true,
    tty = null,
    permissions = null,
    signal = null,
  } = {}) {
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
        } catch (err) {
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
        const procs = await transport.apply(updates, { check: () => {}, signal })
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
  async function warmMany(specs, /** @type {{ signal?: any }} */ { signal = null } = {}) {
    const results = []
    for (const spec of specs) {
      try {
        results.push({ ok: true, program: spec.program ?? null, ...(await warm(spec, { signal })) })
      } catch (error) {
        results.push({ ok: false, program: spec.program ?? null, code: error?.code ?? 'template:error', message: error?.message ?? String(error) })
      }
    }
    return results
  }

  /** Kill superseded or dirty template processes whose descriptorRef is not in `keepDescriptors`. */
  async function evictStale(/** @type {{ keepDescriptors?: any[], keepPids?: any[] }} */ { keepDescriptors = [], keepPids = [] } = {}) {
    const keepDescSet = new Set(keepDescriptors)
    const keepPidSet = new Set(keepPids)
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

/** Create a template-pool transport directly over a Chronolog `LogApplicationSession`. */
export function procTreeTemplateTransport(app, { topic = 'procs', domain = 'os', attest = true } = {}) {
  const get = pid => app.query(topic, { query: 'get', arguments: { pid } })
  return {
    get,
    async list() {
      const state = await app.query(topic, { query: 'list', arguments: {} })
      return state?.procs ?? {}
    },
    async apply(updates, /** @type {{ check?: any, signal?: any }} */ { check, signal = null } = {}) {
      if (signal?.aborted) throw templateError('aborted', 'Template operation was cancelled.')
      const op = await submitOperation(app, { domain, attest, updates, ...(signal && { signal }) })
      const done = await observeOperation(op)
      if (done.outcome !== 'accepted') {
        const reason = refusalReason(done)
        throw templateError('refused', String(reason ?? 'Template operation was refused.'), { reason })
      }
      if (app.sync) await observeOperation(op, 'sync', () => app.sync())
      const pids = new Set(updates.filter(u => u.topic === topic).map(u => u.input?.arguments?.childPid ?? u.input?.arguments?.pid).filter(Boolean))
      const procs = {}
      for (const pid of pids) procs[pid] = await observeOperation(op, 'readback', () => get(pid))
      check?.(procs)
      return procs
    },
  }
}

// A concurrent input, exit or policy change can land before caughtUp returns.
export function reconciledTemplate(proc, isClean, permissions) {
  return isClean(proc) && sameTemplatePermissions(proc.permissions, permissions)
}

/**
 * What pre-booting a warm template answers; the fields a path does not produce are absent.
 * @typedef {object} WarmTemplate
 * @property {string | null} pid null when there is nothing to boot (`skipped` says why)
 * @property {string} [topic]
 * @property {any} [step]
 * @property {boolean} [reused]
 * @property {boolean} [ready]
 * @property {boolean} [permissionsUpdated]
 * @property {string} [skipped]
 */
/**
 * Pre-boot (or reconcile permissions on) a shared warm process template on its own
 * `proc-tree/<templatePid>` topic so every interactive launch (`python3`, `python-kernel`,
 * `sqlite3`, `js`, etc.) gets an instant O(1) CoW fork instead of cold-booting Wasm from scratch.
 * Idempotent: reconciles `setPermissions` when room policy widens (e.g. `write-anonymous`)
 * without disturbing the clean checkpoint.
 * @returns {Promise<WarmTemplate>}
 */
export async function ensureWarmProcessTemplate(app, /** @type {{ domain?: string, osTopic?: string, jobName?: any, descriptorRef?: any, templatePid?: any, argv?: any, env?: any, cwd?: string, tty?: any, maxFuel?: any, quantumFuel?: any, permissions?: any, packages?: any, readyCheck?: any, includeHistory?: any, startQuanta?: any, operationPrefix?: string, prefetchContent?: boolean }} */ {
  domain = 'os',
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
  readyCheck = null,
  includeHistory = typeof readyCheck === 'function',
  startQuanta = DEFAULT_TEMPLATE_START_QUANTA,
  operationPrefix = 'proc.prewarm',
  prefetchContent = true,
} = {}) {
  const bindingJobs = app.session?.authority?.latest?.()?.registers?.bindings?.get(osTopic)?.config?.jobs
  const jobSpec = typeof jobName === 'string' && record(bindingJobs) ? bindingJobs[jobName] : null
  let resolved = typeof descriptorRef === 'string' ? descriptorRef : null
  if (resolved === null && jobSpec != null) {
    resolved = typeof jobSpec === 'string' ? jobSpec : jobSpec?.descriptor ?? null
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
  const isClean = proc => isCleanTemplateProcess(proc, { descriptorRef: resolved, readyCheck,
    profile: { argv: resolvedArgv, env: resolvedEnv, cwd } })
  const request = { query: 'get', arguments: { pid: tplPid, ...(includeHistory ? {} : { history: 'refs' }) } }
  const apply = async updates => {
    const op = await submitOperation(app, {
      domain,
      operationId: `${operationPrefix}.${globalThis.crypto.randomUUID()}`,
      attest: true,
      updates,
    })
    const done = await observeOperation(op)
    if (done.outcome !== 'accepted') throw new Error(String(done.rejectionCode ?? 'prewarm refused'))
    if (app.caughtUp) await observeOperation(op, 'caughtUp', () => app.caughtUp())
    return observeOperation(op, 'readback', () => app.query(topic, request))
  }
  const existing = await queryOptionalTopic(app, topic, request)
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
 * @returns {Promise<WarmTemplate>}
 */
export async function ensureWarmPythonRepl(app, /** @type {{ domain?: string, osTopic?: string, descriptorRef?: any, cwd?: string, permissions?: any, prefetchContent?: boolean }} */ {
  domain = 'os',
  osTopic = 'os/desktop',
  descriptorRef = null,
  cwd = '/mnt/shared',
  permissions = null,
  prefetchContent = true,
} = {}) {
  const pyJob = app.session?.authority?.latest?.()?.registers?.bindings?.get(osTopic)?.config?.jobs?.python3
  const resolved = typeof descriptorRef === 'string'
    ? descriptorRef
    : (typeof pyJob === 'string' ? pyJob : pyJob?.descriptor ?? null)
  if (typeof resolved !== 'string' || !CAS_REF_RE.test(resolved)) {
    return { pid: null, skipped: 'no_python_job' }
  }
  const { argv, env } = pythonReplProfile(record(pyJob) ? pyJob : null)
  return ensureWarmProcessTemplate(app, {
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
 */
export async function ensureWarmProgramTemplates(app, /** @type {{ jobs?: (string | { jobName?: string })[], domain?: string, osTopic?: string, cwd?: string, permissions?: any, onError?: any, [key: string]: any }} */ {
  jobs = ['python3'],
  domain = 'os',
  osTopic = 'os/desktop',
  cwd = '/mnt/shared',
  permissions = null,
  onError = null,
} = {}) {
  const bindingJobs = app.session?.authority?.latest?.()?.registers?.bindings?.get(osTopic)?.config?.jobs
  if (record(bindingJobs) && typeof app.session?.fetchContent === 'function') {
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
  const results = {}
  for (const entry of jobs) {
    const spec = typeof entry === 'string' ? { jobName: entry } : entry
    const name = spec?.jobName ?? 'proc'
    try {
      if (name === 'python3' || name === 'python') {
        results[name] = await ensureWarmPythonRepl(app, { domain, osTopic, cwd, permissions, prefetchContent: false, ...spec })
      } else {
        results[name] = await ensureWarmProcessTemplate(app, { domain, osTopic, cwd, permissions, prefetchContent: false, ...spec })
      }
    } catch (error) {
      results[name] = { pid: null, error }
      onError?.(name, error)
    }
  }
  return results
}
