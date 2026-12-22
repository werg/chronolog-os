//! Browser- & Workers-safe Chronolog-native Wasm OS helpers (ZERO `node:*` imports!).
//!
//! Use this entry point from browser pages, Web Workers, or Cloudflare Workers where
//! `chronolog-shell.wasm` and `os-topic.mjs` source text are loaded via `fetch()` or bundled assets.

import { observeOperation, submitOperation, operationError, refusalReason } from './operation.mjs'
import { DEFAULT_PROGRAM_BUILTINS, notaryPolicy } from '@chronolog/peer-session'
import { submitAuthorTime } from './author-time.mjs'
import { base64ToBytes, bytesToBase64 } from './base64.mjs'
import {
  casRef,
  computeBlobDagHash,
  putBlobDag,
  putPackageDag,
  putWasiProcV3Descriptor,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'
import { FIRST_UID, normalizeAnonymousNamesConfig, normalizeOwnersConfig, RESULTS_KEPT } from './accounts.mjs'
import { putWasiToolPackage } from './wasi-package.mjs'
import READ_ONLY_COMMANDS from './read-only-commands.mjs'

/** @import { BindTopicParams, BoundOs, Cas, CasRef, JobMap, JobSpec, KeptRun, LogBranchSubmitResult, OsAccounts, OsApp, OsConfig, OsOwner, OsPackage, OsRun, OsState, OsSummary, PackageRefs, RunRecord, RunResult, Session } from './shapes.mjs' */
/** @typedef {Pick<Session, 'cas' | 'sync' | 'caughtUp' | 'query'> & { session: Pick<import('./shapes.mjs').LogSession, 'bindTopic' | 'bindTopics' | 'domainOfTopic' | 'fetchContent'> & Partial<Pick<import('./shapes.mjs').LogSession, 'authority'>> }} OsBindApp a session that may bind topics */

export { submitAuthorTime, base64ToBytes, READ_ONLY_COMMANDS }
export { openSandbox, normalizeDrivePath, toGuestPath } from './sandbox.mjs'
export {
  classifyEffectCommand,
  describeJobEffects,
  effectsForJob,
  EXTERNAL_EFFECT_TOOL_JOBS,
  JOB_EFFECTS,
} from './effect-jobs.mjs'
export {
  collectJobContentHashes,
  createProcessTemplatePool,
  DEFAULT_TEMPLATE_MAX,
  DEFAULT_TEMPLATE_PROGRAMS,
  DEFAULT_TEMPLATE_TTY,
  deterministicForkSeed,
  ensureWarmProcessTemplate,
  ensureWarmProgramTemplates,
  ensureWarmPythonRepl,
  findWarmProcessTemplate,
  isCleanTemplateProcess,
  normalizeTemplatePermissions,
  procTreeTemplateTransport,
  pythonReplTemplatePid,
  sameTemplatePermissions,
  shouldUseTemplate,
  TEMPLATE_PERMISSIONS,
  TEMPLATE_PREFIX,
  templateForkUpdates,
  templatePidFor,
  templateProfileKey,
  templateSpawnUpdates,
  warmTemplateForkUpdates,
} from './proc-templates.mjs'
export {
  isCookedLineTty,
  isRawTuiTty,
  posixTerminalInputPolicy,
  shouldCommitSharedResize,
  shouldRebaseLineInput,
  slimProcessRecord,
  slimProcessTree,
  slimStepHistory,
  stepHasContent,
  terminalPreviewBarrier,
} from './proc-interactions.mjs'
export {
  coprocessBackupDelayMs,
  createProcessCoprocessor,
  PROC_ACTIVITY_FORMAT,
  procActivityTopic,
  processLiveStatus,
} from './proc-coprocessor.mjs'
export { describeOsProgram, PROGRAM_INTERACTION_PROFILES } from './jobs.mjs'

export const WASI_PROC_V3_EXCEPTIONS_V1 = 'wasm-eh-v1'

/**
 * How long a write may take to reach the signers, and so how far it may be backdated: two
 * minutes, generous for flaky networks and short offline spells. A write arriving later is
 * refused as `late`, an ordinary rejection its author resubmits. OS operations never wait for
 * finality; only an app that hooks into it (a registry claim) waits about this long.
 */
export const OS_SETTLEMENT_WINDOW_MS = 120_000

/** @typedef {Exclude<import('@chronolog/peer-session').SettlementPolicy, 'none'>} OsSettlementPolicy a policy with signers (never `'none'`) */

/**
 * Self-hosted or serverless settlement: the log's owner and admin devices anchor it (majority),
 * so no service is trusted. Nothing becomes final while too few of them are online, which only
 * delays transactions that opt into finality (registry claims). `osSettlement`
 * falls back to it only when the host offers no anchor key.
 * @type {OsSettlementPolicy}
 */
export const OWNER_SETTLEMENT = Object.freeze({
  signers: Object.freeze({ roles: Object.freeze(/** @type {const} */ (['owner', 'admin'])) }),
  quorum: 'majority',
  slackMs: OS_SETTLEMENT_WINDOW_MS,
  intervalMs: 10_000,
})

/**
 * Settlement for a log (or a domain) that hosts an OS: pass the result as `createLog`'s `finality` or
 * as a domain's `finality` in the genesis.
 *
 * A host that offers an anchor key (`info.anchorKeyHex`, e.g. a Tendriller page service) is the
 * notary by default: it anchors alone, debounced (at most every 10 s, only when the log changed),
 * so finality never depends on the owner being online. The log does not depend on it: its order
 * is authored, and with no host key this returns `OWNER_SETTLEMENT`. `overrides` adjusts the
 * window (tests use a short one).
 * @param {{ anchorKeyHex?: string } | null} [info]
 * @param {Omit<Partial<OsSettlementPolicy>, 'signers' | 'quorum'>} [overrides]
 * @returns {OsSettlementPolicy}
 */
export function osSettlement(info, overrides = {}) {
  const key = info?.anchorKeyHex
  if (typeof key !== 'string' || !key) return Object.keys(overrides).length ? { ...OWNER_SETTLEMENT, ...overrides } : OWNER_SETTLEMENT
  return /** @type {OsSettlementPolicy} */ (notaryPolicy(key, { slackMs: OS_SETTLEMENT_WINDOW_MS, intervalMs: 10_000, ...overrides }))
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
// The OS's caps: what its largest program may use (CPython's 512 MiB, its pip builds' fuel). Each
// program runs within its package's own limits (`tool.limits`): the shell and the image's tools in
// 64 MiB, the compiler in 256 MiB. A run's fuel is the cap unless the run or the OS's policy asks
// for less; a program's package may give it less (Chronolog's docs/WASI_PROCESSES.md, "Program limits").
const DEFAULT_MAX_MEMORY = 1024 * 1024 * 1024
const DEFAULT_MAX_FUEL = 40_000_000_000
// The shell's own memory. It has no fuel budget of its own: every command it starts runs within it.
// With it every OS run has a limited program, which Chronolog proves once its process proofs
// commit packages' limits (upstream DX20).
export const SHELL_LIMITS = Object.freeze({ maxMemoryBytes: 64 * 1024 * 1024 })
const TEXT_DECODER = new TextDecoder()
const TEXT_ENCODER = new TextEncoder()

/** @param {unknown} name @returns {string} */
export function osTopic(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`OS_NAME_INVALID:${name}`)
  return `os/${name}`
}

/** @param {{ drive?: string, packages?: Record<string, OsPackage> }} [options] @returns {OsState} */
export function osTopicState({ drive = 'vfs', packages = {} } = {}) {
  return {
    format: 'chronolog-os/v1',
    drive,
    accounts: {},
    nextUid: FIRST_UID,
    packages,
    driveOutput: null,
    staged: null,
  }
}

/**
 * @param {CasRef} descriptor
 * @param {{ owners?: readonly OsOwner[] | null, claimedAccounts?: boolean, anonymousNames?: string, maxFuel?: number, sudoTopic?: string | null, jobs?: JobMap, procs?: string }} [options]
 * @returns {OsConfig}
 */
export function osTopicConfig(descriptor, {
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  maxFuel = DEFAULT_MAX_FUEL,
  sudoTopic = null,
  jobs = {},
  procs = 'procs',
} = {}) {
  if (sudoTopic !== null && (typeof sudoTopic !== 'string' || sudoTopic === '')) throw new Error('OS_SUDO_TOPIC_INVALID')
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs) || typeof procs !== 'string' || !procs) throw new Error('OS_JOBS_INVALID')
  const normalizedOwners = normalizeOwnersConfig(owners, 'OS_OWNERS_INVALID')
  const anonMode = normalizeAnonymousNamesConfig(anonymousNames, 'OS_ANONYMOUS_NAMES_INVALID')
  return {
    derive: { descriptors: [descriptor] },
    // How many runs' records the topic keeps (os-topic.mjs)
    results: RESULTS_KEPT,
    ...(maxFuel !== DEFAULT_MAX_FUEL ? { maxFuel } : {}),
    ...(normalizedOwners !== null ? { owners: normalizedOwners } : {}),
    ...(claimedAccounts ? { accounts: 'claimed' } : {}),
    ...(anonMode !== 'generated' ? { anonymousNames: anonMode } : {}),
    ...(sudoTopic !== null ? { sudo: sudoTopic } : {}),
    ...(Object.keys(jobs).length > 0 ? { jobs } : {}),
    ...(procs !== 'procs' ? { procs } : {}),
  }
}

/** Whether `cas` holds the whole DAG under `hash` (in its store, not only in this process's index). @param {Cas} cas @param {string} hash @returns {Promise<boolean>} */
async function holdsDag(cas, hash) {
  if (!await cas.ensureLoaded(hash, 'public')) return false
  const node = await cas.get(hash, 'public')
  if (node === null) return false
  return (await Promise.all(node.links.map(link => holdsDag(cas, link)))).every(Boolean)
}

/**
 * Store `bytes` as a public blob DAG unless `cas` already holds all of it. A reopened session's
 * CAS index does not list the store's earlier nodes, so storing the 1.26 MB shell again would
 * compress and write every chunk again; hashing it and reading the nodes back is much cheaper.
 * @param {Cas} cas
 * @param {Uint8Array} bytes
 */
async function putBlobOnce(cas, bytes) {
  const hash = computeBlobDagHash(bytes)
  if (await holdsDag(cas, hash)) return { hash, bytes: bytes.byteLength }
  return putBlobDag(cas, bytes, 'public')
}

const validLimits = (/** @type {{ maxFuel: number, maxMemoryBytes: number }} */ { maxFuel, maxMemoryBytes } = /** @type {{ maxFuel: number, maxMemoryBytes: number }} */ ({})) => Number.isSafeInteger(maxFuel) && maxFuel >= 1 &&
  Number.isSafeInteger(maxMemoryBytes) && maxMemoryBytes >= 65536 && maxMemoryBytes <= 4 * 1024 ** 3 && maxMemoryBytes % 65536 === 0

/**
 * @typedef {object} InstallOsHostFromBytesOptions
 * @property {Uint8Array | null} [shellWasmBytes]
 * @property {CasRef | null} [shell]
 * @property {string} osTopicSource `os-topic.mjs`
 * @property {string | null} [accountsSource] `accounts.mjs`
 * @property {PackageRefs | null} [packages] mounted under `/pkg`, over the image's
 * @property {CasRef | null} [image]
 * @property {string} [exceptions]
 * @property {number} [maxFuel]
 * @property {number} [maxMemoryBytes]
 */
/**
 * An OS's parts, stored. `shell` is its package; `shellRef` its bytes, when they were given.
 * @typedef {{ descriptor: CasRef, module: string, imports: Record<string, string>, shellRef: CasRef | null, shellHash: string | null, shell: CasRef }} InstalledOsHost
 */
/**
 * Store the OS's shell, descriptor and reducer in `cas`. The shell (its bytes: `shellRef`) is the
 * package `sh` with SHELL_LIMITS, the run's program and /pkg/sh. `maxFuel` and `maxMemoryBytes` are the
 * descriptor's caps, within which every package's own limits apply. `image` names an image
 * (Chronolog's `putWasiImage`) whose packages the descriptor mounts under its own `packages`,
 * instead of pinning each: the descriptor stays one node, and a run fetches only what it reads.
 * `shell` is the shell's stored package (an OS image root's), in place of `shellWasmBytes`.
 * @param {Cas} cas
 * @param {InstallOsHostFromBytesOptions} options
 * @returns {Promise<InstalledOsHost>}
 */
export async function installOsHostFromBytes(cas, { shellWasmBytes = null, shell = null, osTopicSource, accountsSource = null,
  packages = null, image = null, exceptions, maxFuel = DEFAULT_MAX_FUEL, maxMemoryBytes = DEFAULT_MAX_MEMORY }) {
  if (!validLimits({ maxFuel, maxMemoryBytes })) throw new Error('OS_INVALID_LIMITS')
  if (exceptions !== undefined && exceptions !== WASI_PROC_V3_EXCEPTIONS_V1) {
    throw new Error('OS_EXCEPTIONS_PROFILE_INVALID')
  }
  if (typeof accountsSource !== 'string' && typeof osTopicSource === 'string' && osTopicSource.includes('./accounts.mjs')) {
    throw new Error('OS_ACCOUNTS_SOURCE_REQUIRED')
  }
  /** @type {Record<string, string>} */
  const files = typeof accountsSource === 'string'
    ? { 'index.mjs': osTopicSource, 'accounts.mjs': accountsSource }
    : { 'index.mjs': osTopicSource }
  if ((shell === null) === (shellWasmBytes === null)) throw new Error('OS_SHELL_REQUIRED')
  const [{ hash: shellHash }, topicPkg, imports] = await Promise.all([
    shell === null ? putBlobOnce(cas, /** @type {Uint8Array} */ (shellWasmBytes)) : { hash: null },
    putPackageDag(cas, {
      name: 'chronolog-os/os-topic',
      version: '1.0.0',
      runtime: 'esm-quickjs',
      files,
      exports: { '.': 'index.mjs' },
      builtins: ['chronolog:derive', 'chronolog:crypto'],
    }, 'public'),
    seedStandardModules(cas),
  ])
  const shellRef = shellHash === null ? null : casRef(shellHash)
  shell ??= (await putWasiToolPackage(cas, { name: 'sh', wasmRef: shellRef, limits: SHELL_LIMITS })).ref
  const descriptor = await putWasiProcV3Descriptor(cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: shell,
    // The shell is also /pkg/sh, the shell that system(), popen() and exec run.
    packages: { ...packages, sh: shell },
    ...(image !== null ? { image } : {}),
    ...(exceptions !== undefined ? { exceptions: WASI_PROC_V3_EXCEPTIONS_V1 } : {}), // the one it may be
    queriesLog: true,
    maxMemoryBytes,
    maxFuel,
  })
  return { descriptor, module: topicPkg.ref, imports, shellRef, shellHash, shell }
}

// An OS image root: one node naming everything an OS takes from its image, so a host holds and
// shares one root and a page pins one reference (`config.osImage`). It links the packages' image
// (Chronolog `chronolog-wasi-image/v1`), the shell package, the OS descriptor with the default
// limits and the job descriptors (each names the image). A device that creates an OS from a root
// reads this node alone: no package, job build or shell byte.
export const OS_IMAGE_ROOT_FORMAT = 'chronolog-os-image-root/v1'
const CAS_REF = /^cas:sha256-([0-9a-f]{64})$/u
/** @typedef {{ format: string, image: CasRef, shell: CasRef, descriptor: CasRef, jobs: JobMap, exceptions: string | null }} OsImageRoot */
const sortedJson = (/** @type {unknown} */ value) => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
const jobRefs = (/** @type {JobMap} */ jobs) => Object.values(jobs).map(job => typeof job === 'string' ? job : job?.descriptor)

/** @param {unknown} input @returns {OsImageRoot} */
function validOsImageRoot(input) {
  const value = /** @type {OsImageRoot | null} */ (input) // each field is checked below
  const ref = (/** @type {unknown} */ v) => typeof v === 'string' && CAS_REF.test(v)
  if (!value || typeof value !== 'object' || value.format !== OS_IMAGE_ROOT_FORMAT || !ref(value.image) || !ref(value.shell) ||
      !ref(value.descriptor) || !value.jobs || typeof value.jobs !== 'object' || Array.isArray(value.jobs) ||
      !jobRefs(value.jobs).every(ref) || (value.exceptions !== null && value.exceptions !== WASI_PROC_V3_EXCEPTIONS_V1) ||
      Object.keys(value).some(k => !['format', 'image', 'shell', 'descriptor', 'jobs', 'exceptions'].includes(k))) {
    throw new Error('OS_IMAGE_ROOT_INVALID')
  }
  return value
}
const rootLinks = (/** @type {OsImageRoot} */ root) => [...new Set([root.image, root.shell, root.descriptor, ...jobRefs(root.jobs)].map(r => /** @type {RegExpExecArray} */ (CAS_REF.exec(r))[1]))].sort()

/** Store an OS image root (`OS_IMAGE_ROOT_FORMAT`); returns its ref. @param {Cas} cas @param {Omit<OsImageRoot, 'format' | 'jobs' | 'exceptions'> & { jobs?: JobMap, exceptions?: string | null }} root @returns {Promise<CasRef>} */
export async function putOsImageRoot(cas, { image, shell, descriptor, jobs = {}, exceptions = null }) {
  const root = validOsImageRoot({ format: OS_IMAGE_ROOT_FORMAT, image, shell, descriptor, jobs, exceptions: exceptions ?? null })
  return casRef(await cas.put(TEXT_ENCODER.encode(sortedJson(root)), rootLinks(root), 'public'))
}

/**
 * Read an OS image root. A store without the node asks `fetchNode(hash)` for it (the node alone,
 * never what it links). Its bytes and links must be exactly what `putOsImageRoot` writes.
 * @param {Cas} cas
 * @param {unknown} ref
 * @param {{ fetchNode?: FetchNode | null }} [options]
 * @returns {Promise<OsImageRoot>}
 */
export async function readOsImageRoot(cas, ref, { fetchNode = null } = {}) {
  const hash = typeof ref === 'string' ? CAS_REF.exec(ref)?.[1] : undefined
  if (hash === undefined) throw new Error('OS_IMAGE_ROOT_INVALID')
  let node = await cas.ensureLoaded(hash, 'public') ? await cas.get(hash, 'public') : null
  if (node === null && fetchNode !== null) {
    await fetchNode(hash)
    node = await cas.ensureLoaded(hash, 'public') ? await cas.get(hash, 'public') : null
  }
  if (node === null) throw new Error(`OS_IMAGE_ROOT_MISSING:${ref}`)
  let root
  try { root = validOsImageRoot(JSON.parse(TEXT_DECODER.decode(node.bytes))) } catch { throw new Error('OS_IMAGE_ROOT_INVALID') }
  if (sortedJson(root) !== TEXT_DECODER.decode(node.bytes) || rootLinks(root).join() !== [...node.links].join()) throw new Error('OS_IMAGE_ROOT_INVALID')
  return root
}

/** @param {string} b64 */
export function base64ToUtf8(b64) {
  return TEXT_DECODER.decode(base64ToBytes(b64))
}

/**
 * @typedef {object} OsVfsPolicyOptions
 * @property {string} [homePrefix]
 * @property {readonly string[]} [adminPaths]
 * @property {readonly string[]} [lockedPaths]
 * @property {number} [maxFileBytes]
 */
/** @param {string} accountsTopic @param {OsVfsPolicyOptions} [options] */
export function osVfsPolicy(accountsTopic, { homePrefix = '/home', adminPaths = ['/system'], lockedPaths, maxFileBytes } = {}) {
  return { accountsTopic, homePrefix, adminPaths,
    ...(lockedPaths !== undefined ? { lockedPaths } : {}),
    ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
  }
}

/**
 * @typedef {object} BindOsVfsOptions
 * @property {string} accountsTopic
 * @property {string} [drive]
 * @property {string} [domain]
 * @property {OsVfsPolicyOptions} [policy]
 * @property {Record<string, string>} [imports]
 * @property {boolean} [sync]
 */
/** Bind a drive with native path policy. Use only for a new drive, not to migrate a live binding. @param {OsBindApp} app @param {BindOsVfsOptions} options */
export async function bindOsVfs(app, { accountsTopic, drive = 'vfs', domain = 'os', policy, imports, sync = true } = /** @type {BindOsVfsOptions} */ ({})) {
  imports ??= await seedStandardModules(app.cas)
  const bound = await app.session.bindTopic(osVfsBinding(app, { accountsTopic, drive, domain, policy, imports }))
  if (bound.ok === false) throw new Error(`OS_VFS_BIND_REFUSED:${drive}:${bound.code ?? 'refused'}`)
  if (sync) await app.sync()
  return drive
}

/**
 * The `bindTopic` parameters of an OS drive (`bindOsVfs`), checked as it checks them.
 * @param {OsBindApp} app
 * @param {{ accountsTopic: string, drive: string, domain: string, policy?: OsVfsPolicyOptions, imports: Record<string, string> }} options
 */
function osVfsBinding(app, { accountsTopic, drive, domain, policy, imports }) {
  if (app.session.authority?.latest().registers.bindings.has(drive)) throw new Error(`OS_VFS_ALREADY_BOUND:${drive}`)
  if (app.session.domainOfTopic(drive) !== domain || app.session.domainOfTopic(accountsTopic) !== domain) {
    throw new Error('OS_VFS_DOMAIN_MISMATCH')
  }
  const builtins = Object.fromEntries(['chronolog:crypto', 'chronolog:pages', 'chronolog:prolly', 'chronolog:blob']
    .map(name => [name, DEFAULT_PROGRAM_BUILTINS[name]]))
  return { domain, topic: drive, module: imports['chronolog/vfs'], imports, builtins, config: { policy: osVfsPolicy(accountsTopic, policy) } }
}

/** The standard module of an OS topic: the drive, a SQL database (`db`, `db/<name>`) or a Git source repo. @param {string} topic */
function osTopicModule(topic) {
  if (topic === 'vfs') return 'chronolog/vfs'
  if (/^db(\/[A-Za-z0-9_.-]+)?$/u.test(topic)) return 'chronolog/sql'
  if (topic === 'source' || topic.startsWith('source/')) return 'chronolog/source'
  return null
}

/**
 * Bind an OS topic as every OS binds it: `vfs` with native path policy against `accountsTopic`
 * (bindOsVfs), `db`/`db/<name>` to `chronolog/sql`, `source`/`source/<name>` to `chronolog/source`.
 * Returns false for a topic that is none of these.
 * @param {OsBindApp} app
 * @param {string} topic
 * @param {{ accountsTopic: string, domain?: string, imports?: Record<string, string>, sync?: boolean }} options
 */
export async function bindOsTopic(app, topic, { accountsTopic, domain = 'os', imports, sync = true } = /** @type {{ accountsTopic: string, domain?: string, imports?: Record<string, string>, sync?: boolean }} */ ({})) {
  const module = osTopicModule(topic)
  if (module === null) return false
  imports ??= await seedStandardModules(app.cas)
  if (module === 'chronolog/vfs') {
    await bindOsVfs(app, { accountsTopic, drive: topic, domain, imports, sync })
    return true
  }
  const bound = await app.session.bindTopic({ domain, topic, module: imports[module], imports,
    ...(module === 'chronolog/source' ? { exportName: 'sourceRepo' } : {}) })
  if (bound.ok === false) throw new Error(`OS_TOPIC_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  if (sync) await app.sync()
  return true
}

/**
 * Bind the opt-in mail ledger and sudo vote against the same OS account namespace. `minQuorum`
 * raises every sudo request's quorum to at least that many yes votes. `voters` says whose requests
 * and ballots count: `members`, `signed-in` (the default: members and signed-in guests) or
 * `anyone` (anonymous guests too, which lets one person vote many times). For root runs, bind the
 * OS topic with `sudoTopic` set to the same sudo topic.
 * @param {OsBindApp} app
 * @param {OsServicesFromBytesOptions & { domain?: string }} options
 */
export async function bindOsServicesFromBytes(app, options = /** @type {OsServicesFromBytesOptions & { domain?: string }} */ ({})) {
  const { mail = 'mail', sudo = 'sudo' } = options
  const bindings = await prepareOsServiceBindingsFromBytes(app, { ...options, pendingAccounts: false })
  const results = await app.session.bindTopics(bindings)
  for (const [i, bound] of results.entries()) {
    if (bound.ok === false) throw new Error(`OS_SERVICE_BIND_REFUSED:${bindings[i].topic}:${bound.code ?? 'refused'}`)
  }
  await app.sync()
  return { mail, sudo }
}

/**
 * The mail ledger and the sudo vote, and the sources they are built from.
 * @typedef {object} OsServicesFromBytesOptions
 * @property {string} accountsTopic
 * @property {string | null} [mail] its topic; null for no mail
 * @property {string | null} [sudo] its topic; null for no sudo
 * @property {number} [minQuorum]
 * @property {string} [voters]
 * @property {string} servicesSource `os-services-topic.mjs`
 * @property {string} accountsSource
 * @property {string} stagedTopicSource
 */
/** @typedef {OsServicesFromBytesOptions & { domain?: string, pendingAccounts?: boolean }} PrepareOsServiceBindingsFromBytesOptions */
/**
 * Prepare binding parameters for the OS's `alsoBind` callback. Set `pendingAccounts` when the
 * same batch introduces the accounts topic in this domain.
 * @param {Pick<OsBindApp, 'cas' | 'session'>} app
 * @param {PrepareOsServiceBindingsFromBytesOptions} options
 * @returns {Promise<BindTopicParams[]>}
 */
export async function prepareOsServiceBindingsFromBytes(app, {
  accountsTopic, domain = 'os', mail = 'mail', sudo = 'sudo', minQuorum = 1, voters = 'signed-in', pendingAccounts = false,
  servicesSource, accountsSource, stagedTopicSource,
} = /** @type {PrepareOsServiceBindingsFromBytesOptions} */ ({})) {
  checkSudoRules({ minQuorum, voters })
  const topics = /** @type {[string, string][]} */ ([['mail', mail], ['sudo', sudo]].filter(([, topic]) => topic !== null))
  const accountsDomain = app.session.domainOfTopic(accountsTopic)
  if (!topics.length || new Set(topics.map(([, topic]) => topic)).size !== topics.length ||
      (accountsDomain !== domain && !(pendingAccounts && accountsDomain === undefined)) || topics.some(([, topic]) =>
        topic === accountsTopic || app.session.domainOfTopic(topic) !== domain || app.session.authority?.latest().registers.bindings.has(topic))) {
    throw new Error('OS_SERVICE_TOPICS_INVALID')
  }
  const { module, imports } = await putOsServices(app, { servicesSource, accountsSource, stagedTopicSource })
  return topics.map(([exportName, topic]) =>
    ({ domain, topic, module, exportName, imports, config: osServiceConfig(exportName, { accountsTopic, minQuorum, voters }) }))
}

/**
 * Bring a log's bound mail ledger and sudo vote to these sources and rules, keeping their state, so
 * a log bound before a fix gets it. A topic is bound again (needs `bind`) only when its module,
 * imports or config differ; a topic that is not bound is left alone. Returns the topics bound
 * again, and submits nothing when none differ.
 * @param {OsBindApp} app
 * @param {OsServicesFromBytesOptions} options
 */
export async function upgradeOsServicesFromBytes(app, {
  accountsTopic, mail = 'mail', sudo = 'sudo', minQuorum = 1, voters = 'signed-in', servicesSource, accountsSource, stagedTopicSource,
} = /** @type {OsServicesFromBytesOptions} */ ({})) {
  checkSudoRules({ minQuorum, voters })
  const bindings = app.session.authority?.latest().registers.bindings
  const { module, imports } = await putOsServices(app, { servicesSource, accountsSource, stagedTopicSource })
  /** @type {string[]} */
  const upgraded = []
  for (const [exportName, topic] of /** @type {[string, string | null][]} */ ([['mail', mail], ['sudo', sudo]])) {
    const bound = topic === null ? undefined : bindings?.get(topic)
    if (topic === null || !bound) continue
    const config = osServiceConfig(exportName, { accountsTopic, minQuorum, voters })
    if (bound.module === module && bound.exportName === exportName && canonicalJson(bound.imports) === canonicalJson(imports) &&
        canonicalJson(bound.config ?? null) === canonicalJson(config)) continue
    const done = await app.session.bindTopic({ domain: bound.domain, topic, module, exportName, imports,
      builtins: bound.builtins ?? {}, initialState: bound.initialState ?? null, config })
    if (done.ok === false) throw new Error(`OS_SERVICE_UPGRADE_REFUSED:${topic}:${done.code ?? 'refused'}`)
    upgraded.push(topic)
  }
  if (upgraded.length > 0) await app.sync()
  return { upgraded }
}

function checkSudoRules(/** @type {{ minQuorum: number, voters: string }} */ { minQuorum, voters }) {
  if (!Number.isSafeInteger(minQuorum) || minQuorum < 1 || minQuorum > 64) throw new Error('OS_SUDO_MIN_QUORUM_INVALID')
  if (!['members', 'signed-in', 'anyone'].includes(voters)) throw new Error('OS_SUDO_VOTERS_INVALID')
}

const osServiceConfig = (/** @type {string} */ exportName, /** @type {{ accountsTopic: string, minQuorum: number, voters: string }} */ { accountsTopic, minQuorum, voters }) => exportName === 'sudo'
  ? { accountsTopic, ...(minQuorum !== 1 ? { minQuorum } : {}), ...(voters !== 'signed-in' ? { voters } : {}) }
  : { accountsTopic }

const canonicalJson = (/** @type {unknown} */ value) => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v)

/** @param {Pick<OsBindApp, 'cas'>} app @param {Pick<OsServicesFromBytesOptions, 'servicesSource' | 'accountsSource' | 'stagedTopicSource'>} sources */
async function putOsServices(app, { servicesSource, accountsSource, stagedTopicSource }) {
  const imports = await seedStandardModules(app.cas)
  const { ref: module } = await putPackageDag(app.cas, {
    name: 'chronolog-os/services-topic', version: '1.0.0', runtime: 'esm-quickjs',
    files: { 'index.mjs': servicesSource, 'accounts.mjs': accountsSource, 'staged-topic.mjs': stagedTopicSource },
    exports: { '.': 'index.mjs' }, builtins: ['chronolog:crypto'],
  }, 'public')
  return { module, imports }
}

/** @typedef {(config: OsConfig) => readonly BindTopicParams[] | null | undefined | Promise<readonly BindTopicParams[] | null | undefined>} AlsoBind more topics for the same authority fact */
/**
 * @typedef {object} BindInstalledOsOptions
 * @property {string} topic
 * @property {string} drive
 * @property {string} domain
 * @property {OsVfsPolicyOptions} [drivePolicy]
 * @property {CasRef} descriptor
 * @property {string} module
 * @property {Record<string, string>} imports
 * @property {CasRef | null} shellRef
 * @property {OsConfig} config
 * @property {AlsoBind | null} [alsoBind]
 */
/**
 * Bind an installed OS topic, its drive when the drive is in its domain and not bound yet, and the
 * topics `alsoBind(config)` names (`bindTopic` parameters, given the OS binding's config: its job
 * descriptors for a process tree), in one authority fact.
 * @param {OsBindApp} app
 * @param {BindInstalledOsOptions} options
 * @returns {Promise<BoundOs>}
 */
export async function bindInstalledOs(app, { topic, drive, domain, drivePolicy, descriptor, module, imports, shellRef, config, alsoBind = null }) {
  /** @type {{ code: string, params: BindTopicParams }[]} */
  const binds = [{ code: 'OS_BIND_REFUSED', params: { domain, topic, module, imports, config, initialState: osTopicState({ drive }) } }]
  // A page can supply its own drive program and policy in the same fact.
  // Never synthesize a second binding or silently discard a requested policy.
  const extra = (await alsoBind?.(config)) ?? []
  const drives = extra.filter(params => params.topic === drive)
  if (drives.length) {
    if (drivePolicy !== undefined || drives.length > 1) throw new Error('OS_VFS_POLICY_CONFLICT')
    if (drives[0].domain !== domain || app.session.domainOfTopic(drive) !== domain) throw new Error('OS_VFS_DOMAIN_MISMATCH')
    if (app.session.authority?.latest().registers.bindings.has(drive)) throw new Error('OS_VFS_ALREADY_BOUND')
  } else if (app.session.domainOfTopic(drive) === domain && !app.session.authority?.latest().registers.bindings.has(drive)) {
    binds.push({ code: 'OS_VFS_BIND_REFUSED', params: osVfsBinding(app, { accountsTopic: topic, drive, domain, policy: drivePolicy, imports }) })
  }
  for (const params of extra) binds.push({ code: 'OS_ALSO_BIND_REFUSED', params })
  const results = await app.session.bindTopics(binds.map(b => b.params))
  for (const [i, bound] of results.entries()) {
    if (bound.ok === false) throw new Error(`${binds[i].code}:${binds[i].params.topic}:${bound.code ?? 'refused'}`)
  }
  await app.caughtUp()
  return { topic, descriptor, shellRef, state: /** @type {OsSummary} */ (await app.query(topic, null)) }
}

/**
 * What an OS is bound with, whatever its image comes from.
 * @typedef {object} CreateOsSettings
 * @property {string} name
 * @property {string} [domain]
 * @property {string} [drive]
 * @property {readonly OsOwner[] | null} [owners]
 * @property {boolean} [claimedAccounts]
 * @property {string} [anonymousNames] `generated` or `allow`
 * @property {OsVfsPolicyOptions} [drivePolicy]
 * @property {string} [exceptions]
 * @property {number} [maxFuel]
 * @property {number} [maxMemoryBytes]
 * @property {string | null} [sudoTopic]
 */
/**
 * @typedef {CreateOsSettings & { shellWasmBytes: Uint8Array, osTopicSource: string, accountsSource?: string | null,
 *   packages?: PackageRefs | null }} CreateOsFromBytesOptions
 */
/** Browser-safe `createOs` using pre-fetched `chronolog-shell.wasm` bytes and `os-topic.mjs` source. @param {OsBindApp} app @param {CreateOsFromBytesOptions} options */
export async function createOsFromBytes(app, {
  name,
  shellWasmBytes,
  osTopicSource,
  accountsSource = null,
  domain = 'os',
  drive = 'vfs',
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  drivePolicy,
  packages = null,
  exceptions,
  maxFuel, maxMemoryBytes,
  sudoTopic = null,
} = /** @type {CreateOsFromBytesOptions} */ ({})) {
  const topic = osTopic(name)
  const host = await installOsHostFromBytes(app.cas, {
    shellWasmBytes, osTopicSource, accountsSource, packages, exceptions, maxFuel, maxMemoryBytes,
  })
  return bindInstalledOs(app, { ...host, topic, drive, domain, drivePolicy,
    config: osTopicConfig(host.descriptor, { owners, claimedAccounts, anonymousNames, maxFuel, sudoTopic }) })
}

/**
 * @typedef {CreateOsSettings & { image: CasRef, osTopicSource: string, accountsSource?: string | null,
 *   jobs?: Record<string, CasRef | JobSpec | null>, procs?: string, imageDigest?: string | null, alsoBind?: AlsoBind | null }} CreateOsFromImageOptions
 *   a null in `jobs` drops the image's job
 */
/**
 * Create `os/<name>` from an OS image root (`putOsImageRoot`) the device need not hold: it reads
 * the root node alone (from the log's host or a peer, by hash) and binds the root's descriptor and
 * job builds, naming the root in the binding (`config.osImage`). Nothing of the image is stored or
 * uploaded: when the host shares the root (Tendriller hosts keep one copy per host), the bind
 * sends none of it, and a run fetches only the packages it reads. Other limits than the root's
 * give the OS its own descriptor, one small node over the same image. `imageDigest` is the
 * binding's `image` (os.mjs `osImageDigest`).
 * @param {OsBindApp} app
 * @param {CreateOsFromImageOptions} options
 */
export async function createOsFromImage(app, {
  name,
  image,
  osTopicSource,
  accountsSource = null,
  domain = 'os',
  drive = 'vfs',
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  drivePolicy,
  exceptions,
  maxFuel, maxMemoryBytes,
  sudoTopic = null,
  jobs = {},
  procs = 'procs',
  imageDigest = null,
  alsoBind = null,
} = /** @type {CreateOsFromImageOptions} */ ({})) {
  const topic = osTopic(name)
  const host = await installOsHostFromImage(app.cas, { image, fetchNode: fetchNodeAlone(app), osTopicSource, accountsSource,
    exceptions, maxFuel, maxMemoryBytes })
  const allJobs = /** @type {JobMap} */ (Object.fromEntries(Object.entries({ ...host.jobs, ...jobs }).filter(([, job]) => job !== null)))
  const config = osTopicConfig(host.descriptor, { owners, claimedAccounts, anonymousNames, maxFuel, sudoTopic, jobs: allJobs, procs })
  return bindInstalledOs(app, { ...host, topic, drive, domain, drivePolicy, alsoBind,
    config: { ...config, osImage: image, ...(imageDigest !== null ? { image: imageDigest } : {}) } })
}

/** Fetch one content node by hash from the log's host or peers, without what it links. */
export const fetchNodeAlone = (/** @type {{ session: Pick<OsBindApp['session'], 'fetchContent'> }} */ app) => (/** @type {string} */ hash) => app.session.fetchContent([hash], undefined, { links: false })

/** @typedef {(hash: string) => Promise<unknown>} FetchNode brings one node into the store */
/**
 * @typedef {Pick<InstallOsHostFromBytesOptions, 'osTopicSource' | 'accountsSource' | 'exceptions' | 'maxFuel' | 'maxMemoryBytes'> &
 *   { image: CasRef, fetchNode?: FetchNode | null }} InstallOsHostFromImageOptions
 */
/**
 * `installOsHostFromBytes` from an OS image root: the root's shell, image and exceptions profile,
 * and its job builds (`jobs`). With the root's limits the descriptor is the root's own.
 * @param {Cas} cas
 * @param {InstallOsHostFromImageOptions} options
 * @returns {Promise<InstalledOsHost & { jobs: JobMap, osImage: CasRef }>}
 */
export async function installOsHostFromImage(cas, { image, fetchNode = null, osTopicSource, accountsSource = null, exceptions,
  maxFuel, maxMemoryBytes }) {
  const root = await readOsImageRoot(cas, image, { fetchNode })
  if (exceptions !== undefined && exceptions !== root.exceptions) throw new Error('OS_IMAGE_EXCEPTIONS_MISMATCH')
  const host = await installOsHostFromBytes(cas, { shell: root.shell, image: root.image, osTopicSource, accountsSource,
    exceptions: root.exceptions ?? undefined, maxFuel, maxMemoryBytes })
  return { ...host, jobs: root.jobs, osImage: image }
}

/** @type {WeakMap<object, Set<string>>} */
const COMMITTED_ACCOUNTS = new WeakMap()
const markCommittedAccount = (/** @type {OsApp} */ app, /** @type {string} */ topic) => {
  if (!app || typeof app !== 'object') return
  let set = COMMITTED_ACCOUNTS.get(app)
  if (!set) COMMITTED_ACCOUNTS.set(app, set = new Set())
  set.add(topic)
}
const hasCommittedAccount = (/** @type {OsApp} */ app, /** @type {string} */ topic) => COMMITTED_ACCOUNTS.get(app)?.has(topic) === true

/**
 * Whether a shell command only reads, by its programs (`read-only-commands.mjs`: plain data
 * clients can read too) and the absence of output redirection, `find -delete|-exec` and command
 * substitution. Conservative: anything it does not know is not read-only. It never decides what a
 * run may write; `runOnOs` only runs a read-only command as a simulation first.
 */
/** @param {string | null} [cmd] @param {readonly unknown[] | null} [argv] @param {typeof READ_ONLY_COMMANDS} [commands] */
export function likelyReadOnlyShellCommand(cmd = null, argv = null, commands = READ_ONLY_COMMANDS) {
  const readOnly = (/** @type {readonly string[]} */ tokens) => {
    const bin = String(tokens[0] ?? '').split('/').at(-1) ?? ''
    if (commands.programs.includes(bin)) return true
    if (bin === 'find') return !tokens.some(t => commands.findWrites.includes(t))
    // `sort -o FILE` (also `-ro FILE`, `--output=FILE`) and `uniq IN OUT` write a file
    if (bin === 'sort') return !tokens.some(t => /^(?:-[a-z]*o|--o)/iu.test(t))
    if (bin === 'uniq') return tokens.slice(1).filter(t => !t.startsWith('-')).length < 2
    if (bin === 'sqlite3') return tokens.some(t => t === '-readonly' || t === '--readonly' || t === '--version')
    const sub = Object.hasOwn(commands.subcommands, bin) ? /** @type {Readonly<Record<string, readonly string[]>>} */ (commands.subcommands)[bin] : undefined
    return sub !== undefined && tokens.length > 1 && sub.includes(String(tokens[1]))
  }
  const checkCmd = (/** @type {string | null | undefined} */ raw) => {
    const text = String(raw ?? '').trim()
    if (!text || /`|\$\(|<\(|>\(/u.test(text)) return false
    // Output redirection (`>`, `>>`, `2>`, `&>`, `>|`) anywhere but to /dev/null or another descriptor
    if (/(?:^|[^<>])(?:[0-9&]?>[>|]?)\s*(?!\/dev\/null\b|&[0-9]\b)\S/u.test(text)) return false
    for (const segment of text.split(/&&|\|\||[;|\n]/u)) {
      const tokens = segment.trim().split(/\s+/u).filter(Boolean)
      let i = 0
      while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[i])) i++
      if (i >= tokens.length) {
        if (tokens.length > 0) return false
        continue
      }
      if (!readOnly(tokens.slice(i))) return false
    }
    return true
  }
  if (Array.isArray(argv) && argv.length > 0) {
    const tokens = argv.map(String)
    const bin = tokens[0].split('/').at(-1)
    if (bin === 'sh' && tokens[1] === '-c' && tokens.length >= 3) {
      if (tokens.length >= 5 && tokens[2].includes('eval "$1"')) return checkCmd(tokens[4])
      if (tokens.length === 3) return checkCmd(tokens[2])
    }
    return readOnly(tokens)
  }
  return checkCmd(cmd)
}

const STANDARD_WRITES = new RegExp(READ_ONLY_COMMANDS.standardWrites, 'u')

/**
 * What a run on `topic` may write (`run.writes`): the caller's list, else the topics of the OS's
 * domain it may stage writes to (its policy's `writes` when it has one, else the standard `db`,
 * `sql`, `source`, `wm`, `mail` and `sudo` topics). A capability, never a guess from the command
 * text: the write signs the run alone, and the OS applies only the topics the run did write.
 *
 * It is the upper bound of what the write touches besides the drive, so it is also what this
 * device checks before submitting: a member is never offered a topic it may not write (the fold
 * would refuse the run's apply to it, `UNAUTHORIZED_WRITE`). A guest's standing depends on the
 * credential its write carries, so the fold alone decides it.
 */
/** @param {OsApp} app @param {string} topic @param {string} [domain] @param {readonly string[] | null} [writes] */
export async function osWriteCapability(app, topic, domain = 'os', writes = null) {
  const authority = app.session?.authority
  const me = app.publicKeyHex ?? app.session?.identity?.publicKeyHex
  const joined = typeof app.isReader === 'function' && app.isReader()
  const mayWrite = (/** @type {string} */ t) => !joined || typeof authority?.can !== 'function' || typeof me !== 'string' ||
    authority.can(me, 'write', t, Number.MAX_SAFE_INTEGER)
  if (writes !== null) return [...new Set(writes.map(String))].filter(mayWrite).sort()
  const topics = app.genesis?.domains?.find?.(d => d.domain === domain)?.topics ?? []
  const environment = /** @type {Pick<OsState, 'policy'> | null} */ (await app.query(topic, { query: 'environment' }).catch(() => null))
  const policy = Array.isArray(environment?.policy?.writes) ? new Set(environment.policy.writes) : null
  return topics.filter(t => (policy !== null ? policy.has(t) : STANDARD_WRITES.test(t)) && mayWrite(t)).sort()
}

/** Claim a named Unix account on `os/<name>` and ensure `/mnt/home/<name>` exists in `drive`. */
/**
 * @param {OsApp} app
 * @param {{ name: string, accountName?: string, operationId?: string, domain?: string, drive?: string }} options
 * @returns {Promise<OsSummary>}
 */
export async function claimOsAccount(app, { name, accountName, operationId, domain = 'os', drive = 'vfs' } = /** @type {{ name: string, accountName?: string, operationId?: string, domain?: string, drive?: string }} */ ({})) {
  const topic = osTopic(name)
  const op = await submitOperation(app, {
    domain, operationId,
    updates: [
      { topic, command: 'account', input: { name: accountName } },
      { topic: drive, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } },
    ],
  })
  const settled = await observeOperation(op)
  await observeOperation(op, 'caughtUp', () => app.caughtUp?.())
  if (settled.outcome !== 'accepted') throw new Error(`OS_ACCOUNT_REFUSED:${settled.rejectionCode ?? 'refused'}`)
  markCommittedAccount(app, topic)
  return /** @type {OsSummary} */ (await observeOperation(op, 'readback', () => app.query(topic, null)))
}

/**
 * Return `true` iff a simulated `os/<name>` run actually mutated VFS, staged writes, or accounts,
 * or ran as root.
 */
/**
 * @param {Partial<OsState> | null | undefined} simState
 * @param {Partial<RunRecord> | null | undefined} run the run's record (`outcomes[0].result`)
 * @param {{ count?: number, accounts?: OsAccounts | null } | null} [beforeState]
 */
export function isOsRunModifying(simState, run, beforeState = null) {
  if (!simState || typeof simState !== 'object') return false
  // What the run staged names its write (`opId`): an earlier command's stays in the state
  const opId = run?.opId
  /** @template {{ opId: string }} S @param {S | null | undefined} staged @returns {staged is S} */
  const own = staged => Boolean(staged) && /** @type {S} */ (staged).opId === opId
  if (own(simState.driveOutput) && Array.isArray(simState.driveOutput.commands) && simState.driveOutput.commands.length > 0) return true
  if (own(simState.staged) && simState.staged.topics && typeof simState.staged.topics === 'object' && Object.keys(simState.staged.topics).length > 0) return true
  // A root run always commits: it consumes its sudo approval even when it changes nothing else.
  if (typeof run?.sudo === 'string') return true
  const beforeAccounts = typeof beforeState?.count === 'number'
    ? beforeState.count
    : beforeState && typeof beforeState.accounts === 'object' && beforeState.accounts !== null
      ? Object.keys(beforeState.accounts).length
      : null
  const afterAccounts = simState.accounts && typeof simState.accounts === 'object'
    ? Object.keys(simState.accounts).length
    : null
  if (beforeAccounts !== null && afterAccounts !== null && afterAccounts > beforeAccounts) return true
  return false
}

/** Browser-safe `runOnOs`: submit-first runs, simulated read-only commands, the `attest: 'deferred'` fast path, and `LogBranch`. @param {OsApp} app @param {RunOnOsOptions} options @returns {Promise<OsRun>} */
export async function runOnOs(app, options = /** @type {RunOnOsOptions} */ ({})) {
  const operationId = options.operationId ?? 'os.' + globalThis.crypto.randomUUID()
  let phase = 'prepare'
  try {
    const run = await runCommand(app, { ...options, operationId })
    phase = 'output'
    return await withStreams(app, run)
  } catch (error) {
    throw operationError(error, operationId, phase)
  }
}

/**
 * A run result with each stream recorded as a blob (`stdoutRef`, `stderrRef`: one too large to
 * keep inline) read back into `stdout` / `stderr`, through `app.content`.
 * @param {OsApp} app
 * @param {OsRun} run
 * @returns {Promise<OsRun>}
 */
async function withStreams(app, run) {
  const result = run?.result
  if (!result || (result.stdoutRef === undefined && result.stderrRef === undefined)) return run
  /** @type {{ stdout?: string, stderr?: string }} */
  const streams = {}
  for (const stream of /** @type {const} */ (['stdout', 'stderr'])) {
    const ref = result[/** @type {const} */ (`${stream}Ref`)]
    if (typeof ref !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(ref)) continue
    const bytes = await app.content?.get(ref.slice('cas:sha256-'.length))
    if (!bytes) throw new Error(`CAS_MISSING_NODE:${ref}`)
    streams[stream] = TEXT_DECODER.decode(bytes)
  }
  return { ...run, result: { ...result, ...streams } }
}

/**
 * @typedef {object} RunOnOsOptions
 * @property {string} name the OS's
 * @property {string | null} [cmd] a shell line, or `argv`
 * @property {readonly unknown[] | null} [argv] each made a string
 * @property {string | Uint8Array | null} [stdin]
 * @property {string | null} [cwd]
 * @property {Record<string, string> | null} [env]
 * @property {string | null} [accountName] the account name to take on the first run
 * @property {readonly string[] | null} [writes]
 * @property {number | null} [maxFuel]
 * @property {boolean} [pure]
 * @property {string} [domain]
 * @property {string | null} [operationId]
 * @property {number | null} [authorTimeMs]
 * @property {'auto' | 'always' | 'never'} [ephemeral]
 * @property {boolean | 'deferred'} [attest]
 * @property {boolean} [wait]
 */
/** @param {OsApp} app @param {RunOnOsOptions} options @returns {Promise<OsRun>} */
async function runCommand(app, {
  name,
  cmd = null,
  argv = null,
  stdin = null,
  cwd = null,
  env = null,
  accountName = null,
  // What the run may write besides the drive (`run.writes`); by default every topic of the OS's
  // domain its policy lets a run write. Never inferred from the command text.
  writes = null,
  maxFuel = null,
  pure = false,
  domain = 'os',
  operationId = null,
  // The session's author clock (this device's time, kept above the newest anchor and its own last
  // write) when the command starts; see submitAuthorTime for the submit after a simulation.
  authorTimeMs = null,
  // `auto`: a read-only command (`likelyReadOnlyShellCommand`) runs as a simulation and is
  // submitted only if it wrote; any other is submitted at once (submit-first) and its local fold
  // is the result. `always`: simulate only. `never`: submit at once.
  ephemeral = 'auto',
  // Queue the intent at once and run the command afterwards, recording the execution claim as its
  // own fact: a command of any length is then never refused as late. `true` runs it before
  // signing and puts the claim in the same fact; use it only for commands far shorter than the
  // settlement window (offline, 'deferred' does the same).
  attest = 'deferred',
  wait = true,
} = /** @type {RunOnOsOptions} */ ({})) {
  const startedAtMs = authorTimeMs ?? app.session?.nextAuthorTime?.(domain) ?? Date.now()
  if (!['auto', 'always', 'never'].includes(ephemeral)) throw new Error(`OS_EPHEMERAL_INVALID:${String(ephemeral)}`)
  let submitAtMs = startedAtMs
  const topic = osTopic(name)
  const id = operationId ?? `os.${globalThis.crypto.randomUUID()}`
  const command = {
    ...(argv !== null ? { argv: argv.map(String) } : { cmd: String(cmd ?? '') }),
    ...(stdin !== null ? (typeof stdin === 'string' ? { stdin } : { stdinBase64: bytesToBase64(stdin) }) : {}),
    ...(cwd !== null ? { cwd } : {}),
    ...(env !== null ? { env } : {}),
    ...(accountName !== null ? { name: accountName } : {}),
  }
  const capability = await osWriteCapability(app, topic, domain, writes)
  const runInput = {
    command,
    ...(capability.length > 0 ? { writes: capability } : {}),
    ...(maxFuel !== null ? { maxFuel } : {}),
    ...(pure ? { pure: true } : {}),
  }
  // The run is the write's one signed part: the OS applies the drive and every topic the run
  // staged writes to right after it (derived applies), so its signed write set is exact.
  const updates = [{ topic, command: 'run', input: runInput }]
  if (typeof app.sync !== 'function') {
    const preview = await submitOperation(app, { operationId: id, updates })
    if (!preview.accepted) {
      return { operationId: id, result: null, code: refusalReason(preview) ?? 'os:refused', ephemeral: true, modified: false }
    }
    const st = /** @type {Partial<OsState>} */ (/** @type {LogBranchSubmitResult} */ (preview).states?.[topic] ?? await app.query(topic, null))
    const run = /** @type {RunRecord | undefined} */ (preview.outcomes?.[0]?.result)
    return { operationId: id, result: run?.result ?? null, wrote: run?.wrote, ephemeral: true, modified: isOsRunModifying(st, run) }
  }
  const simulateFirst = typeof app.simulate === 'function' && (ephemeral === 'always' ||
    (ephemeral === 'auto' && wait !== false && likelyReadOnlyShellCommand(cmd, argv)))
  if (simulateFirst && app.simulate) {
    const skipAccountCount = ephemeral === 'always' || (accountName === null && hasCommittedAccount(app, topic))
    const before = skipAccountCount ? null : /** @type {{ count: number } | null} */ (await app.query(topic, { query: 'accountCount' }))
    const sim = await app.simulate({ updates, operationId: id, authorTimeMs: startedAtMs })
    if (authorTimeMs === null) submitAtMs = submitAuthorTime(app, domain, startedAtMs)
    const simState = /** @type {OsState | undefined} */ (sim.states?.[topic]), ran = /** @type {RunRecord | undefined} */ (sim.outcomes?.[0]?.result)
    const allAccepted = Array.isArray(sim.outcomes) && sim.outcomes.length > 0 && sim.outcomes.every(o => o.outcome === 'accepted')
    const modified = ephemeral !== 'always' && allAccepted && isOsRunModifying(simState, ran, before)
    if (ephemeral === 'always' || !modified) {
      if (!allAccepted) {
        const reason = refusalReason(sim) ?? 'os:refused'
        return { operationId: id, result: null, code: reason, ephemeral: true, modified: false }
      }
      if (accountName === null && before !== null) markCommittedAccount(app, topic)
      return { operationId: id, result: ran?.result ?? null, ephemeral: true, modified: false }
    }
    // It wrote after all: submitted under the simulation's id and time, so it reuses that run
  }
  const op = await submitOperation(app, { domain, operationId: id, authorTimeMs: submitAtMs, attest, updates })
  if (!wait) return { operationId: id, operation: op, queued: true, ephemeral: false, modified: true }
  let rejectionCode = 'os:not_settled'
  if (attest === 'deferred') {
    // The local fold can answer while catch-up continues publishing the execution claim.
    // Surface delivery errors if they arrive before the result.
    const result = observeOperation(op)
    const done = await Promise.race([result, observeOperation(op, 'caughtUp', () => app.caughtUp?.()).then(() => result)])
    if (done.outcome !== 'accepted') rejectionCode = refusalReason(done) ?? 'os:refused'
  } else {
    const done = await observeOperation(op)
    if (done.outcome !== 'accepted') rejectionCode = refusalReason(done) ?? 'os:refused'
    await observeOperation(op, 'caughtUp', () => app.caughtUp?.())
  }
  // A native attachment submits a local ID. Only the stored receipt uses the binding scope.
  const found = await observeOperation(op, 'output', async () => {
    const receiptId = app.scopeOperationId?.(id) ?? id
    const receipt = /** @type {KeptRun | null} */ (await app.query(topic, { query: 'result', operationId: receiptId }))
    if (receipt && (receipt.operationId !== undefined || receiptId !== id) && receipt.operationId !== receiptId) {
      throw Object.assign(Error('OS_RECEIPT_MISMATCH'), { code: 'OS_RECEIPT_MISMATCH' })
    }
    return receipt
  })
  if (found !== null) {
    if (accountName === null) markCommittedAccount(app, topic)
    return { operationId: id, result: found.result, wrote: found.wrote, ephemeral: false, modified: true }
  }
  return { operationId: id, result: null, code: rejectionCode, ephemeral: false, modified: false }
}

const HEX_CAS_RE = /^(?:cas:sha256-)?([0-9a-f]{64})$/u
const toCasRef = (/** @type {unknown} */ value) => {
  const m = typeof value === 'string' ? HEX_CAS_RE.exec(value) : null
  return m ? `cas:sha256-${m[1]}` : null
}

/** @param {string} priority @returns {'idle' | 'explicit' | 'active'} */
function prefetchPriority(priority) {
  if (priority === 'active' || priority === 'high') return 'active'
  return priority === 'idle' ? 'idle' : 'explicit'
}

/** @param {ReturnType<Session['prefetch']>} handle @param {AbortSignal | undefined} signal */
function trackPrefetch(handle, signal) {
  if (!signal || typeof handle?.cancel !== 'function') return
  const cancel = () => handle.cancel()
  if (signal.aborted) return cancel()
  signal.addEventListener('abort', cancel, { once: true })
  handle.onRelease?.(() => signal.removeEventListener('abort', cancel))
}

/**
 * @typedef {object} PrefetchOsProcessOptions
 * @property {string | null} [descriptorRef]
 * @property {string | null} [checkpointRoot]
 * @property {string | null} [ramRoot]
 * @property {string} [priority]
 * @property {AbortSignal} [signal]
 */
/** Queue the unique process roots supported by this attachment. @param {OsApp} app @param {PrefetchOsProcessOptions} [options] */
export function prefetchOsProcess(app, { descriptorRef, checkpointRoot, ramRoot, priority = 'explicit', signal } = {}) {
  signal?.throwIfAborted()
  const descriptor = toCasRef(descriptorRef)
  const ckpt = toCasRef(checkpointRoot)
  const ram = toCasRef(ramRoot)
  const refs = new Set([descriptor, ckpt, ram].filter(ref => ref !== null))
  const rank = prefetchPriority(priority)
  let queued = 0
  if (descriptor && typeof app?.prefetchWasiDescriptor === 'function') {
    // Pass checkpointRoot / ramRoot alongside descriptorRef so Chronolog downloads the Wasm
    // program (+ off-thread compile) and checkpoint memoryRoot/metaRefs IN PARALLEL in one job.
    const descTarget = {
      descriptorRef: descriptor,
      ...(ckpt ? { checkpointRoot: ckpt } : {}),
      ...(ram && ram !== ckpt ? { ramRoot: ram } : {}),
      priority: rank,
    }
    trackPrefetch(app.prefetchWasiDescriptor(descTarget), signal)
    refs.delete(descriptor)
    if (ckpt) refs.delete(ckpt)
    if (ram) refs.delete(ram)
    queued += 1 + (ckpt ? 1 : 0) + (ram && ram !== ckpt ? 1 : 0)
  }
  if (refs.size && typeof app?.prefetch === 'function') {
    signal?.throwIfAborted()
    trackPrefetch(app.prefetch([...refs], { priority: rank }), signal)
    queued += refs.size
  }
  return { queued }
}

/**
 * Idle-warm a Chronolog OS shell topic's minimal cold-start working set (shell Wasm closure,
 * `/pkg/*` root manifests alone without unused package bodies, mounted VFS Prolly index + key
 * directory dentries, and optionally the nested WASI compute Worker via `app.warmCompute()`).
 * @param {OsApp} app
 * @param {PrefetchShellContentOptions & { warmCompute?: boolean }} [options]
 */
export async function prefetchOsShell(app, { warmCompute = false, ...options } = {}) {
  options.signal?.throwIfAborted()
  const warm = async () => warmCompute && typeof app?.warmCompute === 'function' && Boolean(await app.warmCompute())
  // Each is read for its value only after the rejections above are thrown
  const [worker, content] = await Promise.allSettled([warm(), prefetchShellContent(app, options)])
  options.signal?.throwIfAborted()
  const errors = [worker, content].filter(result => result.status === 'rejected').map(result => result.reason)
  if (errors.length > 1) throw new AggregateError(errors, 'Shell prefetch failed')
  if (worker.status === 'rejected' || content.status === 'rejected') throw errors[0]
  return { ...content.value, workerWarmed: worker.value }
}

/**
 * @typedef {object} PrefetchShellContentOptions
 * @property {string} [osTopic]
 * @property {string} [vfsTopic]
 * @property {readonly string[]} [driveDirs]
 * @property {string} [priority]
 * @property {AbortSignal} [signal]
 */
/** @param {OsApp} app @param {PrefetchShellContentOptions} [options] */
async function prefetchShellContent(app, {
  osTopic = 'os/desktop',
  vfsTopic = 'vfs',
  driveDirs = ['/', '/shared'],
  priority = 'explicit',
  signal,
} = {}) {
  signal?.throwIfAborted()
  const binding = app?.session?.authority?.latest?.()?.registers?.bindings?.get(osTopic)
  if (!binding) return { queued: 0, hasDriveRoot: false }
  const config = /** @type {{ derive?: { descriptors?: readonly (string | { ref?: string } | null)[] } } | undefined} */ (binding.config)
  const descriptors = Array.isArray(config?.derive?.descriptors) ? config.derive.descriptors : []
  const rawShellDesc = descriptors.find(d => typeof d === 'string' && HEX_CAS_RE.test(d))
    ?? (descriptors[0] && typeof descriptors[0] === 'object' ? (descriptors[0].ref ?? null) : null)
  const shellDesc = toCasRef(rawShellDesc)

  /** @type {string | null} */
  let driveRoot = null
  /** @type {Error | null} */
  let driveFailure = null
  if (shellDesc && vfsTopic && typeof app.prefetchWasiDescriptor === 'function') {
    try {
      const root = await app.query(vfsTopic, { query: 'treeRoot', arguments: {} })
      if (typeof root === 'string' && HEX_CAS_RE.test(root)) driveRoot = root
    } catch (error) {
      driveFailure = new Error('Could not prefetch the file tree. ' + (/** @type {Error | null} */ (error)?.message ?? error), { cause: error })
    }
  }
  signal?.throwIfAborted()
  let queued = 0
  const moduleRef = toCasRef(binding.module)
  if (moduleRef && typeof app.prefetch === 'function') {
    trackPrefetch(app.prefetch([moduleRef], { priority: 'idle' }), signal)
    queued += 1
  }
  if (shellDesc && typeof app.prefetchWasiDescriptor === 'function') {
    trackPrefetch(app.prefetchWasiDescriptor({
      descriptorRef: shellDesc,
      driveRoot,
      driveDirs,
      priority: prefetchPriority(priority),
    }), signal)
    queued += 1
  } else if (shellDesc) {
    queued += prefetchOsProcess(app, { descriptorRef: shellDesc, priority, signal }).queued
  }
  if (driveFailure) throw driveFailure
  return { queued, hasDriveRoot: Boolean(driveRoot) }
}

/**
 * @typedef {object} InstallWasiToolPackageOptions
 * @property {string} name
 * @property {Uint8Array | ArrayBuffer | readonly number[]} bytes
 * @property {string} [description]
 * @property {string} [osTopic]
 * @property {string} [domain]
 * @property {string} [operationId]
 */
/**
 * Package and install a standalone `wasi-proc-v3` binary tool onto an OS topic (`installPackage`).
 * @param {OsApp & Pick<Session, 'cas'>} app
 * @param {InstallWasiToolPackageOptions} options
 */
export async function installWasiToolPackage(app, {
  name,
  bytes,
  description = '',
  osTopic = 'os/desktop',
  domain = 'os',
  operationId = `os.installPkg.${globalThis.crypto.randomUUID()}`,
} = /** @type {InstallWasiToolPackageOptions} */ ({})) {
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const entryPath = `bin/${name}.wasm`
  const { hash } = await putBlobDag(app.cas, raw, 'public')
  const wasmRef = casRef(hash)
  const pkg = await putPackageDag(app.cas, {
    name,
    version: '1.0.0',
    runtime: 'wasi-proc-v3',
    fileRefs: { [entryPath]: wasmRef },
    wasm: { entry: entryPath, abi: 'wasi-proc-v3' },
    tool: {
      bin: { [name]: entryPath },
      ...(description ? { description } : {}),
    },
  }, 'public')
  const op = await submitOperation(app, {
    domain,
    operationId,
    updates: [{
      topic: osTopic,
      command: 'installPackage',
      input: { name, ref: pkg.ref, ...(description ? { description } : {}) },
    }],
  })
  const settled = await observeOperation(op)
  if (settled.outcome !== 'accepted') {
    const reason = refusalReason(settled) ?? 'os:install_rejected'
    throw Object.assign(new Error(reason), {
      code: 'OS_INSTALL_REJECTED', reason, operationId, phase: 'settlement', outcome: settled.outcome,
    })
  }
  return { name, ref: pkg.ref, wasmRef, bytes: raw.byteLength }
}
