// SPDX-License-Identifier: MIT
// Browser-safe: foreground jobs. A terminal runs a terminal program (nano, sqlite3, a REPL) as a
// resumable process attached to its tty. `os/<name> exec` picks the program's job build and the
// caller's account environment, and sends the process tree its spawn; `<procs> start` runs it in the
// same write. From then on the process is an ordinary proc-tree process: keystrokes are stdin
// deliveries, the terminal size is `resize`, and it may be forked while it waits.
// One small static import: a terminal page loads `foregroundArgv` alone.
import { readContinuationFile } from './continuation-file.mjs'
import { OS_PATH } from './accounts.mjs'
import { resolveTopicDomain } from './internal/util.mjs'
const kernel = () => import('@chronolog/peer-session/kernel')

// A tree address is stable across retries and independent of window ownership.
// A fork stays on its parent's topic, even though its own PID differs.
export const PROCESS_TREE_PREFIX = 'proc-tree/'

/**
 * The topics whose programs write files, rows, pushes and messages to other topics of their domain: shell
 * runs, machines and processes. A topic takes them only when its binding says so (`config.takesFrom`):
 * every drive, database, source repository and process tree of an OS does. What they send is still
 * judged as its author's.
 */
export const COMMAND_SENDERS = Object.freeze(['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'])

/**
 * In the binding of every topic with a part in a write that runs programs, and of those it writes to: a write may go out up to a
 * day after its programs saw the clock (`tx.clockMs`), so a long run, a trial somebody looked at and a write
 * made offline are run once. Rules go by the write's date.
 */
export const RUN_CLOCK = Object.freeze({ clockBehindMs: 86_400_000 })
const VALID_PID = /^[A-Za-z0-9._-]{1,64}$/u

/** @returns {string} */
function assertValidPid(/** @type {unknown} */ pid) {
  if (typeof pid !== 'string' || !VALID_PID.test(pid) || pid === '.' || pid === '..') {
    throw new TypeError('proc:invalid_pid')
  }
  return pid
}

/** @param {string} rootPid */
export function processTreeTopic(rootPid) {
  return PROCESS_TREE_PREFIX + assertValidPid(rootPid)
}

/** @param {unknown} topic @returns {topic is string} */
export function isProcessTreeTopic(topic) {
  return typeof topic === 'string' && topic.startsWith(PROCESS_TREE_PREFIX) &&
    VALID_PID.test(topic.slice(PROCESS_TREE_PREFIX.length)) &&
    topic.slice(PROCESS_TREE_PREFIX.length) !== '.' &&
    topic.slice(PROCESS_TREE_PREFIX.length) !== '..'
}

/** @param {unknown} topic @returns {string | null} */
export function processTreeRoot(topic) {
  return isProcessTreeTopic(topic) ? topic.slice(PROCESS_TREE_PREFIX.length) : null
}

/**
 * Walk a process table's `parentPid` links (or extract the root from a `proc-tree/<root>` topic)
 * to resolve the stable root PID of a process tree.
 * @param {string} pid
 * @param {Readonly<Record<string, { parentPid?: string | null }>> | null} [procs]
 * @param {string | null} [topic]
 * @returns {string}
 */
export function processGroupRoot(pid, procs, topic) {
  const fromTopic = processTreeRoot(topic)
  if (fromTopic !== null) return fromTopic
  let current = pid
  const seen = new Set()
  while (typeof current === 'string' && Object.hasOwn(procs ?? {}, current) && procs?.[current]?.parentPid) {
    if (seen.has(current)) throw new TypeError('Cyclic process ancestry')
    seen.add(current)
    current = /** @type {string} */ (procs?.[current]?.parentPid) // the loop's condition
  }
  return current
}

/** Resolve the owning topic (`proc-tree/<root>` or `fallback`) for a PID. */
/**
 * @param {string} pid
 * @param {Parameters<typeof processGroupRoot>[1]} [procs]
 * @param {string} [fallback]
 */
export function processTopicForPid(pid, procs = null, fallback = 'procs') {
  const root = processGroupRoot(pid, procs, null)
  return typeof root === 'string' && VALID_PID.test(root) && root !== '.' && root !== '..'
    ? PROCESS_TREE_PREFIX + root
    : fallback
}

/** Format a human/CLI-addressable process reference (`<topic>:<pid>` or bare `<pid>` for the default topic). */
/** @param {string | null | undefined} topic @param {string} pid */
export function formatProcessAddress(topic, pid, defaultTopic = 'procs') {
  assertValidPid(pid)
  if (typeof topic !== 'string' || !topic || topic === defaultTopic) return pid
  return `${topic}:${pid}`
}

/** Parse `<topic>:<pid>` or bare `<pid>` into `{ topic, pid }`. */
/** @param {unknown} address */
export function parseProcessAddress(address, fallbackTopic = 'procs') {
  if (typeof address !== 'string' || !address) throw new TypeError('proc:invalid_address')
  const sep = address.lastIndexOf(':')
  if (sep > 0) {
    const topic = address.slice(0, sep)
    const pid = assertValidPid(address.slice(sep + 1))
    return { topic, pid }
  }
  return { topic: fallbackTopic, pid: assertValidPid(address) }
}

/** `node` and `js` alone: one prompt. */
const NODE_PROFILE = Object.freeze({
  id: 'node',
  title: 'Node.js',
  inputModel: 'line-repl',
  warmTemplate: 'node',
  virtualHttp: false,
  stagedEditor: false,
  rebaseLineMode: true,
  holdForBarrier: false,
  frameLayout: 'stream',
  predictMinCol: 0,
})

/**
 * Canonical interactive program profiles shared across Chronolog OS UIs (Desktop, CLI clients,
 * embedded terminals) so input mode, line-rebasing, staged editing, virtual HTTP, and warm-template
 * eligibility are declared once upstream instead of hardcoded per app.
 *
 * @typedef {object} ProgramInteractionProfile
 * @property {string} id
 * @property {string} title
 * @property {'raw-tui' | 'line-repl'} inputModel
 * @property {string | null} warmTemplate
 * @property {boolean} virtualHttp
 * @property {boolean} stagedEditor
 * @property {boolean} rebaseLineMode
 * @property {boolean} holdForBarrier
 * @property {'transcript' | 'stream'} frameLayout
 * @property {number} predictMinCol
 */
export const PROGRAM_INTERACTION_PROFILES = Object.freeze({
  pi: Object.freeze({
    id: 'pi',
    title: 'Pi Agent',
    inputModel: 'raw-tui',
    warmTemplate: null,
    virtualHttp: true,
    stagedEditor: false,
    rebaseLineMode: false,
    holdForBarrier: true,
    frameLayout: 'transcript',
    predictMinCol: 4,
  }),
  nano: Object.freeze({
    id: 'nano',
    title: 'Nano',
    inputModel: 'raw-tui',
    warmTemplate: null,
    virtualHttp: false,
    stagedEditor: true,
    rebaseLineMode: false,
    holdForBarrier: false,
    frameLayout: 'stream',
    predictMinCol: 0,
  }),
  python: Object.freeze({
    id: 'python',
    title: 'Python REPL',
    inputModel: 'line-repl',
    warmTemplate: 'python3',
    virtualHttp: false,
    stagedEditor: false,
    rebaseLineMode: true,
    holdForBarrier: false,
    frameLayout: 'stream',
    predictMinCol: 0,
  }),
  python3: Object.freeze({
    id: 'python3',
    title: 'Python REPL',
    inputModel: 'line-repl',
    warmTemplate: 'python3',
    virtualHttp: false,
    stagedEditor: false,
    rebaseLineMode: true,
    holdForBarrier: false,
    frameLayout: 'stream',
    predictMinCol: 0,
  }),
  sqlite3: Object.freeze({
    id: 'sqlite3',
    title: 'SQLite',
    inputModel: 'line-repl',
    warmTemplate: 'sqlite3',
    virtualHttp: false,
    stagedEditor: false,
    rebaseLineMode: true,
    holdForBarrier: false,
    frameLayout: 'stream',
    predictMinCol: 0,
  }),
  js: NODE_PROFILE,
  node: NODE_PROFILE,
  bc: Object.freeze({
    id: 'bc',
    title: 'Calculator (bc)',
    inputModel: 'line-repl',
    warmTemplate: null,
    virtualHttp: false,
    stagedEditor: false,
    rebaseLineMode: true,
    holdForBarrier: false,
    frameLayout: 'stream',
    predictMinCol: 0,
  }),
})

/**
 * Resolve the interactive profile for an OS program name or path (defaults to a generic cooked line REPL).
 * @param {unknown} name
 * @returns {Readonly<ProgramInteractionProfile>}
 */
export function describeOsProgram(name) {
  const base = String(name ?? '').split('/').at(-1)?.toLowerCase() ?? ''
  if (Object.hasOwn(PROGRAM_INTERACTION_PROFILES, base)) return /** @type {Record<string, Readonly<ProgramInteractionProfile>>} */ (PROGRAM_INTERACTION_PROFILES)[base]
  if (base === 'rnano') return /** @type {Readonly<ProgramInteractionProfile>} */ (PROGRAM_INTERACTION_PROFILES.nano)
  return Object.freeze({
    id: base || 'process',
    title: base || 'Process',
    inputModel: 'line-repl',
    warmTemplate: null,
    virtualHttp: false,
    stagedEditor: false,
    rebaseLineMode: true,
    holdForBarrier: false,
    frameLayout: 'stream',
    predictMinCol: 0,
  })
}

export const JOBS_FORMAT = 'chronolog-os-jobs/v1'
/** The ceiling of one job input: what `exec` budgets when neither the OS nor the job sets one. */
export const JOB_MAX_FUEL = 256_000_000_000

/**
 * The budget of one input to a CPython process: a job's line, the kernel's cell, and in either the
 * start before it. CPython needs about 3 billion to start and run a cell, and
 * importing IPython 4 to 5.6 billion (DX9). pip is heavier: `pip list` takes 3.2
 * billion and installing two small wheels from the wheelhouse, with list, uninstall and freeze,
 * 6.3 billion (DX8e), more with the IPython start before it. Installing numpy and pandas takes 25 billion,
 * and one product of two 2000 by 2000 matrices 43 billion: vector code uses some 30 billion a second.
 */
export const PYTHON_FUEL = 256_000_000_000
/**
 * The limits of the image's CPython package (`tool.limits`), for every run of python3, pip and
 * their children: room for pip's builds, which start the C compiler within this fuel budget.
 */
export const PYTHON_LIMITS = Object.freeze({ maxMemoryBytes: 2 * 1024 ** 3, maxFuel: PYTHON_FUEL })

/** The pinned IPython libraries (python-libs.json), each mounted at /pkg/<name>/lib. */
export const IPYTHON_LIBS = Object.freeze(['asttokens', 'decorator', 'executing', 'ipython', 'ipython-pygments-lexers',
  'matplotlib-inline', 'prompt-toolkit', 'pure-eval', 'pygments', 'stack-data', 'traitlets', 'wcwidth'])
/** The libraries the image ships with its Python: IPython's and pip. */
export const PYTHON_IMAGE_LIBS = Object.freeze([...IPYTHON_LIBS, 'pip'].sort())
/**
 * argv[0] of a CPython process: the interpreter's own path. A bare `python3` is not a file on a
 * process's PATH (/pkg/python3 is a directory), so getpath would take the working directory for the
 * executable's and look there for a build tree; this also gives `sys.executable` a real path.
 */
export const PYTHON_EXECUTABLE = '/pkg/python3/bin/python3.wasm'
/** Where pip installs (the user site, `lib/python3.13/site-packages` below it): the shared drive. */
export const PYTHON_USER_BASE = '/mnt/shared/.venv'

/**
 * The environment of a CPython process. /pkg/python3 is its home; site puts the image's libraries
 * on its path (a `.pth`) and, once pip has installed something, the user site on the shared drive
 * ahead of them; sitecustomize adds every other mounted library (/pkg/<name>/lib). (pip's own
 * settings are chronolog_pip's DEFAULTS.) A one-shot run gets the same from the python3 package; a
 * process gets it from whoever spawns it.
 * - PYTHON_BASIC_REPL: the plain REPL, since WASI has no termios for the new one (which would
 *   warn at every start and fall back to it anyway).
 * - IPYTHONDIR: IPython's profile in the process's own /tmp, not in a home on the shared drive
 *   (which would warn at every start where it is not writable, and share every user's profile).
 * - PYTEST_*: pytest as WASI runs it, wherever it comes from (a library mount or pip): no
 *   faulthandler, no cache directory on the drive, sys-level capture, and plugins only by `-p`.
 */
export function pythonEnv() {
  return {
    PATH: OS_PATH, PYTHONHOME: '/pkg/python3', PYTHONPATH: '/pkg/python3/lib/python3.13', PYTHONUSERBASE: PYTHON_USER_BASE,
    PYTHONDONTWRITEBYTECODE: '1', PYTHONHASHSEED: '0', PYTHONUTF8: '1', PYTHON_BASIC_REPL: '1', IPYTHONDIR: '/tmp/ipython',
    PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1', PYTEST_ADDOPTS: '-p no:faulthandler -p no:cacheprovider --capture=sys',
  }
}

const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/u

/**
 * The argv of a command line that is a single program with plain arguments, or null when the
 * line needs the shell (pipes, redirections, expansions, several commands). Single and double
 * quotes group words; a double-quoted `$`, backquote or backslash needs the shell.
 */
export function foregroundArgv(/** @type {unknown} */ line) {
  if (typeof line !== 'string') return null
  /** @type {string[]} */
  const argv = []
  let i = 0
  const text = line.trim()
  while (i < text.length) {
    while (text[i] === ' ' || text[i] === '\t') i++
    if (i >= text.length) break
    let word = ''
    let quoted = false
    while (i < text.length && text[i] !== ' ' && text[i] !== '\t') {
      const c = text[i]
      if (c === "'" || c === '"') {
        const end = text.indexOf(c, i + 1)
        if (end < 0) return null
        const inner = text.slice(i + 1, end)
        if (c === '"' && /[$`\\]/u.test(inner)) return null
        word += inner
        quoted = true
        i = end + 1
      } else if (PLAIN_WORD.test(c)) {
        word += c
        i++
      } else {
        return null
      }
    }
    if (!quoted && argv.length === 0 && word.includes('=')) return null // an assignment prefix
    argv.push(word)
  }
  return argv.length > 0 && /^[A-Za-z0-9._/-]{1,80}$/u.test(argv[0]) ? argv : null
}

/**
 * Store a compiled job program and its `wasi-proc-v3` descriptor; returns the descriptor ref.
 * `packages` (name -> ref) are the image's `/pkg` mounts, pinned in the descriptor as an OS's shell
 * descriptor pins them for one-shot runs: the descriptor a process tree admits then fixes what a
 * job sees, and an exec only adds the packages installed since. `image` names the image (Chronolog's
 * `putWasiImage`) whose packages it mounts instead, under its own `packages`: the descriptor then
 * stays one small node and a run fetches only the packages it reads. A job may query the log, as a
 * one-shot run may; what it may write is the exec's `writes`.
 * @param {import('./shapes.mjs').Cas} cas
 * @param {ContinuationProgram} program
 * @param {{ maxFuel?: number, packages?: import('./shapes.mjs').PackageRefs, image?: string | null }} [options]
 */
export async function putJobProgram(cas, program, { maxFuel = JOB_MAX_FUEL, packages = {}, image = null } = {}) {
  const { putWasiProcV3Descriptor, putWasmContinuationProgram, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } = await kernel()
  const programRef = await putWasmContinuationProgram(cas, program, 'public')
  return putWasiProcV3Descriptor(cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: programRef,
    maxMemoryBytes: program.maxMemoryBytes,
    maxFuel,
    // As the shell's: a job may ask its log (sql, query) through /dev/chronolog.
    queriesLog: true,
    ...(image !== null ? { image } : {}),
    ...(Object.keys(packages).length > 0 ? { packages: Object.fromEntries(Object.entries(packages).sort(([a], [b]) => a < b ? -1 : 1)) } : {}),
  })
}

/** @typedef {Parameters<typeof import('@chronolog/peer-session/kernel').putWasmContinuationProgram>[1]} ContinuationProgram */
/** @typedef {{ file?: string, aliasOf?: string, argv?: string[], env?: Record<string, string>, maxFuel?: number }} JobIndexEntry */
/**
 * @typedef {object} ImageJobsOptions
 * @property {{ format: string, programs: Record<string, JobIndexEntry> }} index `jobs.json`
 * @property {(path: string) => Uint8Array | Promise<Uint8Array>} readFile
 * @property {number} [maxFuel]
 * @property {string} image
 */
/**
 * Store an index's job programs (`chronolog-os-jobs/v1`) and return the OS `jobs` map: `{ command:
 * descriptorRef }`, or `{ descriptor, argv, env, maxFuel }` for an entry that sets them (a launcher
 * such as `ipython`). `readFile(path)` returns the bytes of a file the index names. Each
 * descriptor names `image`, the OS's image.
 */
export async function imageJobs(/** @type {import('./shapes.mjs').Cas} */ cas, /** @type {ImageJobsOptions} */ { index, readFile, maxFuel = JOB_MAX_FUEL, image }) {
  if (index?.format !== JOBS_FORMAT || !index.programs || typeof index.programs !== 'object') throw new Error('JOBS_INDEX_INVALID')
  /** @type {import('./shapes.mjs').JobMap} */
  const out = {}
  /** @type {Map<string, string>} */
  const stored = new Map()
  const fileOf = (/** @type {JobIndexEntry} */ entry) => entry.aliasOf ? index.programs[entry.aliasOf]?.file : entry.file
  // A descriptor's fuel caps every input, so a program's is the largest its commands set (Python's).
  const fuelOf = (/** @type {string} */ file) => Math.max(maxFuel, ...Object.values(index.programs)
    .filter(entry => fileOf(entry) === file && Number.isSafeInteger(entry.maxFuel)).map(entry => /** @type {number} */ (entry.maxFuel)))
  for (const [command, entry] of Object.entries(index.programs)) {
    const file = fileOf(entry)
    if (typeof file !== 'string') throw new Error(`JOBS_INDEX_INVALID:${command}`)
    if (!stored.has(file)) {
      const manifest = JSON.parse(new TextDecoder().decode(await readFile(file.replace(/\.wasm$/u, '.json'))))
      const bytes = await readFile(file)
      if (!(bytes instanceof Uint8Array)) throw new Error(`JOBS_FILE_MISSING:${file}`)
      stored.set(file, await putJobProgram(cas, readContinuationFile(manifest, bytes, file), { maxFuel: fuelOf(file), image }))
    }
    const extra = Object.fromEntries(/** @type {const} */ (['argv', 'env', 'maxFuel']).filter(key => entry[key] !== undefined).map(key => [key, entry[key]]))
    const descriptor = /** @type {string} */ (stored.get(file)) // set above
    out[command] = Object.keys(extra).length > 0 ? { descriptor, ...extra } : descriptor
  }
  return out
}

/**
 * @typedef {object} ExecOnOsOptions
 * @property {string} name
 * @property {readonly string[]} argv
 * @property {string} pid
 * @property {import('./shapes.mjs').TtySize} tty
 * @property {string | null} [cwd]
 * @property {Record<string, string> | null} [env]
 * @property {Partial<import('./shapes.mjs').ProcPermissions>} [permissions]
 * @property {readonly string[] | null} [writes]
 * @property {boolean} [useTemplate]
 * @property {{ path: string, digest: string }} [protectFile]
 * @property {string} [procs]
 * @property {string} [domain]
 * @property {string} [operationId]
 * @property {boolean} [attest]
 */
/**
 * `useTemplate: true` requests a clean fork for eligible interactive jobs. A
 * changed profile or drive still boots normally. See procs.describe.templatePrograms.
 * Start `argv` as a foreground job of `os/<name>` on a terminal of `tty` ({ cols, rows }). Returns
 * the process. `permissions` says who else may type into it, step it, signal it or fork it
 * (`owner` by default; a shared terminal passes `writers`). `writes` are the topics it may write
 * (`["db"]` for `chronolog.execute`); what a step writes arrives there with that step.
 * @param {import('./shapes.mjs').OsApp} app
 * @param {ExecOnOsOptions} options
 * @returns {Promise<import('./shapes.mjs').ProcView | null>}
 */
export async function execOnOs(app, {
  name, argv, pid, tty, cwd = null, env = null, permissions, writes = null, useTemplate = false, protectFile, procs = 'procs', domain: rawDomain,
  operationId = `os.exec.${globalThis.crypto.randomUUID()}`, attest = true,
}) {
  if (procs === PROCESS_TREE_PREFIX) procs = processTreeTopic(pid)
  const topic = `os/${name}`
  const domain = resolveTopicDomain(app, topic, rawDomain)
  const input = {
    command: { argv: argv.map(String), ...(cwd !== null ? { cwd } : {}), ...(env !== null ? { env } : {}) },
    pid, tty: { cols: tty.cols, rows: tty.rows }, ...(permissions ? { permissions } : {}), ...(writes ? { writes } : {}),
  }
  const updates = [
    { topic, command: 'exec', input },
    { topic: procs, command: 'start', input: { command: 'start', arguments: { pid, ...(protectFile !== undefined && { protectFile }), ...(useTemplate ? { useTemplate: true } : {}) } } },
  ]
  let phase = 'submit'
  try {
    if (typeof app.sync !== 'function') {
      const preview = /** @type {import('./shapes.mjs').LogBranchSubmitResult} */ (await app.submit({ operationId, updates }))
      if (!preview.accepted) throw new Error(`OS_EXEC_REFUSED:${preview.outcomes?.find(o => o.outcome !== 'accepted')?.reason ?? 'refused'}`)
      return /** @type {import('./shapes.mjs').ProcTreeState | undefined} */ (preview.states?.[procs])?.procs?.[pid] ??
        /** @type {import('./shapes.mjs').ProcView | null} */ (await app.query(procs, { query: 'get', arguments: { pid } }))
    }
    const { observeOperation, submitOperation } = await import('./operation.mjs')
    const op = await submitOperation(app, { domain, operationId, attest, updates })
    phase = 'materialized'
    const folded = async () => {
      const done = await observeOperation(op)
      if (done.outcome !== 'accepted') throw new Error(`OS_EXEC_REFUSED:${done.rejectionCode ?? 'refused'}`)
    }
    await folded()
    // caughtUp: a new device's sync returns before its checkpoint is installed
    phase = 'readback'
    await /** @type {Required<typeof app>} */ (app).caughtUp() // an application that syncs catches up
    // The sync may have found the write late: it is written again, and stands once it folds here again
    await folded()
    return /** @type {import('./shapes.mjs').ProcView | null} */ (await app.query(procs, { query: 'get', arguments: { pid } }))
  } catch (error) {
    const { operationError } = await import('./operation.mjs')
    throw operationError(error, operationId, phase)
  }
}
