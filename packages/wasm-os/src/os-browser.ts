//! Browser- & Workers-safe Chronolog-native Wasm OS helpers (ZERO `node:*` imports!).
//!
//! Use this entry point from browser pages, Web Workers, or Cloudflare Workers where
//! `chronolog-shell.wasm` is loaded via `fetch()` or a bundled asset. The reducers are this package's own
//! (`reducers.generated.mjs`), the same bytes here and on Node, loaded when an OS is made.

import { observeOperation, operationError, submitOperation, write } from './operation.ts'
import { DEFAULT_RUNTIME_MANIFEST } from '@chronolog/peer-session/rules'
import { allowedRows, showRows, type ShowsOption } from './shown-rows.ts'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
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
import { FIRST_UID, MEMBER_MAX_FUEL, normalizeAnonymousNamesConfig, normalizeOwnersConfig, RESULTS_KEPT } from './accounts.ts'
import { COMMAND_SENDERS, RUN_CLOCK } from './jobs.ts'
import { osSettlement, osTopic, OWNER_SETTLEMENT, type OsSettlementPolicy } from './os-name.ts'
import { binaryOutputNote, isSealed, readRunOutput } from './run-output.ts'
import { bringing, givenAnswer, lackingPackages, preparePackages, submitRun, type ProvidePackages, type SubmitRunOptions } from './run-write.ts'
import { SHELL_LIMITS } from './program-limits.ts'
import { putWasiToolPackage } from './wasi-package.ts'
import { admitWasmProgram } from './wasm-admit.ts'
import { canonicalJson } from './internal/util.ts'

import type { BindTopicParams, BoundOs, Cas, CasRef, JobMap, JobSpec, JsonObject, KeptRun, LogBranchSubmitResult, OsAccounts, OsApp, OsConfig, OsInstalls, OsOwner, OsPackage, OsRun, OsState, OsSubmission, OsSummary, PackageRefs, RunRecord, RunResult, Session } from './shapes.ts'
/** a session that may bind topics */
export type OsBindApp = Pick<Session, 'cas' | 'sync' | 'caughtUp' | 'query'> & { session: Pick<import('./shapes.ts').LogSession, 'bindTopic' | 'bindTopics' | 'domainOf' | 'fetchContent'> & Partial<Pick<import('./shapes.ts').LogSession, 'authority'>> }

export { base64ToBytes, osSettlement, osTopic, OWNER_SETTLEMENT }
export type { OsSettlementPolicy }
export { stoppedCommands, takeBackCommand } from './stopped.ts'
export { binaryOutputNote, readRunOutput }
export { bringing, givenAnswer, lackingPackages, preparePackages, submitRun }
export type { GivenAnswer, OutsideAnswer, OutsideRequest } from './run-write.ts'
export {
  classifyEffectCommand,
  describeJobEffects,
  effectsForJob,
  EXTERNAL_EFFECT_TOOL_JOBS,
  JOB_EFFECTS,
} from './effect-jobs.ts'
export { startAhead, tryAhead } from './start-ahead.ts'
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
} from './proc-interactions.ts'
export {
  coprocessBackupDelayMs,
  createProcessCoprocessor,
  PROC_ACTIVITY_FORMAT,
  procActivityTopic,
  processLiveStatus,
} from './proc-coprocessor.ts'
export { deviceAccount, waitsForAccount } from './principal.ts'
export { describeOsProgram, PROGRAM_INTERACTION_PROFILES } from './jobs.ts'

// The OS's caps: what its largest programs may use (2 GiB: CPython, the compilers, node) and what a member's run may
// (os-topic.mjs gives a visitor less). Each program runs within its package's own limits
// (`tool.limits`): the shell and the image's tools in 1 GiB, the compiler in 2 GiB. A run's fuel is
// the cap unless the run or the OS's policy asks for less; a program's package may give it less
// (Chronolog's docs/WASI_PROCESSES.md, "Program limits").
const DEFAULT_MAX_MEMORY = 2 * 1024 ** 3
export { SHELL_LIMITS }

/** The shell's package, /pkg/sh, of a stored shell module. */
export const putShellPackage = async (cas: Cas, wasmRef: CasRef, { builds = null }: { builds?: Record<string, string> | null } = {}): Promise<CasRef> =>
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

export function osTopicState({ drive = 'vfs', packages = {} }: { drive?: string, packages?: Record<string, OsPackage> } = {}): OsState {
  return {
    format: 'chronolog-os/v1',
    drive,
    accounts: {},
    nextUid: FIRST_UID,
    packages,
  }
}

export function osTopicConfig(descriptor: CasRef, {
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  maxFuel,
  sudoTopic = null,
  installs = 'writers',
  jobs = {},
  programs = [],
  procs = 'procs',
}: { owners?: readonly OsOwner[] | null, claimedAccounts?: boolean, anonymousNames?: string, maxFuel?: number, sudoTopic?: string | null, installs?: OsInstalls, jobs?: JobMap, programs?: readonly string[], procs?: string } = {}): OsConfig {
  if (sudoTopic !== null && (typeof sudoTopic !== 'string' || sudoTopic === '')) throw new Error('OS_SUDO_TOPIC_INVALID')
  if (!jobs || typeof jobs !== 'object' || Array.isArray(jobs) || typeof procs !== 'string' || !procs) throw new Error('OS_JOBS_INVALID')
  if (installs !== 'administrators' && installs !== 'writers') throw new Error('OS_INSTALLS_INVALID')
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
    ...(installs === 'administrators' ? { installs } : {}),
    ...RUN_CLOCK,
    ...(Object.keys(jobs).length > 0 ? { jobs } : {}),
    ...(programs.length > 0 ? { programs: [...programs].sort() } : {}),
    ...(procs !== 'procs' ? { procs } : {}),
  }
}

/** Whether `cas` holds the whole DAG under `hash` (in its store, not only in this process's index). */
async function holdsDag(cas: Cas, root: string): Promise<boolean> {
  const seen = new Set<string>([root])
  const queue = [root]
  let head = 0
  while (head < queue.length) {
    const batch = queue.slice(head, head + 64)
    head += batch.length
    const loaded = typeof cas.ensureLoadedMany === 'function'
      ? await cas.ensureLoadedMany(batch, 'public')
      : await Promise.all(batch.map(h => cas.ensureLoaded(h, 'public')))
    if (loaded.some(ok => !ok)) return false
    const nodes = typeof cas.getMany === 'function'
      ? await cas.getMany(batch, 'public', { view: true })
      : await Promise.all(batch.map(h => cas.get(h, 'public')))
    for (const node of nodes) {
      if (!node) return false
      for (const link of node.links) if (!seen.has(link)) { seen.add(link); queue.push(link) }
    }
  }
  return true
}

/** The length of a stored blob's chunks. */
const CHUNK_BYTES = 65_536

/**
 * Store `bytes` as a public blob DAG unless `cas` already holds all of it. A reopened session's
 * CAS index does not list the store's earlier nodes, so storing the shell binary again would
 * compress and write every chunk again; hashing it and reading the nodes back is much cheaper.
 */
async function putBlobOnce(cas: Cas, bytes: Uint8Array) {
  // A store without the first chunk lacks the blob, and nothing more is hashed twice: a page hashes the shell in some 40 ms
  if (await cas.ensureLoaded(computeBlobDagHash(bytes.subarray(0, CHUNK_BYTES)), 'public')) {
    const hash = computeBlobDagHash(bytes)
    if (await holdsDag(cas, hash)) return { hash, bytes: bytes.byteLength }
  }
  return putBlobDag(cas, bytes, 'public')
}

const validLimits = ({ maxFuel, maxMemoryBytes }: { maxFuel: number, maxMemoryBytes: number } = ({} as { maxFuel: number, maxMemoryBytes: number })) => Number.isSafeInteger(maxFuel) && maxFuel >= 1 &&
  Number.isSafeInteger(maxMemoryBytes) && maxMemoryBytes >= 65536 && maxMemoryBytes <= 4 * 1024 ** 3 && maxMemoryBytes % 65536 === 0

export interface InstallOsHostFromBytesOptions {
  shellWasmBytes?: Uint8Array | null
  shellBuilds?: Record<string, string> | null // the builds `shellWasmBytes`'s package pins (`tool.builds`)
  shell?: CasRef | null
  packages?: PackageRefs | null // mounted under `/pkg`, over the image's
  image?: CasRef | null
  maxFuel?: number
  maxMemoryBytes?: number
}
/** An OS's parts, stored. `shell` is its package; `shellRef` its bytes, when they were given. */
export type InstalledOsHost = { descriptor: CasRef, module: string, imports: Record<string, string>, shellRef: CasRef | null, shellHash: string | null, shell: CasRef }
/**
 * Store the OS's shell, descriptor and reducer in `cas`. The shell (its bytes: `shellRef`) is the
 * package `sh` with SHELL_LIMITS, the run's program and /pkg/sh. `maxFuel` and `maxMemoryBytes` are the
 * descriptor's caps, within which every package's own limits apply. `image` names an image
 * (Chronolog's `putWasiImage`) whose packages the descriptor mounts under its own `packages`,
 * instead of pinning each: the descriptor stays one node, and a run fetches only what it reads.
 * `shell` is the shell's stored package (an OS image root's), in place of `shellWasmBytes`.
 */
export async function installOsHostFromBytes(cas: Cas, { shellWasmBytes = null, shellBuilds = null, shell = null,
  packages = null, image = null, maxFuel = MEMBER_MAX_FUEL, maxMemoryBytes = DEFAULT_MAX_MEMORY }: InstallOsHostFromBytesOptions): Promise<InstalledOsHost> {
  if (!validLimits({ maxFuel, maxMemoryBytes })) throw new Error('OS_INVALID_LIMITS')
  if ((shell === null) === (shellWasmBytes === null)) throw new Error('OS_SHELL_REQUIRED')
  const [shellResult, topicPkg, imports] = await Promise.all([
    shell === null
      ? putBlobOnce(cas, (shellWasmBytes as Uint8Array)).then(async ({ hash }) => {
        const ref = casRef(hash)
        return { shellHash: hash, shellRef: ref, shell: await putShellPackage(cas, ref, { builds: shellBuilds }) }
      })
      : { shellHash: null, shellRef: null, shell },
    import('./reducers.generated.ts').then(({ REDUCERS }) => putPackageDag(cas, {
      name: 'chronolog-os/os-topic',
      version: '1.0.0',
      runtime: 'esm-quickjs',
      files: { 'index.mjs': REDUCERS['os-topic.mjs'], 'accounts.mjs': REDUCERS['accounts.mjs'], 'processes.mjs': REDUCERS['processes.mjs'] },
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
// limits, the job descriptors (each names the image) and the names of its programs (`/pkg/<name>`), which are nobody's to take. A device that creates an OS from a root
// reads this node alone: no package, job build or shell byte.
export const OS_IMAGE_ROOT_FORMAT = 'chronolog-os-image-root/v1'
const CAS_REF = /^cas:sha256-([0-9a-f]{64})$/u
export type OsImageRoot = { format: string, image: CasRef, shell: CasRef, descriptor: CasRef, jobs: JobMap, programs: readonly string[] }
const jobRefs = (jobs: JobMap) => Object.values(jobs).map(job => typeof job === 'string' ? job : job?.descriptor)

function validOsImageRoot(input: unknown): OsImageRoot {
  const value = (input as OsImageRoot | null) // each field is checked below
  const ref = (v: unknown) => typeof v === 'string' && CAS_REF.test(v)
  if (!value || typeof value !== 'object' || value.format !== OS_IMAGE_ROOT_FORMAT || !ref(value.image) || !ref(value.shell) ||
      !ref(value.descriptor) || !value.jobs || typeof value.jobs !== 'object' || Array.isArray(value.jobs) ||
      !jobRefs(value.jobs).every(ref) || !Array.isArray(value.programs) ||
      !value.programs.every((name: unknown, i) => typeof name === 'string' && (i === 0 || value.programs[i - 1]! < name)) ||
      Object.keys(value).some(k => !['format', 'image', 'shell', 'descriptor', 'jobs', 'programs'].includes(k))) {
    throw new Error('OS_IMAGE_ROOT_INVALID')
  }
  return value
}
const rootLinks = (root: OsImageRoot) => [...new Set([root.image, root.shell, root.descriptor, ...jobRefs(root.jobs)].map(r => (CAS_REF.exec(r) as RegExpExecArray)[1]!))].sort()

/** Store an OS image root (`OS_IMAGE_ROOT_FORMAT`); returns its ref. */
export async function putOsImageRoot(cas: Cas, { image, shell, descriptor, jobs = {}, programs = [] }: Omit<OsImageRoot, 'format' | 'jobs' | 'programs'> & { jobs?: JobMap, programs?: readonly string[] }): Promise<CasRef> {
  const root = validOsImageRoot({ format: OS_IMAGE_ROOT_FORMAT, image, shell, descriptor, jobs, programs: [...programs].sort() })
  return casRef(await cas.put(TEXT_ENCODER.encode(canonicalJson(root)), rootLinks(root), 'public'))
}

/**
 * Read an OS image root. A store without the node asks `fetchNode(hash)` for it (the node alone,
 * never what it links). Its bytes and links must be exactly what `putOsImageRoot` writes.
 */
export async function readOsImageRoot(cas: Cas, ref: unknown, { fetchNode = null }: { fetchNode?: FetchNode | null } = {}): Promise<OsImageRoot> {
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
  if (canonicalJson(root) !== TEXT_DECODER.decode(node.bytes) || rootLinks(root).join() !== [...node.links].join()) throw new Error('OS_IMAGE_ROOT_INVALID')
  return root
}

export function base64ToUtf8(b64: string) {
  return TEXT_DECODER.decode(base64ToBytes(b64))
}

export interface OsVfsPolicyOptions {
  homePrefix?: string
  adminPaths?: readonly string[]
  lockedPaths?: readonly string[]
  maxFileBytes?: number
}
export function osVfsPolicy(accountsTopic: string, { homePrefix = '/home', adminPaths = ['/system'], lockedPaths, maxFileBytes }: OsVfsPolicyOptions = {}) {
  return { accountsTopic, homePrefix, adminPaths,
    ...(lockedPaths !== undefined ? { lockedPaths } : {}),
    ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
  }
}

export interface BindOsVfsOptions {
  accountsTopic: string
  drive?: string
  policy?: OsVfsPolicyOptions
  imports?: Record<string, string>
  sync?: boolean
}
/** Bind a drive with native path policy. Use only for a new drive, not to migrate a live binding. */
export async function bindOsVfs(app: OsBindApp, { accountsTopic, drive = 'vfs', policy, imports, sync = true }: BindOsVfsOptions = ({} as BindOsVfsOptions)) {
  imports ??= await seedStandardModules(app.cas)
  const bound = await app.session.bindTopic(osVfsBinding(app, { accountsTopic, drive, policy, imports }))
  if (bound.ok === false) throw new Error(`OS_VFS_BIND_REFUSED:${drive}:${bound.code ?? 'refused'}`)
  if (sync) await app.sync()
  return drive
}

/** The `bindTopic` parameters of an OS drive (`bindOsVfs`), checked as it checks them. */
function osVfsBinding(app: OsBindApp, { accountsTopic, drive, policy, imports }: { accountsTopic: string, drive: string, policy?: OsVfsPolicyOptions, imports: Record<string, string> }) {
  if (app.session.authority?.latest().registers.bindings.has(drive)) throw new Error(`OS_VFS_ALREADY_BOUND:${drive}`)
  if (app.session.domainOf(drive) !== app.session.domainOf(accountsTopic)) {
    throw new Error('OS_VFS_DOMAIN_MISMATCH')
  }
  const builtins: Record<string, string> = {}
  for (const name of ['chronolog:crypto', 'chronolog:pages', 'chronolog:prolly', 'chronolog:blob']) {
    const ref = DEFAULT_RUNTIME_MANIFEST.builtins[name]
    if (ref !== undefined) builtins[name] = ref
  }
  const vfsModule = imports['chronolog/vfs']
  if (vfsModule === undefined) throw new Error('OS_VFS_MODULE_MISSING')
  return { topic: drive, module: vfsModule, imports, builtins, config: { policy: osVfsPolicy(accountsTopic, policy), takesFrom: COMMAND_SENDERS, ...RUN_CLOCK } }
}

/** The standard module of an OS topic: the drive, a SQL database (`db`, `db/<name>`) or a Git source repo. */
function osTopicModule(topic: string) {
  if (topic === 'vfs') return 'chronolog/vfs'
  if (/^db(\/[A-Za-z0-9_.-]+)?$/u.test(topic)) return 'chronolog/sql'
  if (topic === 'source' || topic.startsWith('source/')) return 'chronolog/source'
  return null
}

/**
 * Bind an OS topic as every OS binds it: `vfs` with native path policy against `accountsTopic`
 * (bindOsVfs), `db`/`db/<name>` to `chronolog/sql`, `source`/`source/<name>` to `chronolog/source`.
 * Returns false for a topic that is none of these.
 */
export async function bindOsTopic(app: OsBindApp, topic: string, { accountsTopic, imports, sync = true }: { accountsTopic: string, imports?: Record<string, string>, sync?: boolean } = ({} as { accountsTopic: string, imports?: Record<string, string>, sync?: boolean })) {
  const module = osTopicModule(topic)
  if (module === null) return false
  imports ??= await seedStandardModules(app.cas)
  if (module === 'chronolog/vfs') {
    await bindOsVfs(app, { accountsTopic, drive: topic, imports, sync })
    return true
  }
  const topicMod = imports[module]
  if (topicMod === undefined) throw new Error(`OS_TOPIC_MODULE_MISSING:${module}`)
  const bound = await app.session.bindTopic({ topic, module: topicMod, imports, config: { takesFrom: COMMAND_SENDERS, ...RUN_CLOCK },
    ...(module === 'chronolog/source' ? { exportName: 'sourceRepo' } : {}) })
  if (bound.ok === false) throw new Error(`OS_TOPIC_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  if (sync) await app.sync()
  return true
}

/**
 * Bind the opt-in mail, sudo vote and, where `requests` names a topic, the requests of programs against the same OS account namespace. `minQuorum`
 * raises every sudo request's quorum to at least that many yes votes. `voters` says whose requests
 * and ballots count: `members`, `signed-in` (the default: members and signed-in guests) or
 * `anyone` (anonymous guests too, which lets one person vote many times). For root runs, bind the
 * OS topic with `sudoTopic` set to the same sudo topic.
 */
export async function bindOsServicesFromBytes(app: OsBindApp, options: OsServicesFromBytesOptions = ({} as OsServicesFromBytesOptions)) {
  const { mail = 'mail', sudo = 'sudo', requests = null } = options
  const bindings = await prepareOsServiceBindingsFromBytes(app, options)
  const results = await app.session.bindTopics(bindings)
  for (const [i, bound] of results.entries()) {
    if (bound.ok === false) throw new Error(`OS_SERVICE_BIND_REFUSED:${bindings[i]?.topic}:${bound.code ?? 'refused'}`)
  }
  await app.sync()
  return { mail, sudo, requests }
}

/** The mail ledger and the sudo vote. */
export interface OsServicesFromBytesOptions {
  accountsTopic: string
  mail?: string | null // its topic; null for no mail
  sudo?: string | null // its topic; null for no sudo
  requests?: string | null // the topic where programs ask for a person's signature; none by default
  minQuorum?: number
  voters?: string
}
export type PrepareOsServiceBindingsFromBytesOptions = OsServicesFromBytesOptions
/**
 * Prepare binding parameters for the OS's `alsoBind` callback.
 */
export async function prepareOsServiceBindingsFromBytes(app: Pick<OsBindApp, 'cas' | 'session'>, {
  accountsTopic, mail = 'mail', sudo = 'sudo', requests = null, minQuorum = 1, voters = 'signed-in',
}: PrepareOsServiceBindingsFromBytesOptions = ({} as PrepareOsServiceBindingsFromBytesOptions)): Promise<BindTopicParams[]> {
  checkSudoRules({ minQuorum, voters })
  const topics = ([['mail', mail], ['sudo', sudo], ['requests', requests]].filter(([, topic]) => topic !== null) as [string, string][])
  if (!topics.length || new Set(topics.map(([, topic]) => topic)).size !== topics.length ||
      topics.some(([, topic]) =>
        topic === accountsTopic || app.session.domainOf(topic) !== app.session.domainOf(accountsTopic) || app.session.authority?.latest().registers.bindings.has(topic))) {
    throw new Error('OS_SERVICE_TOPICS_INVALID')
  }
  const { module, imports } = await putOsServices(app)
  return topics.map(([exportName, topic]) =>
    ({ topic, module, exportName, imports, config: osServiceConfig(exportName, { accountsTopic, minQuorum, voters }) }))
}

/**
 * Bring a log's bound mail ledger and sudo vote to this package's program. Their state and their
 * rules stay: only `setSudoRules` changes those. A topic is bound again (needs `bind`) only when it
 * differs; one that is not bound is left alone. Returns the topics bound again.
 */
export async function upgradeOsServicesFromBytes(app: OsBindApp, { accountsTopic, mail = 'mail', sudo = 'sudo', requests = 'requests' }: Pick<OsServicesFromBytesOptions, 'accountsTopic' | 'mail' | 'sudo' | 'requests'>) {
  const program = await putOsServices(app)
  const upgraded: string[] = []
  for (const [exportName, topic] of ([['mail', mail], ['sudo', sudo], ['requests', requests]] as [string, string | null][])) {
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
 */
export async function setSudoRules(app: OsBindApp, { sudo = 'sudo', ...rules }: { sudo?: string, minQuorum?: number, voters?: string } = {}) {
  const bound = boundTopic(app, sudo)
  if (!bound) throw new Error(`OS_SERVICE_NOT_BOUND:${sudo}`)
  const next = { ...rulesOf(bound), ...Object.fromEntries(Object.entries(rules).filter(([, rule]) => rule !== undefined)) }
  checkSudoRules(next)
  const { module, imports, exportName } = bound
  const changed = await bindServiceAgain(app, sudo, { module, imports, exportName, config: osServiceConfig('sudo', next) })
  if (changed) await app.sync()
  return changed
}

const boundTopic = (app: OsBindApp, topic: string) => app.session.authority?.latest().registers.bindings.get(topic)

/** The rules a service was bound with. */
const rulesOf = (bound: { config?: unknown }): { accountsTopic: string, minQuorum: number, voters: string } => ({ minQuorum: 1, voters: 'signed-in', ...(bound.config as { accountsTopic: string }) })

/** Bind a service's topic to `next` unless it is bound so. */
async function bindServiceAgain(app: OsBindApp, topic: string, next: Pick<BindTopicParams, 'module' | 'imports' | 'exportName' | 'config'>) {
  const bound = (boundTopic(app, topic) as NonNullable<ReturnType<typeof boundTopic>>)
  const { module, imports, exportName, config } = bound
  if (canonicalJson({ module, imports, exportName, config }) === canonicalJson(next)) return false
  const done = await app.session.bindTopic({ ...next, topic, builtins: bound.builtins ?? {}, initialState: bound.initialState ?? null })
  if (done.ok === false) throw new Error(`OS_SERVICE_UPGRADE_REFUSED:${topic}:${done.code ?? 'refused'}`)
  return true
}

function checkSudoRules({ minQuorum, voters }: { minQuorum: number, voters: string }) {
  if (!Number.isSafeInteger(minQuorum) || minQuorum < 1 || minQuorum > 64) throw new Error('OS_SUDO_MIN_QUORUM_INVALID')
  if (!['members', 'signed-in', 'anyone'].includes(voters)) throw new Error('OS_SUDO_VOTERS_INVALID')
}

const osServiceConfig = (exportName: string, { accountsTopic, minQuorum, voters }: { accountsTopic: string, minQuorum: number, voters: string }) => exportName === 'sudo'
  ? { accountsTopic, takesFrom: [accountsTopic], ...RUN_CLOCK, ...(minQuorum !== 1 ? { minQuorum } : {}), ...(voters !== 'signed-in' ? { voters } : {}) }
  : { accountsTopic, takesFrom: [accountsTopic], ...RUN_CLOCK }

async function putOsServices(app: Pick<OsBindApp, 'cas'>) {
  const [imports, { ref: module }] = await Promise.all([
    seedStandardModules(app.cas),
    import('./reducers.generated.ts').then(({ REDUCERS }) => putPackageDag(app.cas, {
      name: 'chronolog-os/services-topic', version: '1.0.0', runtime: 'esm-quickjs',
      files: { 'index.mjs': REDUCERS['os-services-topic.mjs'], 'accounts.mjs': REDUCERS['accounts.mjs'], 'staged-topic.mjs': REDUCERS['staged-topic.mjs'] },
      exports: { '.': 'index.mjs' }, builtins: ['chronolog:crypto'],
    }, 'public')),
  ])
  return { module, imports }
}

/** more topics for the same authority fact */
export type AlsoBind = (config: OsConfig) => readonly BindTopicParams[] | null | undefined | Promise<readonly BindTopicParams[] | null | undefined>
export interface BindInstalledOsOptions {
  topic: string
  drive: string
  drivePolicy?: OsVfsPolicyOptions
  descriptor: CasRef
  module: string
  imports: Record<string, string>
  shellRef: CasRef | null
  config: OsConfig
  alsoBind?: AlsoBind | null
}
/**
 * Bind an installed OS topic, its drive when the drive is in its domain and not bound yet, and the
 * topics `alsoBind(config)` names (`bindTopic` parameters, given the OS binding's config: its job
 * descriptors for a process tree), in one authority fact.
 */
export async function bindInstalledOs(app: OsBindApp, { topic, drive, drivePolicy, descriptor, module, imports, shellRef, config, alsoBind = null }: BindInstalledOsOptions): Promise<BoundOs> {
  const binds: { code: string, params: BindTopicParams }[] = [{ code: 'OS_BIND_REFUSED', params: { topic, module, imports, config, initialState: osTopicState({ drive }) } }]
  // A page can supply its own drive program and policy in the same fact.
  // Never synthesize a second binding or silently discard a requested policy.
  const extra = (await alsoBind?.(config)) ?? []
  const drives = extra.filter(params => params.topic === drive)
  if (drives.length) {
    if (drivePolicy !== undefined || drives.length > 1) throw new Error('OS_VFS_POLICY_CONFLICT')
    if (app.session.domainOf(drive) !== app.session.domainOf(topic)) throw new Error('OS_VFS_DOMAIN_MISMATCH')
    if (app.session.authority?.latest().registers.bindings.has(drive)) throw new Error('OS_VFS_ALREADY_BOUND')
  } else if (app.session.domainOf(drive) === app.session.domainOf(topic) && !app.session.authority?.latest().registers.bindings.has(drive)) {
    binds.push({ code: 'OS_VFS_BIND_REFUSED', params: osVfsBinding(app, { accountsTopic: topic, drive, policy: drivePolicy, imports }) })
  }
  for (const params of extra) binds.push({ code: 'OS_ALSO_BIND_REFUSED', params })
  const results = await app.session.bindTopics(binds.map(b => b.params))
  for (const [i, bound] of results.entries()) {
    if (bound.ok === false) {
      const entry = binds[i]
      throw new Error(`${entry?.code}:${entry?.params.topic}:${bound.code ?? 'refused'}`)
    }
  }
  await app.caughtUp()
  return { topic, descriptor, shellRef, state: (await app.query(topic, null) as OsSummary) }
}

/** What an OS is bound with, whatever its image comes from. */
export interface CreateOsSettings {
  name: string
  drive?: string
  owners?: readonly OsOwner[] | null
  claimedAccounts?: boolean
  anonymousNames?: string // `generated` or `allow`
  drivePolicy?: OsVfsPolicyOptions
  maxFuel?: number
  maxMemoryBytes?: number
  sudoTopic?: string | null
  /**
   * Who gives a command a name that all of the OS share (`/pkg/<name>`). `writers`, unless it says otherwise: every member who may write installs under names
   * nobody has taken, and whoever installed one replaces and removes it. With `administrators` it takes one of them or a vote. A process tree brings its own programs either way.
   */
  installs?: OsInstalls
}
export type CreateOsFromBytesOptions = CreateOsSettings & { shellWasmBytes: Uint8Array, packages?: PackageRefs | null }
/** Browser-safe `createOs` using pre-fetched `chronolog-shell.wasm` bytes. */
export async function createOsFromBytes(app: OsBindApp, {
  name,
  shellWasmBytes,
  drive = 'vfs',
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  drivePolicy,
  packages = null,
  maxFuel, maxMemoryBytes,
  sudoTopic = null, installs,
}: CreateOsFromBytesOptions = ({} as CreateOsFromBytesOptions)) {
  const topic = osTopic(name)
  const host = await installOsHostFromBytes(app.cas, {
    shellWasmBytes, packages, maxFuel, maxMemoryBytes,
  })
  return bindInstalledOs(app, { ...host, topic, drive, drivePolicy,
    config: osTopicConfig(host.descriptor, { owners, claimedAccounts, anonymousNames, maxFuel, sudoTopic, installs, programs: Object.keys(packages ?? {}) }) })
}

/** a null in `jobs` drops the image's job */
export type CreateOsFromImageOptions = CreateOsSettings & { image: CasRef,
   jobs?: Record<string, CasRef | JobSpec | null>, procs?: string, imageDigest?: string | null, alsoBind?: AlsoBind | null }
/**
 * Create `os/<name>` from an OS image root (`putOsImageRoot`) the device need not hold: it reads
 * the root node alone (from the log's host or a peer, by hash) and binds the root's descriptor and
 * job builds, naming the root in the binding (`config.osImage`). Nothing of the image is stored or
 * uploaded: when the host shares the root (Tendriller hosts keep one copy per host), the bind
 * sends none of it, and a run fetches only the packages it reads. Other limits than the root's
 * give the OS its own descriptor, one small node over the same image. `imageDigest` is the
 * binding's `image` (os.mjs `osImageDigest`).
 */
export async function createOsFromImage(app: OsBindApp, {
  name,
  image,
  drive = 'vfs',
  owners = null,
  claimedAccounts = false,
  anonymousNames = 'generated',
  drivePolicy,
  maxFuel, maxMemoryBytes,
  sudoTopic = null, installs,
  jobs = {},
  procs = 'procs',
  imageDigest = null,
  alsoBind = null,
}: CreateOsFromImageOptions = ({} as CreateOsFromImageOptions)) {
  const topic = osTopic(name)
  const host = await installOsHostFromImage(app.cas, { image, fetchNode: fetchNodeAlone(app), maxFuel, maxMemoryBytes })
  const allJobs = (Object.fromEntries(Object.entries({ ...host.jobs, ...jobs }).filter(([, job]) => job !== null)) as JobMap)
  const config = osTopicConfig(host.descriptor, { owners, claimedAccounts, anonymousNames, maxFuel, sudoTopic, installs, jobs: allJobs, programs: host.programs, procs })
  return bindInstalledOs(app, { ...host, topic, drive, drivePolicy, alsoBind,
    config: { ...config, osImage: image, ...(imageDigest !== null ? { image: imageDigest } : {}) } })
}

/** Fetch one content node by hash from the log's host or peers, without what it links. */
export const fetchNodeAlone = (app: { session: Pick<OsBindApp['session'], 'fetchContent'> }) => (hash: string) => app.session.fetchContent([hash], undefined, { links: false })

/** brings one node into the store */
export type FetchNode = (hash: string) => Promise<unknown>
export type InstallOsHostFromImageOptions = Pick<InstallOsHostFromBytesOptions, 'maxFuel' | 'maxMemoryBytes'> &
   { image: CasRef, fetchNode?: FetchNode | null }
/**
 * `installOsHostFromBytes` from an OS image root: the root's shell and image,
 * and its job builds (`jobs`). With the root's limits the descriptor is the root's own.
 */
export async function installOsHostFromImage(cas: Cas, { image, fetchNode = null, maxFuel, maxMemoryBytes }: InstallOsHostFromImageOptions): Promise<InstalledOsHost & { jobs: JobMap, programs: readonly string[], osImage: CasRef }> {
  const root = await readOsImageRoot(cas, image, { fetchNode })
  const host = await installOsHostFromBytes(cas, { shell: root.shell, image: root.image, maxFuel, maxMemoryBytes })
  return { ...host, jobs: root.jobs, programs: root.programs, osImage: image }
}

const STANDARD_WRITES = /^(?:db|sql|source|wm|mail|sudo|requests)(?:\/[A-Za-z0-9_.-]+)?$/u

interface CachedWriteCap {
  readonly topics: readonly string[]
  readonly policy: ReadonlySet<string> | null
}
/** `changes`: how many the app told of. What was read before the last of them is not kept. */
interface WriteCapCache { readonly entries: Map<string, CachedWriteCap>; changes: number; subscribed: boolean }
const writeCapCaches = new WeakMap<OsApp, WriteCapCache>()

function writeCapCacheFor(app: OsApp): WriteCapCache | null {
  if (typeof app.onChange !== 'function') return null
  let slot = writeCapCaches.get(app)
  if (!slot) {
    slot = { entries: new Map(), changes: 0, subscribed: false }
    writeCapCaches.set(app, slot)
    try {
      app.onChange(change => {
        const topics = change?.changedTopics
        slot!.changes++
        if (!Array.isArray(topics) || topics.length === 0) { slot!.entries.clear(); return }
        for (const cachedTopic of [...slot!.entries.keys()]) {
          if (topics.includes(cachedTopic) || topics.some(t => !slot!.entries.get(cachedTopic)!.topics.includes(t))) {
            slot!.entries.delete(cachedTopic)
          }
        }
      })
      slot.subscribed = true
    } catch {
      return null
    }
  }
  return slot.subscribed ? slot : null
}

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
export async function osWriteCapability(app: OsApp, topic: string, writes: readonly string[] | null = null) {
  const authority = app.session?.authority
  const me = app.publicKeyHex ?? app.session?.identity?.publicKeyHex
  const joined = typeof app.isReader === 'function' && app.isReader()
  const mayWrite = (t: string) => !joined || typeof authority?.can !== 'function' || typeof me !== 'string' ||
    authority.can(me, 'write', t, Number.MAX_SAFE_INTEGER)
  if (writes !== null) return [...new Set(writes.map(String))].filter(mayWrite).sort()
  const cache = writeCapCacheFor(app)
  let entry = cache?.entries.get(topic)
  if (entry === undefined) {
    const changes = cache?.changes
    const view = await app.readView(), topics = view.topics
    // undefined: the query failed, which says nothing about the policy and is not kept
    const environment = (await view.query(topic, { query: 'environment' }).catch(() => undefined) as Pick<OsState, 'policy'> | null | undefined)
    view.release()
    const policy = Array.isArray(environment?.policy?.writes) ? new Set(environment.policy.writes) : null
    entry = { topics, policy }
    if (environment !== undefined && cache !== null && cache.changes === changes) cache.entries.set(topic, entry)
  }
  const { topics, policy } = entry
  return topics.filter(t => (policy !== null ? policy.has(t) : STANDARD_WRITES.test(t)) && mayWrite(t)).sort()
}

/** Claim a named Unix account on `os/<name>` and ensure `/mnt/home/<name>` exists. */
export async function claimOsAccount(app: OsApp, { name, accountName, operationId }: { name: string, accountName?: string, operationId?: string } = ({} as { name: string, accountName?: string, operationId?: string })): Promise<OsSummary> {
  const topic = osTopic(name)
  const { op, accepted, reason } = await write(app, {
    operationId,
    updates: [{ topic, command: 'account', input: { name: accountName } }],
  })
  if (!accepted) throw new Error(`OS_ACCOUNT_REFUSED:${reason}`)
  return (await observeOperation(op, 'readback', () => app.query(topic, null)) as OsSummary)
}

/** Browser-safe `runOnOs`: run a command. One that changed nothing is answered here (`stored: false`); any other is a write of the log. */
export async function runOnOs(app: OsApp, options: RunOnOsOptions = ({} as RunOnOsOptions)): Promise<OsRun> {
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

export interface RunOnOsOptions {
  name: string // the OS's
  cmd?: string | null // a shell line, or `argv`
  argv?: readonly unknown[] | null // each made a string
  stdin?: string | Uint8Array | null
  cwd?: string | null
  env?: Record<string, string> | null
  accountName?: string | null // the account name to take on the first run
  writes?: readonly string[] | null
  maxFuel?: number | null
  pure?: boolean
  terminal?: boolean // `argv` is started in a terminal: refused as `os:needs_terminal` once it wants to hear from the person there, and then for `execOnOs` (`classifyEffectCommand`)
  also?: OsSubmission['updates'] // commands of other topics in the same write, after the run: a record of it, or what takes its output. Refused with it, or it with them
  operationId?: string | null
  preview?: boolean // only say what it would do: nothing is written or installed
  wait?: boolean // false: answer once it is written. One that installs packages then changes nothing, and whoever waits for it sends it again (`bringing`)
  shows?: ShowsOption | null // rows of other domains that the program may be shown when it asks for them (shown-rows.ts)
  outside?: SubmitRunOptions['outside'] // does what the command's programs ask of the outside (`/dev/http`), once each: the command runs again with what came
  provide?: ProvidePackages | null // brings packages that the command installs (`pkg add`), where the log's host doesn't hold the catalogue
  /** Persisted `/tmp` snapshot (`chronolog-proc-tmp/v4`) from an earlier run on this terminal. */
  tmpRoot?: string | null
  /** Persist `/tmp` across one-shot runs (returns `result.tmpRoot` when `/tmp` is non-empty). */
  persistTmp?: boolean
  signal?: AbortSignal // stops a command that hasn't gone out yet. What may take long and is to be stopped is a process (`execOnOs`).
}
async function runCommand(app: OsApp, {
  name, cmd = null, argv = null, stdin = null, cwd = null, env = null, accountName = null,
  // What the run may write besides the drive (`run.writes`); by default every topic of the OS's
  // domain its policy lets a run write. Never inferred from the command text.
  writes = null,
  maxFuel = null, pure = false, terminal = false, also = [], operationId, preview = false, wait = true, shows = null, outside = null, provide = null, tmpRoot = null, persistTmp = false, signal,
}: RunOnOsOptions & { operationId: string }): Promise<OsRun> {
  const topic = osTopic(name)
  const command = {
    ...(argv !== null ? { argv: argv.map(String) } : { cmd: String(cmd ?? '') }),
    ...(stdin !== null ? (typeof stdin === 'string' ? { stdin } : { stdinBase64: bytesToBase64(stdin) }) : {}),
    ...(cwd !== null ? { cwd } : {}),
    ...(env !== null ? { env } : {}),
    ...(accountName !== null ? { name: accountName } : {}),
  }
  if (shows !== null && typeof app.sync !== 'function') throw Object.assign(new Error('OS_ROWS_UNSUPPORTED: only a log can show rows'), { code: 'OS_ROWS_UNSUPPORTED' })
  const capability = await osWriteCapability(app, topic, writes)
  const input = {
    command,
    ...(capability.length > 0 ? { writes: capability } : {}),
    ...(maxFuel !== null ? { maxFuel } : {}),
    ...(pure ? { pure: true } : {}),
    ...(terminal ? { terminal: true } : {}),
    ...(shows !== null ? { asks: true } : {}),
    ...(tmpRoot !== null ? { tmpRoot } : {}),
    ...(persistTmp ? { persistTmp: true } : {}),
  }
  // The run is the write's one signed part: the OS applies the drive and every topic the run
  // writes to right after it (derived applies), so its signed write set is exact.
  const asked: OsSubmission & { operationId: string } = { operationId, updates: [{ topic, command: 'run', input }, ...also], ...(signal === undefined ? {} : { signal }) }
  if (!wait) return { operationId, operation: await submitOperation(app, asked), queued: true, stored: true }
  const { operationId: ranId, stored, reason, record } = await submitRun(app, asked, { provide, preview, outside, show: shows === null ? null : rows => showRows(app, allowedRows(rows, shows)) })
  if (record === null) return { operationId: ranId, result: null, code: reason ?? 'os:not_settled', stored }
  return { operationId: ranId, result: record.result, ...(preview ? {} : { wrote: record.wrote }), stored }
}

const HEX_CAS_RE = /^(?:cas:sha256-)?([0-9a-f]{64})$/u
const toCasRef = (value: unknown) => {
  const m = typeof value === 'string' ? HEX_CAS_RE.exec(value) : null
  return m ? `cas:sha256-${m[1]}` : null
}

function prefetchPriority(priority: string): 'idle' | 'explicit' | 'active' {
  if (priority === 'active' || priority === 'high') return 'active'
  return priority === 'idle' ? 'idle' : 'explicit'
}

function trackPrefetch(handle: ReturnType<Session['prefetch']>, signal: AbortSignal | undefined) {
  if (!signal || typeof handle?.cancel !== 'function') return
  const cancel = () => handle.cancel()
  if (signal.aborted) return cancel()
  signal.addEventListener('abort', cancel, { once: true })
  handle.onRelease?.(() => signal.removeEventListener('abort', cancel))
}

export interface PrefetchOsProcessOptions {
  descriptorRef?: string | null
  checkpointRoot?: string | null
  ramRoot?: string | null
  priority?: string
  signal?: AbortSignal
}
/** Queue the unique process roots supported by this attachment. */
export function prefetchOsProcess(app: OsApp, { descriptorRef, checkpointRoot, ramRoot, priority = 'explicit', signal }: PrefetchOsProcessOptions = {}) {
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
 */
export async function prefetchOsShell(app: OsApp, { warmCompute = false, ...options }: PrefetchShellContentOptions & { warmCompute?: boolean } = {}) {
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

export interface PrefetchShellContentOptions {
  osTopic?: string
  vfsTopic?: string
  driveDirs?: readonly string[]
  priority?: string
  signal?: AbortSignal
}
async function prefetchShellContent(app: OsApp, {
  osTopic = 'os/desktop',
  vfsTopic = 'vfs',
  driveDirs = ['/', '/shared'],
  priority = 'explicit',
  signal,
}: PrefetchShellContentOptions = {}) {
  signal?.throwIfAborted()
  const binding = app?.session?.authority?.latest?.()?.registers?.bindings?.get(osTopic)
  if (!binding) return { queued: 0, hasDriveRoot: false }
  const config = (binding.config as { derive?: { descriptors?: readonly (string | { ref?: string } | null)[] } } | undefined)
  const descriptors = Array.isArray(config?.derive?.descriptors) ? config.derive.descriptors : []
  const rawShellDesc = descriptors.find(d => typeof d === 'string' && HEX_CAS_RE.test(d))
    ?? (descriptors[0] && typeof descriptors[0] === 'object' ? (descriptors[0].ref ?? null) : null)
  const shellDesc = toCasRef(rawShellDesc)

  let driveRoot: string | null = null
  let driveFailure: Error | null = null
  if (shellDesc && vfsTopic && typeof app.prefetchWasiDescriptor === 'function') {
    try {
      const root = await app.query(vfsTopic, { query: 'treeRoot', arguments: {} })
      if (typeof root === 'string' && HEX_CAS_RE.test(root)) driveRoot = root
    } catch (error) {
      driveFailure = new Error('Could not prefetch the file tree. ' + ((error as Error | null)?.message ?? error), { cause: error })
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

const NODE_HOT_LIB_FILES = Object.freeze([
  'node-lib.qjsb',
  'node-lib.qjsb.index',
  'node-lib/internal/bootstrap/node.js',
])

/**
 * Idle-prefetch Node.js (`bin/node.wasm`, its continuation program if present, and hot bootstrap
 * library files — without pulling ICU/include/npm) after desktop ready so first `node` runs fast
 * without impacting cold boot. Uses Chronolog's idle `app.prefetch` priority so demand reads
 * always preempt it.
 */
export async function prefetchOsNode(app: OsApp & Partial<Pick<Session, 'cas'>>, {
  osTopic = 'os/desktop',
  priority = 'idle',
  signal,
}: { osTopic?: string, priority?: string, signal?: AbortSignal } = {}): Promise<{ queued: number }> {
  signal?.throwIfAborted()
  if (typeof app?.prefetch !== 'function') return { queued: 0 }
  const binding = app?.session?.authority?.latest?.()?.registers?.bindings?.get(osTopic)
  if (!binding) return { queued: 0 }
  const readJsonNode = async (ref: string | null): Promise<Record<string, unknown> | null> => {
    const casRefVal = toCasRef(ref)
    if (!casRefVal) return null
    const hash = casRefVal.slice('cas:sha256-'.length)
    let bytes: Uint8Array | null = null
    if (app.cas) {
      let node = await app.cas.get(hash, 'public').catch(() => null)
      if (!node && typeof app.session?.fetchContent === 'function') {
        await app.session.fetchContent([hash], undefined, { links: false }).catch(() => {})
        node = await app.cas.get(hash, 'public').catch(() => null)
      }
      bytes = node?.bytes ?? null
    }
    if (!bytes) return null
    try { return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> } catch { return null }
  }

  // Locate `node` package ref from OS topic packages (installed or default descriptor packages)
  let nodePkgRef: string | null = null
  try {
    const state = await app.query(osTopic, null) as { packages?: Record<string, { ref?: string }> } | null
    nodePkgRef = toCasRef(state?.packages?.node?.ref ?? null)
  } catch { /* ignore */ }
  if (!nodePkgRef) {
    const config = (binding.config as { derive?: { descriptors?: readonly (string | { ref?: string } | null)[] } } | undefined)
    const descriptors = Array.isArray(config?.derive?.descriptors) ? config.derive.descriptors : []
    const rawDesc = descriptors.find(d => typeof d === 'string' && HEX_CAS_RE.test(d))
      ?? (descriptors[0] && typeof descriptors[0] === 'object' ? (descriptors[0].ref ?? null) : null)
    const desc = await readJsonNode(rawDesc)
    const pkgs = desc?.packages as Record<string, unknown> | undefined
    nodePkgRef = toCasRef(pkgs?.node ?? null)
    if (!nodePkgRef && typeof desc?.image === 'string') {
      const img = await readJsonNode(desc.image)
      const imgPkgs = img?.packages as Record<string, unknown> | undefined
      nodePkgRef = toCasRef(imgPkgs?.node ?? null)
    }
  }
  if (!nodePkgRef) return { queued: 0 }
  signal?.throwIfAborted()

  const pkg = await readJsonNode(nodePkgRef)
  if (!pkg) return { queued: 0 }
  const refs = new Set<string>()
  const fileRefs = pkg.fileRefs as Record<string, unknown> | undefined
  const wasmRef = toCasRef(fileRefs?.['bin/node.wasm'] ?? null)
  if (wasmRef) refs.add(wasmRef)
  const tool = pkg.tool as { continuation?: unknown, libRoot?: unknown, builds?: Record<string, unknown> } | undefined
  const contRef = toCasRef(tool?.continuation ?? null)
  if (contRef) refs.add(contRef)
  // Also prefetch pinned prebuilt wasm variants if named on the package
  if (tool?.builds && typeof tool.builds === 'object') {
    for (const val of Object.values(tool.builds)) {
      const bRef = toCasRef(val)
      if (bRef) refs.add(bRef)
    }
  }
  // Read libRoot tree node alone to queue only the hot bootstrap files (not icu/include/npm)
  const libRootRef = toCasRef(tool?.libRoot ?? null)
  if (libRootRef) {
    const libTree = await readJsonNode(libRootRef)
    const entries = libTree?.entries as Record<string, unknown> | undefined
    if (entries && typeof entries === 'object') {
      for (const hot of NODE_HOT_LIB_FILES) {
        const entry = entries[hot]
        const ref = toCasRef(typeof entry === 'string' ? entry : (entry as { ref?: unknown } | null)?.ref ?? null)
        if (ref) refs.add(ref)
      }
    }
  }
  if (refs.size === 0) return { queued: 0 }
  signal?.throwIfAborted()
  trackPrefetch(app.prefetch([...refs], { priority: prefetchPriority(priority) }), signal)
  return { queued: refs.size }
}

export interface InstallWasiToolPackageOptions {
  name: string
  bytes: Uint8Array | ArrayBuffer | readonly number[]
  description?: string
  osTopic?: string
  operationId?: string
}
/** Package and install a standalone `wasi-proc-v3` binary tool onto an OS topic (`installPackage`). */
export async function installWasiToolPackage(app: OsApp & Pick<Session, 'cas'>, {
  name,
  bytes,
  description = '',
  osTopic = 'os/desktop',
  operationId = `os.installPkg.${globalThis.crypto.randomUUID()}`,
}: InstallWasiToolPackageOptions = ({} as InstallWasiToolPackageOptions)) {
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  admitWasmProgram(raw, { profile: 'posix' })
  const part = isSealed(app, osTopic) ? 'private' : 'public'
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
  const { accepted, reason, outcome } = await write(app, {
    operationId,
    updates: [{
      topic: osTopic,
      command: 'installPackage',
      input: { name, ref: pkg.ref, ...(description ? { description } : {}) },
    }],
    content: [pkg.hash],
  })
  if (!accepted) throw Object.assign(new Error(reason ?? 'os:install_rejected'), { code: 'OS_INSTALL_REJECTED', reason, operationId, phase: 'settlement', outcome })
  return { name, ref: pkg.ref, wasmRef, bytes: raw.byteLength }
}

export interface InstallOsPackageOptions {
  name: string // the OS's
  pkgName: string
  operationId?: string
  wasmBytes?: Uint8Array | null // the program, or `ref`
  ref?: CasRef | null
  description?: string | null
  schema?: JsonObject | null
}
/**
 * Hot-install a raw `.wasm` binary (or `chronolog-pkg/v1` ref) as `/pkg/<pkgName>` on `os/<name>`.
 * Zero reboots, zero topic rebinds, immediately available across all replicas.
 */
export async function installOsPackage(app: OsApp & Pick<Session, 'cas'> & Partial<Pick<Session, 'sync'>>, {
  name,
  pkgName,
  operationId,
  wasmBytes = null,
  ref = null,
  description = null,
  schema = null,
}: InstallOsPackageOptions = ({} as InstallOsPackageOptions)) {
  const topic = osTopic(name)
  let pkgRef = ref
  if (pkgRef === null) {
    if (!(wasmBytes instanceof Uint8Array)) throw new Error('OS_PACKAGE_BYTES_OR_REF_REQUIRED')
    const part = isSealed(app, topic) ? 'private' : 'public'
    const { hash } = await putBlobDag(app.cas, wasmBytes, part)
    pkgRef = casRef(hash)
  }
  const hash = pkgRef.slice('cas:sha256-'.length)
  const { accepted, reason } = await write(app, {
    operationId,
    updates: [{
      topic,
      command: 'installPackage',
      input: {
        name: pkgName,
        ref: pkgRef,
        ...(description !== null ? { description } : {}),
        ...(schema !== null ? { schema } : {}),
      },
    }],
    content: [hash],
  })
  if (!accepted) throw new Error(`OS_INSTALL_PACKAGE_REFUSED:${reason}`)
  return { name: pkgName, ref: pkgRef }
}
