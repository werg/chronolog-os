// SPDX-License-Identifier: MIT
// Browser/Worker safe (zero `node:*` imports).
// Generalized Tier 1 Process Template Pool (Zygote / forkserver) over `chronolog/proc-tree`.
//
// Heavy resident programs (CPython notebook kernels, Python/IPython REPLs, Pi coding agent,
// interactive SQLite/QuickJS REPLs) boot once into a write-protected clean `waiting (stdin)`
// template process keyed by `(program, descriptorRef, argv, canonicalEnv, cwd, tty.raw)`.
// Every subsequent launch O(1) copy-on-write forks that template in one atomic fact
// (`fork` + `setPermissions` + `resize` with SIGWINCH) with zero boot fuel.

import { observeOperation, queryOptionalTopic, writeAndWatch } from './operation.ts'
import { resolveTopicDomain } from './internal/util.ts'
import { processTreeTopic, PYTHON_EXECUTABLE, PYTHON_FUEL, pythonEnv } from './jobs.ts'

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
import type { CasRef, CommandUpdate, JobMap, JobSpec, LogSession, OsApp, OsConfig, PackageRefs, ProcPermissions, ProcRecord, ProcTreeState, ProcView, TopicReader, Tty } from './shapes.ts'
/** whether a waiting program finished starting */
export type ReadyCheck = (proc: ProcView) => boolean
export type LaunchProfile = { argv?: readonly string[], env?: Readonly<Record<string, string>>, cwd?: string }
export type TemplatePolicy = boolean | 'auto' | 'always' | 'never'
export type TemplateError = Error & { code: string, reason?: string | null }
/** What decides whether two launches can share a booted process. */
export interface TemplateProfile {
  program?: string
  descriptorRef?: string
  argv?: readonly string[]
  env?: Readonly<Record<string, string>>
  cwd?: string
  tty?: Partial<Tty> | null
  packages?: Readonly<PackageRefs> | null
  maxFuel?: number | null
  quantumFuel?: number | null
}
/** A program a template pool boots, and how to tell that it is ready. */
export type TemplateSpec = TemplateProfile & { descriptorRef: CasRef, templatePid?: string | null, templatePermissions?: Partial<ProcPermissions>,
   readyCheck?: ReadyCheck | null }
/** `check` sees the processes the write left */
export type TemplateApplyOptions = { check: (procs: Record<string, ProcView>) => void, signal?: AbortSignal | null }
/** How a pool reads and writes the process tree. */
export interface TemplateTransport {
  get: (pid: string) => Promise<ProcView | null | undefined>
  list?: () => Promise<Record<string, ProcView> | null | undefined>
  apply: (updates: CommandUpdate[], options: TemplateApplyOptions) => Promise<Record<string, ProcView | null> | null | undefined | void>
}

const record = <T>(value: T): value is Exclude<T, null | undefined | string | number | boolean | readonly unknown[]> & Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const procUpdate = (topic: string, command: string, args: Record<string, unknown>): CommandUpdate => ({ topic, command, input: { command, arguments: args } })
const waitingForInput = (proc: ProcView | null | undefined) => proc?.status === 'waiting' && (proc.waitReason === 'stdin' || proc.waitReason === 'input')

/** The jobs an OS topic is bound with. */
function boundJobs(log: Partial<Pick<LogSession, 'authority'>> | null | undefined, osTopic: string): JobMap | undefined {
  return (log?.authority?.latest?.()?.registers?.bindings?.get(osTopic)?.config as OsConfig | null | undefined)?.jobs
}

function templateError(code: string, message: string, extra: { reason?: string | null } = {}): TemplateError {
  return Object.assign(new Error(message), { code: 'template:' + code, ...extra })
}

/** Deterministic 32-bit FNV-1a hex digest (8 lowercase hex chars) for browser-safe profile keying. */
function fnv32Hex(text: string) {
  let h = 2166136261 >>> 0
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/** Canonical profile string determining whether two launches can safely share one booted template. */
export function templateProfileKey({ program = 'proc', descriptorRef = '', argv = [], env = {}, cwd = '/mnt', tty = DEFAULT_TEMPLATE_TTY, packages, maxFuel, quantumFuel }: TemplateProfile = {}) {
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
export function templatePidFor(spec: TemplateProfile = {}) {
  const match = CAS_REF_RE.exec(spec.descriptorRef ?? '')
  if (!match || match[1] === undefined) throw templateError('invalid_descriptor', 'Template requires a valid cas:sha256-... descriptorRef.')
  const prog = String(spec.program ?? 'proc').toLowerCase().replace(/[^a-z0-9._-]/gu, '').slice(0, 16) || 'proc'
  const desc12 = match[1].slice(0, 12)
  const prof8 = fnv32Hex(templateProfileKey(spec))
  const pid = `${TEMPLATE_PREFIX}${prog}-${desc12}-${prof8}`
  if (!PID_RE.test(pid)) throw templateError('invalid_pid', 'Invalid template process id.')
  return pid
}

/** Decide whether a program should automatically reuse a pre-booted template under `policy`. */
export function shouldUseTemplate(program: string | null | undefined, { policy = 'auto', programs = DEFAULT_SET }: { policy?: TemplatePolicy, programs?: Set<string> | readonly string[] } = {}) {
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
function canonicalEnv(env: unknown) {
  return JSON.stringify(Object.entries(record(env) ? env : {})
    .filter(([, v]) => v !== undefined && v !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => [String(k), String(v)]))
}

/** Whether `proc` was started with exactly `argv`, `env` and `cwd`. */
export function templateProfileMatches(proc: ProcView | null | undefined, { argv = [], env = {}, cwd = '/mnt' }: LaunchProfile = {}) {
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
export function isCleanTemplateProcess<P extends ProcView>(proc: P | null | undefined, { descriptorRef = null, readyCheck = null, profile = null, shared = true }: { descriptorRef?: CasRef | null, readyCheck?: ReadyCheck | null, profile?: LaunchProfile | null, shared?: boolean } = {}): proc is P & { status: 'waiting' } {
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
export function normalizeTemplatePermissions(permissions: Partial<ProcPermissions> | null = null): ProcPermissions {
  const base: ProcPermissions = { ...TEMPLATE_PERMISSIONS, ...(record(permissions) ? permissions : {}) }
  if (base.deliver === 'writers' || base.deliver === 'anyone' || base.deliver === 'members') {
    base.deliver = 'admins'
  }
  if (base.signal === 'writers' || base.signal === 'anyone' || base.signal === 'members' || base.signal === 'owner') {
    base.signal = 'admins'
  }
  return base
}

/** Whether two process permission objects match across the four standard actions. */
export function sameTemplatePermissions(left: Partial<ProcPermissions> | null | undefined, right: Partial<ProcPermissions> | null | undefined) {
  if (!record(left) || !record(right)) return false
  return (['compute', 'deliver', 'signal', 'fork'] as const).every(action =>
    JSON.stringify(left[action] ?? null) === JSON.stringify(right[action] ?? null))
}

/** The argv and env of the interactive CPython REPL template for an OS's `python3` job. */
export function pythonReplProfile(pyJob: Partial<JobSpec> | null = null): { argv: string[], env: Record<string, string> } {
  return {
    argv: Array.isArray(pyJob?.argv) && pyJob.argv.length > 0 ? [...pyJob.argv] : [PYTHON_EXECUTABLE],
    env: { ...pythonEnv(), ...(record(pyJob?.env) ? pyJob?.env : {}) },
  }
}

/** Deterministic shared template PID for an interactive CPython REPL built from `descriptorRef`. */
export function pythonReplTemplatePid(descriptorRef: CasRef | null | undefined) {
  if (typeof descriptorRef !== 'string' || !CAS_REF_RE.test(descriptorRef)) return null
  return `tpl-python-repl-${descriptorRef.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`
}

/** Build the `procs` spawn update for a clean template process (neutral canonical 80x24 TTY). */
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
}: Omit<TemplateProfile, 'program'> & { topic?: string, pid: string, descriptorRef: CasRef, permissions?: Partial<ProcPermissions> | null }) {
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

export interface TemplateForkUpdatesOptions {
  topic?: string
  templatePid: string
  fromStep?: number | null
  fromCheckpointRoot?: CasRef | null
  childPid: string
  permissions?: Partial<ProcPermissions> | null
  tty?: Partial<Tty> | null
  initialInput?: string | { data: string, kind?: string, step?: boolean } | null
}
/**
 * Build an atomic single-fact O(1) CoW fork from a clean template with post-fork personalization:
 * `fork` -> optional `setPermissions` (restore interactive deliver rights for child) -> optional
 * `resize` (SIGWINCH) -> optional `initialInput` (`deliver` with `step: true` in the same fact).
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
}: TemplateForkUpdatesOptions) {
  if (!PID_RE.test(templatePid ?? '') || !PID_RE.test(childPid ?? '')) {
    throw templateError('invalid_pid', 'Invalid template or child process id.')
  }
  const forkArgs: { pid: string, childPid: string, fromStep?: number | null, fromCheckpointRoot?: CasRef | null } = { pid: templatePid, childPid }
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
}: TemplateForkUpdatesOptions & { extraUpdates?: readonly import('./shapes.ts').LogTopicUpdate[] }): import('./shapes.ts').LogTopicUpdate[] {
  const updates: import('./shapes.ts').LogTopicUpdate[] = templateForkUpdates({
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
export function collectJobContentHashes(jobSpec: CasRef | JobSpec | null | undefined): string[] {
  const hashes: Set<string> = new Set()
  const add = (ref: unknown) => {
    const m = typeof ref === 'string' ? /^(?:cas:sha256-)?([0-9a-f]{64})$/u.exec(ref) : null
    if (m?.[1] !== undefined) hashes.add(m[1])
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

/** who asks to fork */
export type TemplateMember = { role?: string, key?: string }
function memberCanForkTemplate(proc: ProcView, member: TemplateMember | null = null) {
  if (!member) return true
  const forkRule = proc?.permissions?.fork ?? 'owner'
  if (forkRule === 'anyone') return true
  if (forkRule === 'writers') return member.role === 'owner' || member.role === 'admin' || member.role === 'writer'
  if (forkRule === 'admins') return member.role === 'owner' || member.role === 'admin'
  if (forkRule === 'owner') return Boolean(member.key && proc.owner === member.key)
  return false
}

/** a session or its log: what templates are looked up in */
export type TemplateSource = Partial<TopicReader> & Partial<Pick<LogSession, 'authority'>>
export interface TemplateLookup {
  program?: string | null
  descriptorRef?: CasRef | null
  argv?: readonly string[] | null
  env?: Readonly<Record<string, string>> | null
  trees?: Readonly<Record<string, Readonly<Record<string, ProcView>>>> | null // processes already read, by topic and pid
  session?: TemplateSource | null
  member?: TemplateMember | null
  readyCheck?: ReadyCheck | null
  queryOnDemand?: boolean
  osTopic?: string
}
export type FindWarmProcessTemplateOptions = TemplateLookup & Pick<TemplateProfile, 'cwd' | 'tty' | 'maxFuel' | 'quantumFuel' | 'packages'>
/**
 * Find a clean, fork-eligible warm template process for `program`, either from an already-read
 * `trees` map or lazily on demand via `session.query(processTreeTopic(pid), ...)` so cold boots
 * never have to materialize dormant `proc-tree/tpl-*` topics upfront.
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
}: FindWarmProcessTemplateOptions = {}): Promise<{ topic: string, pid: string, proc: ProcView } | null> {
  const base = String(program ?? '').split('/').at(-1)
  const isPythonRepl = base === 'python' || base === 'python3'
  const effectiveReady: ReadyCheck | null = readyCheck ?? (isPythonRepl
    ? p => typeof p?.stdout === 'string' && p.stdout.endsWith('>>> ')
    : null)
  // Each candidate PID with the exact argv, env and cwd its template was booted with.
  const candidates: { pid: string, profile: LaunchProfile }[] = []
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

  const accepts = (proc: ProcView | null | undefined, profile: LaunchProfile): proc is ProcView & { status: 'waiting' } =>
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
      const proc = (
        await queryOptionalTopic((session as TopicReader), topic, { query: 'get', arguments: { pid, history: 'refs' } }) as ProcView | null)
      if (accepts(proc, profile)) return { topic, pid, proc }
    }
  }
  return null
}

/** Derive a deterministic post-fork RNG seed from `(childPid, checkpointRoot)` so sibling forks never collide. */
export function deterministicForkSeed(childPid: string, checkpointRoot: string | null = '') {
  return `fork:${childPid}:${fnv32Hex(`${childPid}:${checkpointRoot ?? ''}`)}`
}

export interface CreateProcessTemplatePoolOptions {
  transport: TemplateTransport
  topic?: string
  maxTemplates?: number
  startQuanta?: number
  defaultPermissions?: Partial<ProcPermissions>
}
export interface TemplateItem {
  pid: string
  descriptorRef: CasRef | null
  status: string | null
  step: number | null
  checkpointRoot: CasRef | null
  clean: boolean
}
export type WarmedTemplate = { pid: string, proc: ProcView, step: number | null, checkpointRoot: CasRef | null, reused: boolean }
export type WarmedProgram = ({ ok: true, program: string | null } & WarmedTemplate) | { ok: false, program: string | null, code: string, message: string }
export interface LaunchedProcess {
  pid: string
  proc: ProcView | null | undefined
  forkedFromTemplate: boolean
  templatePid: string | null
  reseed: string | null // for the program's random generator: a fork shares its template's
}
export interface ForkOrSpawnOptions {
  childPid: string
  policy?: TemplatePolicy
  autoSeed?: boolean
  tty?: Partial<Tty> | null
  permissions?: Partial<ProcPermissions> | null
  signal?: AbortSignal | null
}
export interface ProcessTemplatePool {
  warm: (spec: TemplateSpec, options?: { signal?: AbortSignal | null }) => Promise<WarmedTemplate>
  warmMany: (specs: readonly TemplateSpec[], options?: { signal?: AbortSignal | null }) => Promise<WarmedProgram[]>
  forkOrSpawn: (spec: TemplateSpec, options: ForkOrSpawnOptions) => Promise<LaunchedProcess>
  list: () => Promise<TemplateItem[]>
  evictStale: (keep?: { keepDescriptors?: readonly CasRef[], keepPids?: readonly string[] }) => Promise<string[]> // answers the pids it ended
}
/**
 * Generalized semi-automatic Process Template Pool over any `procs` transport
 * (`{ get(pid), list?(), apply(updates, opts) }`).
 */
export function createProcessTemplatePool({
  transport,
  topic = 'procs',
  maxTemplates = DEFAULT_TEMPLATE_MAX,
  startQuanta = DEFAULT_TEMPLATE_START_QUANTA,
  defaultPermissions = TEMPLATE_PERMISSIONS,
}: CreateProcessTemplatePoolOptions = ({} as CreateProcessTemplatePoolOptions)): ProcessTemplatePool {
  if (!transport || typeof transport.get !== 'function' || typeof transport.apply !== 'function') {
    throw templateError('invalid_transport', 'Template pool requires a transport with get() and apply().')
  }
  if (!Number.isSafeInteger(maxTemplates) || maxTemplates < 1) {
    throw templateError('invalid_limit', 'maxTemplates must be a positive integer.')
  }

  async function list(): Promise<TemplateItem[]> {
    if (typeof transport.list !== 'function') return []
    const all = (await transport.list()) ?? {}
    return Object.values(all)
      .filter( (proc): proc is ProcView & { pid: string } => record(proc) && typeof proc.pid === 'string' && proc.pid.startsWith(TEMPLATE_PREFIX))
      .map(proc => ({
        pid: proc.pid,
        descriptorRef: proc.descriptorRef ?? null,
        status: proc.status ?? null,
        step: proc.step ?? null,
        checkpointRoot: proc.checkpointRoot ?? null,
        clean: isCleanTemplateProcess(proc, { shared: false }),
      }))
  }

  async function runToReady(pid: string, updates: CommandUpdate[], { readyCheck = null, signal = null }: { readyCheck?: ReadyCheck | null, signal?: AbortSignal | null } = {}) {
    let procs = (await transport.apply(updates, { check: () => {}, signal })) || null
    let proc = procs?.[pid] ?? await transport.get(pid)
    const ready = (p: ProcView | null | undefined) => !!p && waitingForInput(p) && (typeof readyCheck !== 'function' || readyCheck(p))
    for (let q = 1; !ready(proc) && q < startQuanta; q++) {
      if (!proc || proc.status === 'exited' || proc.status === 'killed') break
      if (waitingForInput(proc)) break
      procs = (await transport.apply([procUpdate(topic, 'step', { pid })], { check: () => {}, signal })) || null
      proc = procs?.[pid] ?? await transport.get(pid)
    }
    return proc
  }

  /** Ensure a clean booted template exists for `spec`, returning its PID and checkpoint basis. */
  const profileOf = (spec: TemplateSpec) => ({ argv: spec.argv ?? [], env: spec.env ?? {}, cwd: spec.cwd ?? '/mnt' })

  async function warm(spec: TemplateSpec, { signal = null }: { signal?: AbortSignal | null } = {}): Promise<WarmedTemplate> {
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
  async function forkOrSpawn(spec: TemplateSpec, {
    childPid,
    policy = 'auto',
    autoSeed = true,
    tty = null,
    permissions = null,
    signal = null,
  }: ForkOrSpawnOptions = ({} as ForkOrSpawnOptions)): Promise<LaunchedProcess> {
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
          const err = (error as TemplateError | undefined)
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
  async function warmMany(specs: readonly TemplateSpec[], { signal = null }: { signal?: AbortSignal | null } = {}) {
    const results: WarmedProgram[] = []
    for (const spec of specs) {
      try {
        results.push({ ok: true, program: spec.program ?? null, ...(await warm(spec, { signal })) })
      } catch (failure) {
        const error = (failure as TemplateError | undefined)
        results.push({ ok: false, program: spec.program ?? null, code: error?.code ?? 'template:error', message: error?.message ?? String(failure) })
      }
    }
    return results
  }

  /** Kill superseded or dirty template processes whose descriptorRef is not in `keepDescriptors`. */
  async function evictStale({ keepDescriptors = [], keepPids = [] }: { keepDescriptors?: readonly CasRef[], keepPids?: readonly string[] } = {}) {
    const keepDescSet = new Set(keepDescriptors)
    const keepPidSet = new Set(keepPids)
    const evicted: string[] = []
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
export function procTreeTemplateTransport(app: OsApp, { topic = 'procs', domain: rawDomain, attest = true }: { topic?: string, domain?: string, attest?: boolean } = {}): Required<TemplateTransport> {
  const domain = resolveTopicDomain(app, topic, rawDomain)
  const get = (pid: string) => (app.query(topic, { query: 'get', arguments: { pid } }) as Promise<ProcRecord | null>)
  return {
    get,
    async list() {
      const state = (await app.query(topic, { query: 'list', arguments: {} }) as ProcTreeState | null)
      return state?.procs ?? {}
    },
    async apply(updates, { check, signal = null } = ({} as TemplateApplyOptions)) {
      if (signal?.aborted) throw templateError('aborted', 'Template operation was cancelled.')
      const { op, accepted, reason } = await writeAndWatch(app).write({ domain, attest, updates, ...(signal && { signal }) })
      if (!accepted) throw templateError('refused', String(reason ?? 'Template operation was refused.'), { reason })
      const pids = new Set((updates.filter(u => u.topic === topic).map(u => u.input?.arguments?.childPid ?? u.input?.arguments?.pid).filter(Boolean) as string[]))
      const procs: Record<string, ProcRecord> = {}
      // An accepted command names a process of the tree
      for (const pid of pids) procs[pid] = (await observeOperation(op, 'readback', () => get(pid)) as ProcRecord)
      check?.(procs)
      return procs
    },
  }
}

// A concurrent input, exit or policy change can land before caughtUp returns.
export function reconciledTemplate(proc: ProcView | null | undefined, isClean: (proc: ProcView | null | undefined) => boolean, permissions: Partial<ProcPermissions>) {
  return isClean(proc) && sameTemplatePermissions(proc?.permissions, permissions)
}

/** What pre-booting a warm template answers; the fields a path does not produce are absent. */
export interface WarmTemplate {
  pid: string | null // null when there is nothing to boot (`skipped` says why)
  topic?: string
  step?: number | null
  reused?: boolean
  ready?: boolean
  permissionsUpdated?: boolean
  skipped?: string
}
export interface WarmTemplateOptions {
  domain?: string
  osTopic?: string // whose jobs `jobName` names
  parent?: Pick<OsApp, 'session'> | null // the session a fork was made from: a branch holds no bindings, and only the same job spec finds the parent's template
  jobName?: string | null
  descriptorRef?: CasRef | null
  templatePid?: string | null
  argv?: readonly string[] | null
  env?: Readonly<Record<string, string>> | null
  cwd?: string
  tty?: Partial<Tty> | null
  maxFuel?: number | null
  quantumFuel?: number | null
  permissions?: Partial<ProcPermissions> | null
  packages?: Readonly<PackageRefs> | null
  readyCheck?: ReadyCheck | null
  includeHistory?: boolean // read the whole step history back, not only its references
  startQuanta?: number
  operationPrefix?: string
  prefetchContent?: boolean
}
/**
 * Pre-boot (or reconcile permissions on) a shared warm process template on its own
 * `proc-tree/<templatePid>` topic so every interactive launch (`python3`, `python-kernel`,
 * `sqlite3`, `js`, etc.) gets an instant O(1) CoW fork instead of cold-booting Wasm from scratch.
 * Idempotent: reconciles `setPermissions` when room policy widens (e.g. `write-anonymous`)
 * without disturbing the clean checkpoint.
 */
export async function ensureWarmProcessTemplate(app: OsApp, {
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
}: WarmTemplateOptions = {}): Promise<WarmTemplate> {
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
  const isClean = (proc: ProcView | null | undefined): proc is ProcView & { status: 'waiting' } => isCleanTemplateProcess(proc, { descriptorRef: resolved, readyCheck,
    profile: { argv: resolvedArgv, env: resolvedEnv, cwd } })
  const request = { query: 'get', arguments: { pid: tplPid, ...(includeHistory ? {} : { history: 'refs' }) } }
  const apply = async (updates: CommandUpdate[]) => {
    const { op, accepted, rejectionCode } = await writeAndWatch(app).write({
      domain,
      operationId: `${operationPrefix}.${globalThis.crypto.randomUUID()}`,
      attest: true,
      updates,
    }, { after: 'caughtUp' })
    if (!accepted) throw new Error(String(rejectionCode ?? 'prewarm refused'))
    return observeOperation(op, 'readback', () => (app.query(topic, request) as Promise<ProcView | null>))
  }
  const existing = (await queryOptionalTopic(app, topic, request) as ProcView | null)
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
 */
export async function ensureWarmPythonRepl(app: OsApp, {
  domain,
  osTopic = 'os/desktop',
  descriptorRef = null,
  cwd = '/mnt/shared',
  permissions = null,
  prefetchContent = true,
  parent = null,
}: Pick<WarmTemplateOptions, 'domain' | 'osTopic' | 'jobName' | 'descriptorRef' | 'cwd' | 'permissions' | 'prefetchContent' | 'parent'> = {}): Promise<WarmTemplate> {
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
 */
export async function ensureWarmProgramTemplates(app: OsApp, {
  jobs = ['python3'],
  domain: rawDomain,
  osTopic = 'os/desktop',
  cwd = '/mnt/shared',
  permissions = null,
  parent = null,
  onError = null,
}: Pick<WarmTemplateOptions, 'domain' | 'osTopic' | 'cwd' | 'permissions' | 'parent'> & { jobs?: readonly (string | WarmTemplateOptions)[],
   onError?: ((program: string, error: unknown) => void) | null } = {}): Promise<Record<string, WarmTemplate & { error?: unknown }>> {
  const domain = resolveTopicDomain(parent ?? app, osTopic, rawDomain)
  const bindingJobs = boundJobs((parent ?? app).session, osTopic)
  if (record(bindingJobs) && typeof app.session?.fetchContent === 'function') {
    const hashes: Set<string> = new Set()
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
  const results: Record<string, WarmTemplate & { error?: unknown }> = {}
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
