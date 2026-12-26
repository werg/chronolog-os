//! Browser- & Workers-safe Chronolog-native Wasm OS helpers (ZERO `node:*` imports!).
//!
//! Use this entry point from browser pages, Web Workers, or Cloudflare Workers where
//! `chronolog-shell.wasm` is loaded via `fetch()` or a bundled asset. The reducers are this package's own
//! (`reducers.generated.mjs`), the same bytes here and on Node, loaded when an OS is made.

import { observeOperation, submitOperation, operationError, refusalReason } from './operation.mjs'
import { DEFAULT_PROGRAM_BUILTINS, notaryPolicy } from '@chronolog/peer-session'
import { afterTrial } from './trial.mjs'
import { base64ToBytes, bytesToBase64 } from './base64.mjs'
import {
  casRef,
  computeBlobDagHash,
  putBlobDag,
  putPackageDag,
  putWasiProcV3Descriptor,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROCESSES_V1,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel'
import { FIRST_UID, MEMBER_MAX_FUEL, normalizeAnonymousNamesConfig, normalizeOwnersConfig, RESULTS_KEPT } from './accounts.mjs'
import { COMMAND_SENDERS, RUN_CLOCK } from './jobs.mjs'
import { binaryOutputNote, isSealed, readRunOutput } from './run-output.mjs'
import { notRecorded } from './stopped.mjs'
import { putWasiToolPackage } from './wasi-package.mjs'
import { admitWasmProgram } from './wasm-admit.mjs'
import { canonicalJson, resolveTopicDomain } from './internal/util.mjs'
import READ_ONLY_COMMANDS from './read-only-commands.mjs'

/** @import { BindTopicParams, BoundOs, Cas, CasRef, JobMap, JobSpec, KeptRun, LogBranchSubmitResult, OsAccounts, OsApp, OsConfig, OsOwner, OsPackage, OsRun, OsState, OsSummary, PackageRefs, RunRecord, RunResult, Session } from './shapes.mjs' */
/** @typedef {Pick<Session, 'cas' | 'sync' | 'caughtUp' | 'query'> & { session: Pick<import('./shapes.mjs').LogSession, 'bindTopic' | 'bindTopics' | 'domainOfTopic' | 'fetchContent'> & Partial<Pick<import('./shapes.mjs').LogSession, 'authority'>> }} OsBindApp a session that may bind topics */

export { base64ToBytes, READ_ONLY_COMMANDS }
export { stoppedCommands, takeBackCommand, whenFolded } from './stopped.mjs'
export { binaryOutputNote, readRunOutput }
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

/** @typedef {Exclude<import('@chronolog/peer-session').SettlementPolicy, 'none'>} OsSettlementPolicy a policy with signers (never `'none'`) */

/**
 * Self-hosted or serverless settlement: the log's owner and admin devices vote on it (majority),
 * so no service is trusted. Nothing becomes final while too few of them are online, which only
 * delays transactions that opt into finality (registry claims). `osSettlement`
 * falls back to it only when the host offers no voter key.
 * @type {OsSettlementPolicy}
 */
export const OWNER_SETTLEMENT = Object.freeze({
  signers: Object.freeze({ roles: Object.freeze(/** @type {const} */ (['owner', 'admin'])) }),
  quorum: 'majority',
})

/**
 * Settlement for a log (or a domain) that hosts an OS: pass the result as `createLog`'s `finality` or
 * as a domain's `finality` in the genesis.
 *
 * A host that votes (`info.voterId`, e.g. a Tendriller page service) is the notary by default: it
 * votes alone, only when the log changed, so finality never depends on the owner being online.
 * The log does not depend on it: its order is authored, and with no voter this returns
 * `OWNER_SETTLEMENT`. `overrides` adjusts when votes are given (tests vote soon).
 * @param {{ voterId?: string } | null} [info]
 * @param {Omit<Partial<OsSettlementPolicy>, 'signers' | 'quorum'>} [overrides]
 * @returns {OsSettlementPolicy}
 */
export function osSettlement(info, overrides = {}) {
  const voter = info?.voterId
  if (typeof voter !== 'string' || !voter) return Object.keys(overrides).length ? { ...OWNER_SETTLEMENT, ...overrides } : OWNER_SETTLEMENT
  return /** @type {OsSettlementPolicy} */ (notaryPolicy(voter, overrides))
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
// The OS's caps: what its largest programs may use (2 GiB: CPython, the compilers, node) and what a member's run may
// (os-topic.mjs gives a visitor less). Each program runs within its package's own limits
// (`tool.limits`): the shell and the image's tools in 1 GiB, the compiler in 2 GiB. A run's fuel is
// the cap unless the run or the OS's policy asks for less; a program's package may give it less
// (Chronolog's docs/WASI_PROCESSES.md, "Program limits").
const DEFAULT_MAX_MEMORY = 2 * 1024 ** 3
// The shell's own memory, of which it takes what it uses: `tar`, `sort` and others are part of it. It has no fuel budget of its own: every command it starts runs within it.
// With it every OS run has a limited program, which Chronolog proves once its process proofs
// commit packages' limits (upstream DX20).
export const SHELL_LIMITS = Object.freeze({ maxMemoryBytes: 1024 ** 3 })

/** The shell's package, /pkg/sh, of a stored shell module. @param {Cas} cas @param {CasRef} wasmRef @param {{ builds?: Record<string, string> | null }} [options] @returns {Promise<CasRef>} */
export const putShellPackage = async (cas, wasmRef, { builds = null } = {}) =>
  (await putWasiToolPackage(cas, { name: 'sh', wasmRef, limits: SHELL_LIMITS, ...(builds ? { builds } : {}) })).ref

/**
 * The shell's own commands that are programs elsewhere: the image has each as `/pkg/<name>`, the
 * shell's package once more, which runs the command it is started as. So `subprocess.run(['ls'])`,
 * `make` and `find -exec rm` find them. A package with a program of the name comes before it.
 */
export const SHELL_COMMANDS = Object.freeze(('arch awk base64 basename bash cal cat chgrp chmod chown cksum cmp column comm cp csplit cut date dd diff dirname du ' +
  'echo egrep env envsubst expand expr factor false fgrep file find flock fmt fold getconf git grep groups gunzip gzip head hostname id install join jq link ' +
  'ln locale logname ls md5sum mkdir mktemp mv nice nl nohup nproc numfmt od paste patch pathchk pgrep pkill pr printf ps pwd readlink realpath rev ' +
  'rg rm rmdir sed seq setsid sha1sum sha224sum sha256sum sha384sum sha512sum shuf sleep sort split stat strings stty sync tac tail tar tee ' +
  'test timeout touch tput tr true truncate tsort tty uname unexpand uniq unlink unzstd wc which whoami xargs yes zcat zstd zstdcat').split(' '))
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
  maxFuel,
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
    ...(maxFuel !== undefined ? { maxFuel } : {}),
    ...(normalizedOwners !== null ? { owners: normalizedOwners } : {}),
    ...(claimedAccounts ? { accounts: 'claimed' } : {}),
    ...(anonMode !== 'generated' ? { anonymousNames: anonMode } : {}),
    ...(sudoTopic !== null ? { sudo: sudoTopic } : {}),
    ...RUN_CLOCK,
    ...(Object.keys(jobs).length > 0 ? { jobs } : {}),
    ...(procs !== 'procs' ? { procs } : {}),
  }
}

/** Whether `cas` holds the whole DAG under `hash` (in its store, not only in this process's index). @param {Cas} cas @param {string} hash @param {Set<string>} [seen] @returns {Promise<boolean>} */
async function holdsDag(cas, hash, seen = new Set()) {
  if (seen.has(hash)) return true
  seen.add(hash)
  if (!await cas.ensureLoaded(hash, 'public')) return false
  const node = await cas.get(hash, 'public')
  if (node === null) return false
  return (await Promise.all(node.links.map(link => holdsDag(cas, link, seen)))).every(Boolean)
}

/**
 * Store `bytes` as a public blob DAG unless `cas` already holds all of it. A reopened session's
 * CAS index does not list the store's earlier nodes, so storing the shell binary again would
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
 * @property {Record<string, string> | null} [shellBuilds] the builds `shellWasmBytes`'s package pins (`tool.builds`)
 * @property {CasRef | null} [shell]
 * @property {PackageRefs | null} [packages] mounted under `/pkg`, over the image's
 * @property {CasRef | null} [image]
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
export async function installOsHostFromBytes(cas, { shellWasmBytes = null, shellBuilds = null, shell = null,
  packages = null, image = null, maxFuel = MEMBER_MAX_FUEL, maxMemoryBytes = DEFAULT_MAX_MEMORY }) {
  if (!validLimits({ maxFuel, maxMemoryBytes })) throw new Error('OS_INVALID_LIMITS')
  if ((shell === null) === (shellWasmBytes === null)) throw new Error('OS_SHELL_REQUIRED')
  const [shellResult, topicPkg, imports] = await Promise.all([
    shell === null
      ? putBlobOnce(cas, /** @type {Uint8Array} */ (shellWasmBytes)).then(async ({ hash }) => {
        const ref = casRef(hash)
        return { shellHash: hash, shellRef: ref, shell: await putShellPackage(cas, ref, { builds: shellBuilds }) }
      })
      : { shellHash: null, shellRef: null, shell },
    import('./reducers.generated.mjs').then(({ REDUCERS }) => putPackageDag(cas, {
      name: 'chronolog-os/os-topic',
      version: '1.0.0',
      runtime: 'esm-quickjs',
      files: { 'index.mjs': REDUCERS['os-topic.mjs'], 'accounts.mjs': REDUCERS['accounts.mjs'] },
      exports: { '.': 'index.mjs' },
      builtins: ['chronolog:derive', 'chronolog:crypto'],
    }, 'public')),
    seedStandardModules(cas),
  ])
  const { shellHash, shellRef } = shellResult
  shell = shellResult.shell
  const descriptor = await putWasiProcV3Descriptor(cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: shell,
    // The shell is also /pkg/sh, the shell that system(), popen() and exec run.
    packages: { ...packages, sh: shell },
    ...(image !== null ? { image } : {}),
    // fork, waiting children, file modes and times: what `configure` and `make` need
    processes: WASI_PROC_V3_PROCESSES_V1,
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
/** @typedef {{ format: string, image: CasRef, shell: CasRef, descriptor: CasRef, jobs: JobMap }} OsImageRoot */
const sortedJson = (/** @type {unknown} */ value) => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
const jobRefs = (/** @type {JobMap} */ jobs) => Object.values(jobs).map(job => typeof job === 'string' ? job : job?.descriptor)

/** @param {unknown} input @returns {OsImageRoot} */
function validOsImageRoot(input) {
  const value = /** @type {OsImageRoot | null} */ (input) // each field is checked below
  const ref = (/** @type {unknown} */ v) => typeof v === 'string' && CAS_REF.test(v)
  if (!value || typeof value !== 'object' || value.format !== OS_IMAGE_ROOT_FORMAT || !ref(value.image) || !ref(value.shell) ||
      !ref(value.descriptor) || !value.jobs || typeof value.jobs !== 'object' || Array.isArray(value.jobs) ||
      !jobRefs(value.jobs).every(ref) ||
      Object.keys(value).some(k => !['format', 'image', 'shell', 'descriptor', 'jobs'].includes(k))) {
    throw new Error('OS_IMAGE_ROOT_INVALID')
  }
  return value
}
const rootLinks = (/** @type {OsImageRoot} */ root) => [...new Set([root.image, root.shell, root.descriptor, ...jobRefs(root.jobs)].map(r => /** @type {RegExpExecArray} */ (CAS_REF.exec(r))[1]))].sort()

/** Store an OS image root (`OS_IMAGE_ROOT_FORMAT`); returns its ref. @param {Cas} cas @param {Omit<OsImageRoot, 'format' | 'jobs'> & { jobs?: JobMap }} root @returns {Promise<CasRef>} */
export async function putOsImageRoot(cas, { image, shell, descriptor, jobs = {} }) {
  const root = validOsImageRoot({ format: OS_IMAGE_ROOT_FORMAT, image, shell, descriptor, jobs })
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
export async function bindOsVfs(app, { accountsTopic, drive = 'vfs', domain, policy, imports, sync = true } = /** @type {BindOsVfsOptions} */ ({})) {
  const resolvedDomain = resolveTopicDomain(app, drive, domain)
  imports ??= await seedStandardModules(app.cas)
  const bound = await app.session.bindTopic(osVfsBinding(app, { accountsTopic, drive, domain: resolvedDomain, policy, imports }))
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
  return { domain, topic: drive, module: imports['chronolog/vfs'], imports, builtins, config: { policy: osVfsPolicy(accountsTopic, policy), takesFrom: COMMAND_SENDERS, ...RUN_CLOCK } }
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
export async function bindOsTopic(app, topic, { accountsTopic, domain, imports, sync = true } = /** @type {{ accountsTopic: string, domain?: string, imports?: Record<string, string>, sync?: boolean }} */ ({})) {
  const module = osTopicModule(topic)
  if (module === null) return false
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  imports ??= await seedStandardModules(app.cas)
  if (module === 'chronolog/vfs') {
    await bindOsVfs(app, { accountsTopic, drive: topic, domain: resolvedDomain, imports, sync })
    return true
  }
  const bound = await app.session.bindTopic({ domain: resolvedDomain, topic, module: imports[module], imports, config: { takesFrom: COMMAND_SENDERS, ...RUN_CLOCK },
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
 * The mail ledger and the sudo vote.
 * @typedef {object} OsServicesFromBytesOptions
 * @property {string} accountsTopic
 * @property {string | null} [mail] its topic; null for no mail
 * @property {string | null} [sudo] its topic; null for no sudo
 * @property {number} [minQuorum]
 * @property {string} [voters]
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
  accountsTopic, domain, mail = 'mail', sudo = 'sudo', minQuorum = 1, voters = 'signed-in', pendingAccounts = false,
} = /** @type {PrepareOsServiceBindingsFromBytesOptions} */ ({})) {
  checkSudoRules({ minQuorum, voters })
  const topics = /** @type {[string, string][]} */ ([['mail', mail], ['sudo', sudo]].filter(([, topic]) => topic !== null))
  const resolvedDomain = resolveTopicDomain(app, topics[0]?.[1] ?? accountsTopic, domain)
  const accountsDomain = app.session.domainOfTopic(accountsTopic)
  if (!topics.length || new Set(topics.map(([, topic]) => topic)).size !== topics.length ||
      (accountsDomain !== resolvedDomain && !(pendingAccounts && accountsDomain === undefined)) || topics.some(([, topic]) =>
        topic === accountsTopic || app.session.domainOfTopic(topic) !== resolvedDomain || app.session.authority?.latest().registers.bindings.has(topic))) {
    throw new Error('OS_SERVICE_TOPICS_INVALID')
  }
  const { module, imports } = await putOsServices(app)
  return topics.map(([exportName, topic]) =>
    ({ domain: resolvedDomain, topic, module, exportName, imports, config: osServiceConfig(exportName, { accountsTopic, minQuorum, voters }) }))
}

/**
 * Bring a log's bound mail ledger and sudo vote to this package's program. Their state and their
 * rules stay: only `setSudoRules` changes those. A topic is bound again (needs `bind`) only when it
 * differs; one that is not bound is left alone. Returns the topics bound again.
 * @param {OsBindApp} app
 * @param {Pick<OsServicesFromBytesOptions, 'accountsTopic' | 'mail' | 'sudo'>} options
 */
export async function upgradeOsServicesFromBytes(app, { accountsTopic, mail = 'mail', sudo = 'sudo' }) {
  const program = await putOsServices(app)
  /** @type {string[]} */
  const upgraded = []
  for (const [exportName, topic] of /** @type {[string, string | null][]} */ ([['mail', mail], ['sudo', sudo]])) {
    const bound = topic === null ? undefined : boundTopic(app, topic)
    if (topic === null || !bound) continue
    if (await bindServiceAgain(app, topic, { ...program, exportName, config: osServiceConfig(exportName, { ...rulesOf(bound), accountsTopic }) })) upgraded.push(topic)
  }
  if (upgraded.length > 0) await app.sync()
  return { upgraded }
}

/**
 * Change who may vote on root commands and how many votes one takes (needs `bind`). A rule that is
 * not given stays. Returns whether anything changed.
 * @param {OsBindApp} app
 * @param {{ sudo?: string, minQuorum?: number, voters?: string }} [rules]
 */
export async function setSudoRules(app, { sudo = 'sudo', ...rules } = {}) {
  const bound = boundTopic(app, sudo)
  if (!bound) throw new Error(`OS_SERVICE_NOT_BOUND:${sudo}`)
  const next = { ...rulesOf(bound), ...Object.fromEntries(Object.entries(rules).filter(([, rule]) => rule !== undefined)) }
  checkSudoRules(next)
  const { module, imports, exportName } = bound
  const changed = await bindServiceAgain(app, sudo, { module, imports, exportName, config: osServiceConfig('sudo', next) })
  if (changed) await app.sync()
  return changed
}

const boundTopic = (/** @type {OsBindApp} */ app, /** @type {string} */ topic) => app.session.authority?.latest().registers.bindings.get(topic)

/** The rules a service was bound with. @returns {{ accountsTopic: string, minQuorum: number, voters: string }} */
const rulesOf = (/** @type {{ config?: unknown }} */ bound) => ({ minQuorum: 1, voters: 'signed-in', .../** @type {{ accountsTopic: string }} */ (bound.config) })

/** Bind a service's topic to `next` unless it is bound so. @param {OsBindApp} app @param {string} topic @param {Pick<BindTopicParams, 'module' | 'imports' | 'exportName' | 'config'>} next */
async function bindServiceAgain(app, topic, next) {
  const bound = /** @type {NonNullable<ReturnType<typeof boundTopic>>} */ (boundTopic(app, topic))
  const { module, imports, exportName, config } = bound
  if (canonicalJson({ module, imports, exportName, config }) === canonicalJson(next)) return false
  const done = await app.session.bindTopic({ ...next, domain: bound.domain, topic, builtins: bound.builtins ?? {}, initialState: bound.initialState ?? null })
  if (done.ok === false) throw new Error(`OS_SERVICE_UPGRADE_REFUSED:${topic}:${done.code ?? 'refused'}`)
  return true
}

function checkSudoRules(/** @type {{ minQuorum: number, voters: string }} */ { minQuorum, voters }) {
  if (!Number.isSafeInteger(minQuorum) || minQuorum < 1 || minQuorum > 64) throw new Error('OS_SUDO_MIN_QUORUM_INVALID')
  if (!['members', 'signed-in', 'anyone'].includes(voters)) throw new Error('OS_SUDO_VOTERS_INVALID')
}

const osServiceConfig = (/** @type {string} */ exportName, /** @type {{ accountsTopic: string, minQuorum: number, voters: string }} */ { accountsTopic, minQuorum, voters }) => exportName === 'sudo'
  ? { accountsTopic, takesFrom: [accountsTopic], ...RUN_CLOCK, ...(minQuorum !== 1 ? { minQuorum } : {}), ...(voters !== 'signed-in' ? { voters } : {}) }
  : { accountsTopic, takesFrom: [accountsTopic], ...RUN_CLOCK }

/** @param {Pick<OsBindApp, 'cas'>} app */
async function putOsServices(app) {
  const [imports, { ref: module }] = await Promise.all([
    seedStandardModules(app.cas),
    import('./reducers.generated.mjs').then(({ REDUCERS }) => putPackageDag(app.cas, {
      name: 'chronolog-os/services-topic', version: '1.0.0', runtime: 'esm-quickjs',
      files: { 'index.mjs': REDUCERS['os-services-topic.mjs'], 'accounts.mjs': REDUCERS['accounts.mjs'], 'staged-topic.mjs': REDUCERS['staged-topic.mjs'] },
      exports: { '.': 'index.mjs' }, builtins: ['chronolog:crypto'],
    }, 'public')),
  ])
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
 * @property {number} [maxFuel]
 * @property {number} [maxMemoryBytes]
 * @property {string | null} [sudoTopic]
 */
/**
 * @typedef {CreateOsSettings & { shellWasmBytes: Uint8Array, packages?: PackageRefs | null }} CreateOsFromBytesOptions
 */
/** Browser-safe `createOs` using pre-fetched `chronolog-shell.wasm` bytes. @param {OsBindApp} app @param {CreateOsFromBytesOptions} options */
export async function createOsFromBytes(app, {
  name,
  shellWasmBytes,
  domain,
  drive = 'vfs',
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  drivePolicy,
  packages = null,
  maxFuel, maxMemoryBytes,
  sudoTopic = null,
} = /** @type {CreateOsFromBytesOptions} */ ({})) {
  const topic = osTopic(name)
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  const host = await installOsHostFromBytes(app.cas, {
    shellWasmBytes, packages, maxFuel, maxMemoryBytes,
  })
  return bindInstalledOs(app, { ...host, topic, drive, domain: resolvedDomain, drivePolicy,
    config: osTopicConfig(host.descriptor, { owners, claimedAccounts, anonymousNames, maxFuel, sudoTopic }) })
}

/**
 * @typedef {CreateOsSettings & { image: CasRef,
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
  domain,
  drive = 'vfs',
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  drivePolicy,
  maxFuel, maxMemoryBytes,
  sudoTopic = null,
  jobs = {},
  procs = 'procs',
  imageDigest = null,
  alsoBind = null,
} = /** @type {CreateOsFromImageOptions} */ ({})) {
  const topic = osTopic(name)
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  const host = await installOsHostFromImage(app.cas, { image, fetchNode: fetchNodeAlone(app), maxFuel, maxMemoryBytes })
  const allJobs = /** @type {JobMap} */ (Object.fromEntries(Object.entries({ ...host.jobs, ...jobs }).filter(([, job]) => job !== null)))
  const config = osTopicConfig(host.descriptor, { owners, claimedAccounts, anonymousNames, maxFuel, sudoTopic, jobs: allJobs, procs })
  return bindInstalledOs(app, { ...host, topic, drive, domain: resolvedDomain, drivePolicy, alsoBind,
    config: { ...config, osImage: image, ...(imageDigest !== null ? { image: imageDigest } : {}) } })
}

/** Fetch one content node by hash from the log's host or peers, without what it links. */
export const fetchNodeAlone = (/** @type {{ session: Pick<OsBindApp['session'], 'fetchContent'> }} */ app) => (/** @type {string} */ hash) => app.session.fetchContent([hash], undefined, { links: false })

/** @typedef {(hash: string) => Promise<unknown>} FetchNode brings one node into the store */
/**
 * @typedef {Pick<InstallOsHostFromBytesOptions, 'maxFuel' | 'maxMemoryBytes'> &
 *   { image: CasRef, fetchNode?: FetchNode | null }} InstallOsHostFromImageOptions
 */
/**
 * `installOsHostFromBytes` from an OS image root: the root's shell and image,
 * and its job builds (`jobs`). With the root's limits the descriptor is the root's own.
 * @param {Cas} cas
 * @param {InstallOsHostFromImageOptions} options
 * @returns {Promise<InstalledOsHost & { jobs: JobMap, osImage: CasRef }>}
 */
export async function installOsHostFromImage(cas, { image, fetchNode = null, maxFuel, maxMemoryBytes }) {
  const root = await readOsImageRoot(cas, image, { fetchNode })
  const host = await installOsHostFromBytes(cas, { shell: root.shell, image: root.image, maxFuel, maxMemoryBytes })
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
 * Cached O(1) lookup index for `READ_ONLY_COMMANDS` (or a caller-supplied command table).
 * @typedef {{ programs: Set<string>, findWrites: Set<string>, fdWrites: Set<string>, versionTools: Set<string>, subcommands: Map<string, Set<string>> }} ReadOnlyIndex
 */
/** @type {WeakMap<object, ReadOnlyIndex>} */
const READ_ONLY_INDEX = new WeakMap()

/** @param {typeof READ_ONLY_COMMANDS} commands @returns {ReadOnlyIndex} */
function readOnlyIndex(commands) {
  let index = READ_ONLY_INDEX.get(commands)
  if (!index) {
    /** @type {Map<string, Set<string>>} */
    const subcommands = new Map()
    if (commands.subcommands && typeof commands.subcommands === 'object') {
      for (const [bin, list] of Object.entries(commands.subcommands)) subcommands.set(bin, new Set(list))
    }
    index = {
      programs: new Set(commands.programs ?? []),
      findWrites: new Set(commands.findWrites ?? []),
      fdWrites: new Set(commands.fdWrites ?? READ_ONLY_COMMANDS.fdWrites),
      versionTools: new Set(commands.versionTools ?? READ_ONLY_COMMANDS.versionTools),
      subcommands,
    }
    READ_ONLY_INDEX.set(commands, index)
  }
  return index
}

const GIT_GLOBAL_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'])
const GIT_GLOBAL_BOOL_FLAGS = new Set([
  '--no-pager', '-P', '--paginate', '-p', '--bare', '--no-replace-objects',
  '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
  '--no-optional-locks', '--no-advice',
])
const GIT_BRANCH_BOOL_FLAGS = new Set([
  '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--show-current',
  '-l', '--list', '--color', '--no-color', '--abbrev', '--no-abbrev', '--no-column', '-i', '--ignore-case',
  '--merged', '--no-merged', '--contains', '--no-contains', '--points-at',
])
const GIT_BRANCH_VALUE_FLAGS = new Set(['--contains', '--no-contains', '--points-at', '--merged', '--no-merged', '--sort', '--format'])
const GIT_BRANCH_PREFIX_RE = /^--(?:format|sort|color|abbrev|contains|no-contains|points-at|merged|no-merged|column)=/u

/** @param {readonly string[]} args */
function isReadOnlyGitBranch(args) {
  let listing = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') return listing
    if (arg === '-l' || arg === '--list') { listing = true; continue }
    if (GIT_BRANCH_PREFIX_RE.test(arg)) continue
    if (GIT_BRANCH_VALUE_FLAGS.has(arg)) {
      // `--merged [commit]` / `--contains [commit]` optionally take a commit ref; consume it if non-flag
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) i++
      continue
    }
    if (GIT_BRANCH_BOOL_FLAGS.has(arg)) continue
    if (arg.startsWith('-')) return false
    // Positional args without `--list` create a branch (`git branch <name>`)
    if (!listing) return false
  }
  return true
}

/** @param {readonly string[]} args */
function isReadOnlyGitTag(args) {
  if (args.length === 0) return true
  let listing = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-l' || arg === '--list') { listing = true; continue }
    if (arg === '-n' || /^-(?:n[0-9]*|i)$/u.test(arg) || arg === '--ignore-case' || arg === '--color' || arg === '--no-color' ||
        /^--(?:sort|format|color|contains|no-contains|merged|no-merged|points-at)=/u.test(arg)) continue
    if (arg === '--contains' || arg === '--no-contains' || arg === '--merged' || arg === '--no-merged' || arg === '--points-at' || arg === '--sort' || arg === '--format') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) i++
      continue
    }
    if (arg.startsWith('-')) return false
    if (!listing) return false
  }
  return listing
}

/** @param {readonly string[]} args */
function isReadOnlyGitRemote(args) {
  if (args.length === 0) return true
  if (args.length === 1) return args[0] === '-v' || args[0] === '--verbose'
  return args[0] === 'show' || args[0] === 'get-url'
}

/** @param {string} bin @param {readonly string[]} tokens @param {Set<string>} versionTools */
function isVersionOrHelpOnly(bin, tokens, versionTools) {
  if (tokens.length !== 2 || !versionTools.has(bin)) return false
  const flag = tokens[1]
  if (flag === '--version' || flag === '--help') return true
  if (flag === '-V') return bin === 'python' || bin === 'python3' || bin === 'py' || bin === 'rg' || bin === 'fd' || bin === 'jq'
  if (flag === '-v') return bin === 'node' || bin === 'js' || bin === 'git'
  if (flag === '-version') return bin === 'sqlite3'
  return false
}

/**
 * Quote-aware shell splitter for `likelyReadOnlyShellCommand`.
 * Splits on unquoted `&&`, `||`, `;`, `|`, and newlines while rejecting command substitution,
 * process substitution, read-write redirects (`<>`), heredocs (`<<`), subshells, background `&`,
 * unclosed quotes, and any output redirection other than `/dev/null` or `&<fd>`.
 * @param {string} text
 * @returns {string[][] | null}
 */
function splitReadOnlySegments(text) {
  /** @type {string[][]} */
  const segments = []
  /** @type {string[]} */
  let segment = []
  let token = ''
  let hasToken = false
  /** @type {0 | 39 | 34} */
  let quote = 0
  const flushToken = () => {
    if (hasToken) { segment.push(token); token = ''; hasToken = false }
  }
  const flushSegment = () => {
    flushToken()
    if (segment.length > 0) { segments.push(segment); segment = [] }
  }
  const len = text.length
  for (let i = 0; i < len; i++) {
    const ch = text.charCodeAt(i)
    if (quote === 39) {
      if (ch === 39) quote = 0
      else token += text[i]
      continue
    }
    if (quote === 34) {
      if (ch === 34) { quote = 0; continue }
      if (ch === 96) return null // `...`
      if (ch === 36 && i + 1 < len && text.charCodeAt(i + 1) === 40) return null // $(
      if (ch === 92) {
        if (i + 1 >= len) return null
        token += text[++i]
        continue
      }
      token += text[i]
      continue
    }
    // Unquoted
    if (ch === 32 || ch === 9 || ch === 13) { flushToken(); continue }
    if (ch === 10 || ch === 59) { flushSegment(); continue } // \n or ;
    if (ch === 35 && !hasToken) { // # comment to end of line
      while (i + 1 < len && text.charCodeAt(i + 1) !== 10) i++
      continue
    }
    if (ch === 39 || ch === 34) { quote = ch; hasToken = true; continue }
    if (ch === 92) {
      if (i + 1 >= len) return null
      token += text[++i]
      hasToken = true
      continue
    }
    if (ch === 96) return null // `
    if (ch === 36 && i + 1 < len && text.charCodeAt(i + 1) === 40) return null // $(
    if (ch === 40 || ch === 41) return null // ( or )
    if (ch === 124) { // | or ||
      if (i + 1 < len && text.charCodeAt(i + 1) === 124) i++
      flushSegment()
      continue
    }
    if (ch === 38) { // && or &> or background &
      if (i + 1 < len && text.charCodeAt(i + 1) === 38) { i++; flushSegment(); continue }
      if (i + 1 < len && text.charCodeAt(i + 1) === 62) {
        flushToken()
        i++
        if (i + 1 < len && (text.charCodeAt(i + 1) === 62 || text.charCodeAt(i + 1) === 124)) i++
        while (i + 1 < len && (text.charCodeAt(i + 1) === 32 || text.charCodeAt(i + 1) === 9)) i++
        let target = ''
        while (i + 1 < len) {
          const nc = text.charCodeAt(i + 1)
          if (nc === 32 || nc === 9 || nc === 10 || nc === 13 || nc === 59 || nc === 124 || (nc === 38 && target.length > 0) || nc === 40 || nc === 41) break
          target += text[++i]
        }
        if (target !== '/dev/null' && !/^&[0-9]$/u.test(target)) return null
        continue
      }
      return null // background &
    }
    if (ch === 60) { // <
      if (i + 1 < len) {
        const next = text.charCodeAt(i + 1)
        if (next === 62 || next === 40) return null // <> or <(
        if (next === 60) {
          // Allow <<< here-string, reject << heredoc
          if (i + 2 >= len || text.charCodeAt(i + 2) !== 60) return null
          i += 2
          flushToken()
          continue
        }
      }
      flushToken()
      continue
    }
    if (ch === 62) { // >
      if (i + 1 < len && text.charCodeAt(i + 1) === 40) return null // >(
      // Drop standalone fd prefix like `2` in `2>/dev/null`
      if (hasToken && /^[0-9]+$/u.test(token)) { token = ''; hasToken = false }
      else flushToken()
      if (i + 1 < len && (text.charCodeAt(i + 1) === 62 || text.charCodeAt(i + 1) === 124)) i++ // >> or >|
      while (i + 1 < len && (text.charCodeAt(i + 1) === 32 || text.charCodeAt(i + 1) === 9)) i++
      let target = ''
      while (i + 1 < len) {
        const nc = text.charCodeAt(i + 1)
        if (nc === 32 || nc === 9 || nc === 10 || nc === 13 || nc === 59 || nc === 124 || (nc === 38 && target.length > 0) || nc === 40 || nc === 41) break
        target += text[++i]
      }
      if (target !== '/dev/null' && !/^&[0-9]$/u.test(target)) return null
      continue
    }
    token += text[i]
    hasToken = true
  }
  if (quote !== 0) return null
  flushSegment()
  return segments.length > 0 ? segments : null
}

/**
 * Whether a shell command only reads, by its programs (`read-only-commands.mjs`: plain data
 * clients can read too) and the absence of output redirection, `find -delete|-exec` and command
 * substitution. Conservative: anything it does not know is not read-only. It never decides what a
 * run may write; `runOnOs` only runs a read-only command as a simulation first.
 */
/** @param {string | null} [cmd] @param {readonly unknown[] | null} [argv] @param {typeof READ_ONLY_COMMANDS} [commands] */
export function likelyReadOnlyShellCommand(cmd = null, argv = null, commands = READ_ONLY_COMMANDS) {
  const index = readOnlyIndex(commands)
  const readOnly = (/** @type {readonly string[]} */ tokens) => {
    const bin = String(tokens[0] ?? '').split('/').at(-1) ?? ''
    if (!bin) return false
    if (isVersionOrHelpOnly(bin, tokens, index.versionTools)) return true
    if (bin === 'jq') {
      return !tokens.slice(1).some(t => t === '-i' || t === '--in-place' || /^-[A-Za-z]*i/u.test(t))
    }
    if (index.programs.has(bin)) return true
    if (bin === 'env') return tokens.length === 1
    if (bin === 'command') return tokens.length >= 3 && (tokens[1] === '-v' || tokens[1] === '-V')
    if (bin === 'find') return !tokens.some(t => index.findWrites.has(t))
    if (bin === 'fd') {
      return !tokens.slice(1).some(t => index.fdWrites.has(t) || t.startsWith('--exec=') || t.startsWith('--exec-batch=') || /^-[A-Za-z]*[xX]/u.test(t))
    }
    // `sort -o FILE` (also `-ro FILE`, `--output=FILE`), `shuf -o FILE`, and `uniq IN OUT` write a file
    if (bin === 'sort' || bin === 'shuf') return !tokens.some(t => /^(?:-[a-z]*o|--o)/iu.test(t))
    if (bin === 'uniq') {
      let pos = 0
      for (let i = 1; i < tokens.length; i++) if (!tokens[i].startsWith('-')) pos++
      return pos < 2
    }
    if (bin === 'sed') {
      return !tokens.slice(1).some(t =>
        t === '-i' || t === '--in-place' || t.startsWith('--in-place=') || /^-[A-Za-z]*i/u.test(t) ||
        t === '-f' || t === '--file' || t.startsWith('--file=') || /^-[A-Za-z]*f/u.test(t) ||
        /(?:^|[;\s0-9$,/])w\s+\S/iu.test(t))
    }
    if (bin === 'sqlite3') return tokens.some(t => t === '-readonly' || t === '--readonly' || t === '--version' || t === '-version')
    if (bin === 'git') {
      let i = 1
      while (i < tokens.length) {
        const t = tokens[i]
        if (t === '--version' || t === '-v' || t === '--help') return i === tokens.length - 1
        if (GIT_GLOBAL_BOOL_FLAGS.has(t) || /^--(?:git-dir|work-tree|namespace|config-env)=/u.test(t)) { i++; continue }
        if (GIT_GLOBAL_VALUE_FLAGS.has(t) && i + 1 < tokens.length) { i += 2; continue }
        break
      }
      if (i >= tokens.length) return false
      const subcmd = tokens[i]
      const rest = tokens.slice(i + 1)
      if (rest.some(t => t === '--output' || t.startsWith('--output='))) return false
      if (subcmd === 'branch') return isReadOnlyGitBranch(rest)
      if (subcmd === 'tag') return isReadOnlyGitTag(rest)
      if (subcmd === 'remote') return isReadOnlyGitRemote(rest)
      if (subcmd === 'reflog') return rest.length === 0 || rest[0] === 'show' || rest[0].startsWith('-')
      return index.subcommands.get('git')?.has(subcmd) === true
    }
    const sub = index.subcommands.get(bin)
    return sub !== undefined && tokens.length > 1 && sub.has(String(tokens[1]))
  }
  const checkCmd = (/** @type {string | null | undefined} */ raw) => {
    const text = String(raw ?? '').trim()
    if (!text) return false
    const segments = splitReadOnlySegments(text)
    if (segments === null) return false
    for (const tokens of segments) {
      let i = 0
      while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[i])) i++
      if (i >= tokens.length) return false
      if (!readOnly(tokens.slice(i))) return false
    }
    return true
  }
  if (Array.isArray(argv) && argv.length > 0) {
    const tokens = argv.map(String)
    const bin = tokens[0].split('/').at(-1)
    if ((bin === 'sh' || bin === 'bash') && tokens[1] === '-c' && tokens.length >= 3) {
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
export async function osWriteCapability(app, topic, domain = undefined, writes = null) {
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  const authority = app.session?.authority
  const me = app.publicKeyHex ?? app.session?.identity?.publicKeyHex
  const joined = typeof app.isReader === 'function' && app.isReader()
  const mayWrite = (/** @type {string} */ t) => !joined || typeof authority?.can !== 'function' || typeof me !== 'string' ||
    authority.can(me, 'write', t, Number.MAX_SAFE_INTEGER)
  if (writes !== null) return [...new Set(writes.map(String))].filter(mayWrite).sort()
  const topics = app.genesis?.domains?.find?.(d => d.domain === resolvedDomain)?.topics ?? []
  const environment = /** @type {Pick<OsState, 'policy'> | null} */ (await app.query(topic, { query: 'environment' }).catch(() => null))
  const policy = Array.isArray(environment?.policy?.writes) ? new Set(environment.policy.writes) : null
  return topics.filter(t => (policy !== null ? policy.has(t) : STANDARD_WRITES.test(t)) && mayWrite(t)).sort()
}

/** Claim a named Unix account on `os/<name>` and ensure `/mnt/home/<name>` exists. */
/**
 * @param {OsApp} app
 * @param {{ name: string, accountName?: string, operationId?: string, domain?: string }} options
 * @returns {Promise<OsSummary>}
 */
export async function claimOsAccount(app, { name, accountName, operationId, domain } = /** @type {{ name: string, accountName?: string, operationId?: string, domain?: string }} */ ({})) {
  const topic = osTopic(name)
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  const op = await submitOperation(app, {
    domain: resolvedDomain, operationId,
    updates: [{ topic, command: 'account', input: { name: accountName } }],
  })
  const settled = await observeOperation(op)
  await observeOperation(op, 'caughtUp', () => app.caughtUp?.())
  if (settled.outcome !== 'accepted') throw new Error(`OS_ACCOUNT_REFUSED:${settled.rejectionCode ?? 'refused'}`)
  markCommittedAccount(app, topic)
  return /** @type {OsSummary} */ (await observeOperation(op, 'readback', () => app.query(topic, null)))
}

/**
 * Return `true` iff a simulated `os/<name>` run sent anything to the drive or another topic, made an
 * account, or ran as root.
 */
/** @typedef {{ result?: Partial<RunRecord> | null, applies?: readonly import('./shapes.mjs').SentCommands[] }} RanOutcome */
/**
 * @param {Partial<OsState> | null | undefined} simState
 * @param {RanOutcome | null | undefined} outcome the run's (`outcomes[0]`)
 * @param {{ count?: number, accounts?: OsAccounts | null } | null} [beforeState]
 */
export function isOsRunModifying(simState, outcome, beforeState = null) {
  if (!simState || typeof simState !== 'object') return false
  if ((outcome?.applies?.length ?? 0) > 0) return true
  // A root run always commits: it consumes its sudo approval even when it changes nothing else.
  if (typeof outcome?.result?.sudo === 'string') return true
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
    return run.result ? { ...run, result: await readRunOutput(app, run.result) } : run
  } catch (error) {
    throw operationError(error, operationId, phase)
  }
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
 * @property {boolean} [terminal] `argv` is started in a terminal: refused as `os:needs_terminal` once it wants to
 *   hear from the person there, and then for `execOnOs` (`classifyEffectCommand`)
 * @property {string} [domain]
 * @property {string | null} [operationId]
 * @property {'auto' | 'always' | 'never'} [ephemeral]
 * @property {boolean | 'deferred'} [attest]
 * @property {boolean} [wait]
 * @property {AbortSignal} [signal] stops a command that runs before it is recorded: in a fork, as a simulation and with
 *   `attest: true`. Such a run leaves the page's thread for a worker, when the session has a run lane.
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
  terminal = false,
  domain,
  operationId = null,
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
  signal,
} = /** @type {RunOnOsOptions} */ ({})) {
  if (!['auto', 'always', 'never'].includes(ephemeral)) throw new Error(`OS_EPHEMERAL_INVALID:${String(ephemeral)}`)
  const topic = osTopic(name)
  const resolvedDomain = resolveTopicDomain(app, topic, domain)
  const id = operationId ?? `os.${globalThis.crypto.randomUUID()}`
  const command = {
    ...(argv !== null ? { argv: argv.map(String) } : { cmd: String(cmd ?? '') }),
    ...(stdin !== null ? (typeof stdin === 'string' ? { stdin } : { stdinBase64: bytesToBase64(stdin) }) : {}),
    ...(cwd !== null ? { cwd } : {}),
    ...(env !== null ? { env } : {}),
    ...(accountName !== null ? { name: accountName } : {}),
  }
  const isBranch = typeof app.sync !== 'function'
  const simulateFirst = !isBranch && typeof app.simulate === 'function' && (ephemeral === 'always' ||
    (ephemeral === 'auto' && wait !== false && likelyReadOnlyShellCommand(cmd, argv)))
  const skipAccountCount = !simulateFirst || ephemeral === 'always' || (accountName === null && hasCommittedAccount(app, topic))
  const [capability, before] = skipAccountCount
    ? [await osWriteCapability(app, topic, resolvedDomain, writes), null]
    : await Promise.all([
      osWriteCapability(app, topic, resolvedDomain, writes),
      /** @type {Promise<{ count: number } | null>} */ (app.query(topic, { query: 'accountCount' })),
    ])
  const runInput = {
    command,
    ...(capability.length > 0 ? { writes: capability } : {}),
    ...(maxFuel !== null ? { maxFuel } : {}),
    ...(pure ? { pure: true } : {}),
    ...(terminal ? { terminal: true } : {}),
  }
  // The run is the write's one signed part: the OS applies the drive and every topic the run
  // writes to right after it (derived applies), so its signed write set is exact.
  const updates = [{ topic, command: 'run', input: runInput }]
  const stoppable = signal === undefined ? {} : { signal }
  let tried = {}
  if (isBranch) {
    const preview = await submitOperation(app, { operationId: id, updates, ...stoppable })
    if (!preview.accepted) {
      return { operationId: id, result: null, code: refusalReason(preview) ?? 'os:refused', ephemeral: true, modified: false }
    }
    const st = /** @type {Partial<OsState>} */ (/** @type {LogBranchSubmitResult} */ (preview).states?.[topic] ?? await app.query(topic, null))
    const run = /** @type {RunRecord | undefined} */ (preview.outcomes?.[0]?.result)
    return { operationId: id, result: run?.result ?? null, wrote: run?.wrote, ephemeral: true, modified: isOsRunModifying(st, /** @type {RanOutcome | undefined} */ (preview.outcomes?.[0])) }
  }
  if (simulateFirst && app.simulate) {
    const sim = await app.simulate({ updates, operationId: id, ...stoppable })
      .catch(async error => { throw await notRecorded(app, error, id) })
    const simState = /** @type {OsState | undefined} */ (sim.states?.[topic]), ran = /** @type {RunRecord | undefined} */ (sim.outcomes?.[0]?.result)
    const allAccepted = Array.isArray(sim.outcomes) && sim.outcomes.length > 0 && sim.outcomes.every(o => o.outcome === 'accepted')
    const modified = ephemeral !== 'always' && allAccepted && isOsRunModifying(simState, sim.outcomes[0], before)
    if (ephemeral === 'always' || !modified) {
      if (!allAccepted) {
        const reason = refusalReason(sim) ?? 'os:refused'
        return { operationId: id, result: null, code: reason, ephemeral: true, modified: false }
      }
      if (accountName === null && before !== null) markCommittedAccount(app, topic)
      return { operationId: id, result: ran?.result ?? null, ephemeral: true, modified: false }
    }
    // It wrote after all: submitted as the same request
    tried = afterTrial(sim)
  }
  const op = await submitOperation(app, { domain: resolvedDomain, operationId: id, ...tried, attest, updates, ...stoppable })
  if (!wait) return { operationId: id, operation: op, queued: true, ephemeral: false, modified: true }
  let rejectionCode = 'os:not_settled'
  if (attest === 'deferred') {
    // The local fold can answer while catch-up continues publishing the execution claim.
    // Surface delivery errors if they arrive before the result without leaking unhandled rejections.
    const result = observeOperation(op)
    const caught = observeOperation(op, 'caughtUp', () => app.caughtUp?.()).then(() => result)
    caught.catch(() => {})
    const done = await Promise.race([result, caught])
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
  domain,
  operationId = `os.installPkg.${globalThis.crypto.randomUUID()}`,
} = /** @type {InstallWasiToolPackageOptions} */ ({})) {
  const resolvedDomain = resolveTopicDomain(app, osTopic, domain)
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  admitWasmProgram(raw, { profile: 'posix' })
  const part = isSealed(app, resolvedDomain) ? 'private' : 'public'
  const entryPath = `bin/${name}.wasm`
  const { hash } = await putBlobDag(app.cas, raw, part)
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
  }, part)
  const op = await submitOperation(app, {
    domain: resolvedDomain,
    operationId,
    updates: [{
      topic: osTopic,
      command: 'installPackage',
      input: { name, ref: pkg.ref, ...(description ? { description } : {}) },
    }],
    content: [pkg.hash],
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
