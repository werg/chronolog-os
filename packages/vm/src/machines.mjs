//! Shared machines: a Linux machine that belongs to the log, as the `vm/<name>` topic
//! (`machine-host/vm-topic.mjs`). It sleeps as state and wakes only for a command, which every
//! replica folds: from the submitter's attestation when it trusts the submitter, or by running it.
//!
//!   const m = await createMachine(app, { name: 'build' })                    // Linux booted in a derivation
//!   const r = await runOnMachine(app, { name: 'build', cmd: 'make test' })   // { operationId, result }
//!
//! Linux runs only in these derivations: the image itself is made by one (`boot`), from the kernel
//! and initrd in the content store. A device that booted a bundle once starts its next machine with
//! the same boot key from that image (`findBootImage`), without booting again.
//!
//! A command runs on the machine's image as the signer's own account and reads and writes the
//! shared drive; `session` continues a computation in memory (see `vm-topic.mjs`). Who a device
//! believes, and whether it attests what it runs for others, is its session's derive policy
//! (`LogApplicationSession.open({ derive })`).

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  MACHINE_BUILTIN_ID, MACHINE_DESCRIPTOR_FORMAT, MACHINE_PAGE_SIZE, MACHINE_PROFILE, putMachineDescriptor,
  seedStandardModules, seedStandardPackages,
} from '@chronolog/materializer'
import { MerklePageFile, putPackageDag } from '@chronolog/records'
import { encodeBootBundle, linuxBootArtifacts } from '../../riscv-core/ts/boot.mjs'
import { REACTOR_WASM_PATH } from '../../riscv-core/ts/reactor.mjs'
import { FIRST_UID, normalizeAnonymousNamesConfig, normalizeOwnersConfig, RESULTS_KEPT } from '../../wasm-os/src/accounts.mjs'
import { observeOperation, submitOperation } from '../../wasm-os/src/operation.mjs'
import { submitAuthorTime } from '../../wasm-os/src/author-time.mjs'
import { ensureDefaultJets } from '../../wasm-os/src/jets.mjs'
/** @import { Cas, OsOwner, Session, Submitted, TopicReader } from '../../wasm-os/src/shapes.mjs' */
/** @import { MachineState } from './machine-host/entry.mjs' */
/** @import { CommandResult } from './machine-host/run.mjs' */
/** @import { VmConfig, VmKeptRun, VmRunRecord, VmState } from './machine-host/vm-topic.mjs' */

/** @typedef {import('@chronolog/records').ContentAddressedStore} RecordsCas `Cas` as records declares it: one class, a copy per vendored package */
/** @typedef {{ bytes: Uint8Array, profile: number }} BootBundle what `linuxBootBundle` gives and `boot` boots */
/**
 * The machine host as put in a store (`installMachineHost`).
 * @typedef {object} MachineHost
 * @property {string} descriptor
 * @property {string} module the `vm/<name>` topic program
 * @property {Awaited<ReturnType<typeof seedStandardModules>>} imports the topic program's
 * @property {string} emulator
 * @property {string} host
 * @property {Awaited<ReturnType<typeof seedStandardPackages>>} hostImports
 */

// Jets on by default: a session opened after this module loads runs machines on the native RV64
// jet when it is built (opt out with CHRONOLOG_JETS=0, or per session with `jetRegistry: null`)
await ensureDefaultJets()

const HOST_DIR = resolve(import.meta.dirname, 'machine-host')
const ACCOUNTS_PATH = resolve(import.meta.dirname, '../../wasm-os/src/accounts.mjs')
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const MACHINE_RAM_BYTES = 1 << 30
const MACHINE_FUEL = 1_000_000_000

/** The topic of the shared machine `name`. */
export function machineTopic(/** @type {string} */ name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`VM_NAME_INVALID:${name}`)
  return `vm/${name}`
}

/**
 * The boot bundle of the Linux this checkout builds (`artifacts/linux`, `npm run build:linux:*` and
 * `build:alpine:*`): firmware, kernel, initrd and arguments, as the `boot` command takes them.
 * Returns `{ bytes, profile }`.
 */
export function linuxBootBundle(/** @type {{ arch?: string, linuxDir?: string, initrdFile?: string | null, bootargs?: string | null }} */ { arch = 'riscv64', linuxDir = undefined, initrdFile = null, bootargs = null } = {}) {
  const a = linuxBootArtifacts({ arch, linuxDir, initrdFile })
  const bytes = encodeBootBundle({
    fwJump: a.fwPath ? new Uint8Array(readFileSync(a.fwPath)) : new Uint8Array(0),
    kernelImage: new Uint8Array(readFileSync(a.imgPath)),
    initrd: new Uint8Array(readFileSync(a.initrdPath)),
    bootargs: bootargs ?? a.bootargs,
  })
  return { bytes, profile: a.profileId }
}

/** What identifies the checkout's default boot bundle without reading it: its files' paths, sizes and times. */
function defaultBundleId() {
  const a = linuxBootArtifacts({})
  const files = [a.fwPath, a.imgPath, a.initrdPath].map(f => { if (!f) return null; const st = statSync(f); return [f, st.size, st.mtimeMs, st.ino] })
  return { id: JSON.stringify([files, a.bootargs, a.profileId]), profile: a.profileId }
}
/** @type {WeakMap<Cas, Map<string, string>>} default bundle id -> its reference, per store */
const defaultBundleRefs = new WeakMap()

/** @type {WeakMap<Cas, WeakMap<Uint8Array, string>>} bundle bytes -> their page file's reference, per store (a bundle is tens of megabytes to hash) */
const bundleRefs = new WeakMap()

/**
 * A boot bundle as the page file `boot` reads (`cas:sha256-` reference).
 * @param {Cas} cas
 * @param {Uint8Array} bytes
 */
export async function putBootBundle(cas, bytes) {
  let refs = bundleRefs.get(cas)
  if (refs === undefined) bundleRefs.set(cas, refs = new WeakMap())
  const known = refs.get(bytes)
  if (known !== undefined && await cas.get(known.slice('cas:sha256-'.length), 'public').catch(() => null) !== null) return known
  const file = new MerklePageFile({ dbRoot: null, cas: /** @type {RecordsCas} */ (/** @type {unknown} */ (cas)), partition: 'public', pageSize: MACHINE_PAGE_SIZE, onMissingCas: h => { throw new Error(`VM_BOOT_BUNDLE_MISSING:${h}`) } })
  file.writeFrom(0, bytes)
  const ref = `cas:sha256-${file.commit()}`
  refs.set(bytes, ref)
  return ref
}

/** @type {WeakMap<Cas, Promise<MachineHost>>} */
const installed = new WeakMap()

/**
 * Put the machine host in `cas`: the canonical emulator, the device host package and the
 * descriptor that names them (`chronolog-machine-descriptor/v1`), and the `vm/<name>` topic's
 * program. Returns refs: `descriptor`; the topic program's `module` and `imports`; and what the
 * descriptor names, `emulator` (a bare hash, as `chronolog:machine` grants it), `host` and `hostImports`.
 * @param {Cas} cas
 */
export function installMachineHost(cas) {
  let done = installed.get(cas)
  if (done === undefined) {
    done = (async () => {
      const store = /** @type {RecordsCas} */ (/** @type {unknown} */ (cas))
      const materializerStore = /** @type {Parameters<typeof seedStandardPackages>[0]} */ (/** @type {unknown} */ (cas))
      const files = Object.fromEntries(readdirSync(HOST_DIR).filter(n => n.endsWith('.mjs') && n !== 'vm-topic.mjs').map(n => [n, readFileSync(resolve(HOST_DIR, n), 'utf8')]))
      const [emulator, host, hostImports, topic, imports] = await Promise.all([
        cas.put(new Uint8Array(readFileSync(REACTOR_WASM_PATH)), [], 'public'),
        putPackageDag(store, { name: 'chronolog/machine-host', version: '1.0.0', runtime: 'esm-quickjs', files, exports: { '.': 'entry.mjs' }, builtins: ['chronolog:machine', 'chronolog:crypto', 'chronolog:cas'] }, 'public'),
        seedStandardPackages(materializerStore),
        putPackageDag(store, {
          name: 'chronolog-os/vm-topic',
          version: '1.0.0',
          runtime: 'esm-quickjs',
          files: { 'index.mjs': readFileSync(resolve(HOST_DIR, 'vm-topic.mjs'), 'utf8'), 'accounts.mjs': readFileSync(ACCOUNTS_PATH, 'utf8') },
          exports: { '.': 'index.mjs' },
          builtins: ['chronolog:derive', 'chronolog:crypto'],
        }, 'public'),
        seedStandardModules(cas),
      ])
      const descriptor = await putMachineDescriptor(materializerStore, {
        format: MACHINE_DESCRIPTOR_FORMAT, profile: MACHINE_PROFILE, emulator: `cas:sha256-${emulator}`, builtin: MACHINE_BUILTIN_ID,
        host: { module: host.ref, imports: hostImports }, maxRamBytes: MACHINE_RAM_BYTES, maxFuel: MACHINE_FUEL,
        // A command reads the log as its fact sees it (`chronolog query`, `chronolog sql`)
        queriesLog: true,
      })
      return { descriptor, module: topic.ref, imports, emulator, host: host.ref, hostImports }
    })()
    installed.set(cas, done)
  }
  return done
}

/**
 * The `vm/<name>` topic's state as a binding starts it: `machine` (`chronolog-machine/v1`) is the image; null until `boot` makes one.
 * @param {MachineState | null} machine
 * @returns {VmState}
 */
export function vmTopicState(machine, { drive = 'vfs' } = {}) {
  if (machine !== null && machine?.format !== 'chronolog-machine/v1') throw new Error('VM_MACHINE_INVALID')
  return { format: 'chronolog-vm/v2', drive, image: machine, accounts: {}, nextUid: FIRST_UID, sessions: {}, driveOutput: null, staged: null }
}

/**
 * The `vm/<name>` binding's config: the machine host `descriptor`; `owners`, who alone may write
 * (`[{ account } | { key }]`: a signer's account, `tx.account`, or its key as hex; null for anyone
 * who may write the topic); `claimedAccounts`, so that a Linux user is only ever taken with the
 * `account` command (a `run` by a signer without one is refused), never made by a run; or
 * `accountsFrom` (`vm/<other>` in the same domain), whose users this machine has instead of its own.
 * @param {string} descriptor
 * @param {{ owners?: readonly OsOwner[] | null, claimedAccounts?: boolean, anonymousNames?: string, accountsFrom?: string | null }} [options]
 * @returns {VmConfig & { derive: { descriptors: string[] } }}
 */
export function vmTopicConfig(descriptor, { owners = null, claimedAccounts = false, anonymousNames = 'generated', accountsFrom = null } = {}) {
  if (accountsFrom !== null && (claimedAccounts || typeof accountsFrom !== 'string' || !accountsFrom.startsWith('vm/') || !NAME_RE.test(accountsFrom.slice(3)))) throw new Error('VM_ACCOUNTS_FROM_INVALID')
  const normalizedOwners = normalizeOwnersConfig(owners, 'VM_OWNERS_INVALID')
  const anonMode = normalizeAnonymousNamesConfig(anonymousNames, 'VM_ANONYMOUS_NAMES_INVALID')
  return {
    derive: { descriptors: [descriptor] },
    // How many runs' records the topic keeps (vm-topic.mjs)
    results: RESULTS_KEPT,
    ...(normalizedOwners !== null ? { owners: normalizedOwners } : {}),
    ...(claimedAccounts ? { accounts: /** @type {const} */ ('claimed') } : {}),
    ...(anonMode !== 'generated' ? { anonymousNames: anonMode } : {}),
    ...(accountsFrom !== null ? { accountsFrom } : {}),
  }
}

/**
 * @typedef {object} CreateMachineOptions
 * @property {string} name
 * @property {BootBundle | null} [boot]
 * @property {number} [ramSize]
 * @property {string} [domain]
 * @property {string} [drive]
 * @property {readonly OsOwner[] | null} [owners]
 * @property {boolean} [claimedAccounts]
 * @property {string} [anonymousNames]
 * @property {string | null} [accountsFrom]
 * @property {boolean} [reuseImage]
 */
/**
 * Bind the shared machine `name` and make its image: the topic lives in the drive's domain
 * (`domain`, `drive`), so a command and its drive writes are one atomic fact; then a `boot` command
 * (an administrator's) boots `boot` (`linuxBootBundle()` by default) in a derivation this device
 * runs and attests. The binding declares what it names (descriptor, emulator, host), and the boot's
 * fact its bundle. `owners` gates every command (`vmTopicConfig`).
 *
 * When this device already booted the same bundle with the same machine host, RAM size and profile
 * (`bootImageKey`), the machine starts from that image with an `image { machine }` command instead
 * of booting again (`reuseImage: false` always boots). See `findBootImage` for what is trusted.
 * Returns `{ topic, state, bootedFrom: 'boot' | 'image' }`.
 * @param {Session} app
 */
export async function createMachine(app, /** @type {CreateMachineOptions} */ { name, boot = null, ramSize = 256 * 1024 * 1024, domain = 'os', drive = 'vfs', owners = null, claimedAccounts = false, anonymousNames = 'generated', accountsFrom = null, reuseImage = true }) {
  const topic = machineTopic(name)
  const { descriptor, module, imports } = await installMachineHost(app.cas)
  const bound = await app.session.bindTopic({
    domain, topic, module, imports,
    config: vmTopicConfig(descriptor, { owners, claimedAccounts, anonymousNames, accountsFrom }),
    initialState: vmTopicState(null, { drive }),
  })
  if (!bound.ok) throw new Error(`VM_BIND_REFUSED:${topic}:${/** @type {{ code?: string }} */ (bound).code ?? 'refused'}`)
  const prepared = await bootKeyFor(app, { boot, ramSize })
  const image = reuseImage ? await findBootImage(app.cas, prepared.key) : null
  if (image !== null) await setMachineImage(app, { name, machine: image.machine, domain })
  else await bootPrepared(app, { name, ramSize, maxCycles: null, prepared })
  return { topic, state: /** @type {VmState} */ (await app.query(topic, null)), bootedFrom: image === null ? 'boot' : 'image' }
}

/**
 * Replace the shared machine `name`'s image with `machine` (`chronolog-machine/v1`): the `image`
 * command, an administrator's. Every replica folds it as the administrator's choice of image, as it
 * folds `promote`; the fact names the machine's pages, so a replica can fetch them.
 * @param {Session} app
 */
export async function setMachineImage(app, /** @type {{ name: string, machine: MachineState, domain?: string, operationId?: string }} */ { name, machine, domain = 'os', operationId }) {
  const topic = machineTopic(name)
  const op = await submitOperation(app, {
    domain, operationId,
    updates: [{ topic, command: 'image', input: { machine } }],
    content: machineRoots(machine),
  })
  await observeOperation(op, 'sync', () => app.sync())
  const done = await observeOperation(op)
  if (done.outcome !== 'accepted') throw new Error(`VM_IMAGE_REFUSED:${done.rejectionCode ?? 'refused'}`)
}

/**
 * The CAS roots of a machine state: its device snapshot (a page file) and its RAM pages.
 * @param {Partial<MachineState> | null | undefined} machine
 */
function machineRoots(machine) {
  if (machine?.format !== 'chronolog-machine/v1') throw new Error('VM_MACHINE_INVALID')
  return [machine.snapshot, machine.ramRoot].map(ref => {
    if (typeof ref !== 'string' || !CAS_REF_RE.test(ref)) throw new Error('VM_MACHINE_INVALID')
    return ref.slice('cas:sha256-'.length)
  })
}

// ---------------------------------------------------------------------------------------------
// Booted images, reused
// ---------------------------------------------------------------------------------------------

const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u
export const BOOT_IMAGE_FORMAT = 'chronolog-vm-boot-image/v1'
/** @type {(keyof BootKey)[]} */
const BOOT_KEY_FIELDS = ['descriptor', 'emulator', 'bundle', 'ramSize', 'profile']
/** @type {Map<string, string>} boot key -> record hash, written only after this device folded its own boot (`rememberBootImage`) */
const bootImages = new Map()

/**
 * What a booted image is keyed by.
 * @typedef {object} BootKey
 * @property {string} descriptor the machine host's ref
 * @property {string} emulator its hash
 * @property {string} bundle the boot bundle's ref
 * @property {number} ramSize
 * @property {number} profile
 */
/**
 * The key of a booted image: what the `boot` derivation's machine depends on apart from the moment
 * it ran. That is the machine host (`descriptor`, which pins the emulator, the host package and the
 * limits), the emulator, the boot bundle, the RAM size and the profile. A boot looks up no user,
 * and the `boot` command applies no drive write, so the drive does not change the image. The
 * moment does: the guest sets its clock from the boot's author time, and a reused image keeps the
 * clock of the boot that made it (every command starts at its image's boot time).
 */
export function bootImageKey(/** @type {BootKey} */ { descriptor, emulator, bundle, ramSize, profile }) {
  for (const ref of [descriptor, bundle]) if (typeof ref !== 'string' || !CAS_REF_RE.test(ref)) throw new Error('VM_BOOT_KEY_INVALID')
  if (typeof emulator !== 'string' || !/^[0-9a-f]{64}$/u.test(emulator) || !Number.isSafeInteger(ramSize) || ![1, 2, 3].includes(profile)) throw new Error('VM_BOOT_KEY_INVALID')
  return createHash('sha256').update(JSON.stringify(['chronolog-vm-boot-key/v1', descriptor, emulator, bundle, ramSize, profile])).digest('hex')
}

/** The private directory where a Node process keeps the boot image index across restarts, or null. */
function imageIndexDir() {
  if (process.env.CHRONOLOG_VM_IMAGE_INDEX === '0') return null
  const dir = resolve(process.env.CHRONOLOG_VM_IMAGE_INDEX || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'chronolog-os', 'vm-images'))
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Only an index this user alone can write: anyone else could point it at a record a peer published
    const st = lstatSync(dir)
    if (!st.isDirectory() || (process.geteuid && (st.uid !== process.geteuid() || (st.mode & 0o077) !== 0))) return null
    return dir
  } catch {
    return null
  }
}

/**
 * Remember the image a boot made: a record in the content store (`BOOT_IMAGE_FORMAT`, the key
 * fields and the machine, linking the machine's pages), indexed under `bootImageKey(key)` in this
 * process and in the private on-disk index. `bootMachine` calls it after this device folded its own boot.
 * @param {Cas} cas
 * @param {BootKey} key
 */
export async function rememberBootImage(cas, key, /** @type {{ machine: MachineState, operationId?: string | null, timeMs?: number | null }} */ { machine, operationId = null, timeMs = null }) {
  const id = bootImageKey(key)
  const record = { format: BOOT_IMAGE_FORMAT, ...Object.fromEntries(BOOT_KEY_FIELDS.map(f => [f, key[f]])), machine, operationId, timeMs }
  const hash = await cas.put(new TextEncoder().encode(JSON.stringify(record)), machineRoots(machine), 'public')
  bootImages.set(id, hash)
  const dir = imageIndexDir()
  if (dir !== null) {
    try {
      const tmp = join(dir, `${id}.${process.pid}.tmp`)
      writeFileSync(tmp, hash + '\n', { mode: 0o600 })
      renameSync(tmp, join(dir, `${id}.ref`))
    } catch {}
  }
  return hash
}

/**
 * The image this device booted for `key` (`bootImageKey`'s fields), or null: `{ machine, recordHash }`.
 *
 * Trusted: this device's own earlier boot. Why: a boot's machine is a function of the key and the
 * boot moment (see `bootImageKey`), so booting again makes the same machine but for its clock. The
 * index is written only after this device folded its own boot fact (`bootMachine`), in this process
 * or in a private directory only this user can write; a record merely present in the store (a peer
 * can publish one) is never looked up. Checked on every reuse: the record is a `BOOT_IMAGE_FORMAT`
 * record whose key fields equal the request, its machine is a `chronolog-machine/v1` state of that
 * RAM size and profile, and its device snapshot and RAM root are in the store; otherwise the machine
 * boots. Every replica folds the `image` command as an administrator's image (as `promote`), and
 * every command on it stays a derivation checked by the replica's own policy.
 * @param {Cas} cas
 * @param {BootKey} key
 */
export async function findBootImage(cas, key) {
  const id = bootImageKey(key)
  let hash = bootImages.get(id) ?? null
  if (hash === null) {
    const dir = imageIndexDir()
    const file = dir === null ? null : join(dir, `${id}.ref`)
    if (file !== null && existsSync(file)) hash = readFileSync(file, 'utf8').trim()
  }
  if (hash === null || !/^[0-9a-f]{64}$/u.test(hash)) return null
  const node = await cas.get(hash, 'public').catch(() => null)
  if (node === null) return null
  /** @type {(Partial<BootKey> & { format?: unknown, machine?: Partial<MachineState> | null }) | null} */
  let record
  try { record = JSON.parse(new TextDecoder().decode(node.bytes)) } catch { return null }
  if (record?.format !== BOOT_IMAGE_FORMAT) return null
  for (const field of BOOT_KEY_FIELDS) if (record[field] !== key[field]) return null
  const machine = record.machine
  if (machine?.format !== 'chronolog-machine/v1' || machine.ramSize !== key.ramSize || (machine.profile ?? 1) !== key.profile) return null
  let roots
  try { roots = machineRoots(machine) } catch { return null }
  for (const root of roots) if (await cas.get(root, 'public').catch(() => null) === null) return null
  bootImages.set(id, hash)
  // format, size, profile and roots were checked above
  return { machine: /** @type {MachineState} */ (machine), recordHash: hash }
}

/**
 * The boot key of booting `boot` (`linuxBootBundle()` by default) with `ramSize` in `app`'s store.
 * @param {Session} app
 */
async function bootKeyFor(app, /** @type {{ boot: BootBundle | null, ramSize: number }} */ { boot, ramSize }) {
  const { descriptor, emulator } = await installMachineHost(app.cas)
  let bundle, profile
  if (boot === null) {
    // The default bundle is read and hashed once per store while its files stay the same
    const known = defaultBundleId()
    let refs = defaultBundleRefs.get(app.cas)
    if (refs === undefined) defaultBundleRefs.set(app.cas, refs = new Map())
    bundle = refs.get(known.id)
    if (bundle === undefined || await app.cas.get(bundle.slice('cas:sha256-'.length), 'public').catch(() => null) === null) {
      const linux = linuxBootBundle()
      bundle = await putBootBundle(app.cas, linux.bytes)
      refs.set(known.id, bundle)
    }
    profile = known.profile
  } else {
    bundle = await putBootBundle(app.cas, boot.bytes)
    profile = boot.profile
  }
  return { key: { descriptor, emulator, bundle, ramSize, profile }, bundle, profile }
}

/**
 * @typedef {object} BootMachineOptions
 * @property {string} name
 * @property {string} [operationId]
 * @property {BootBundle | null} [boot]
 * @property {number} [ramSize]
 * @property {number | null} [maxCycles]
 */
/**
 * Make (or remake) the shared machine `name`'s image by booting `boot` (`{ bytes, profile }`, as
 * `linuxBootBundle` gives it) in a derivation. Every session ends. An administrator's.
 *
 * A boot can take a minute or more, longer than the settlement window, so the boot's intent is
 * queued at once (`attest: 'deferred'`) and the boot runs when this device folds it, its
 * execution claim recorded as its own fact authored when the run ends. Run before signing, the
 * fact would carry an author time a whole boot old and its signers would refuse it as late.
 * Once this device folded its boot, it remembers the image (`rememberBootImage`).
 * @param {Session} app
 */
export async function bootMachine(app, /** @type {BootMachineOptions} */ { name, operationId, boot = null, ramSize = 256 * 1024 * 1024, maxCycles = null }) {
  return bootPrepared(app, { name, operationId, ramSize, maxCycles, prepared: await bootKeyFor(app, { boot, ramSize }) })
}

/**
 * @typedef {object} BootPreparedOptions
 * @property {string} name
 * @property {string} [operationId]
 * @property {number} ramSize
 * @property {number | null} maxCycles
 * @property {Awaited<ReturnType<typeof bootKeyFor>>} prepared
 */
/** @param {Session} app */
async function bootPrepared(app, /** @type {BootPreparedOptions} */ { name, operationId = `vm.boot.${globalThis.crypto.randomUUID()}`, ramSize, maxCycles, prepared: { key, bundle, profile } }) {
  const topic = machineTopic(name)
  const op = await submitOperation(app, {
    operationId,
    updates: [{ topic, command: 'boot', input: { bundle, ramSize, profile, ...(maxCycles !== null ? { maxCycles } : {}) } }],
    content: [bundle.slice('cas:sha256-'.length)],
    attest: 'deferred',
  })
  // The intent goes out with this sync, and this device folds (runs) the boot when it comes back
  await observeOperation(op, 'sync', () => app.sync())
  const done = await observeOperation(op)
  if (done.outcome !== 'accepted') throw new Error(`VM_BOOT_FAILED:${done.rejectionCode ?? 'refused'}`)
  // This device folded its own boot: the next machine with the same key starts from its image
  const state = /** @type {VmState & { results?: VmKeptRun[] } | null} */ (await observeOperation(op, 'readback', () => app.query(topic, null)))
  const booted = state?.results?.find(r => r.operationId === operationId)
  if (booted !== undefined && state?.image?.format === 'chronolog-machine/v1') {
    await rememberBootImage(app.cas, key, { machine: state.image, operationId, timeMs: booted.timeMs }).catch(() => {})
  }
}

/**
 * Take the Linux user `user` on the shared machine `name` for this device's signer (its account,
 * else its key): the same user on every device of that account. Returns `{ user, uid }`, or throws
 * `VM_ACCOUNT_REFUSED:<code>` (`vm:name_taken`, `vm:already_has_account`, `vm:invalid_name`...).
 * @param {Session} app
 */
export async function claimMachineAccount(app, /** @type {{ name: string, user: string, domain?: string }} */ { name, user, domain = 'os' }) {
  const topic = machineTopic(name)
  const written = await app.session.authorCommand({ domain, topic, command: 'account', input: { name: user } })
  if (written.provisionalOutcome?.status !== 'accepted') throw new Error(`VM_ACCOUNT_REFUSED:${written.provisionalOutcome?.reason ?? 'refused'}`)
  await app.caughtUp()
  return Object.values(/** @type {VmState} */ (await app.query(topic, null)).accounts).find(a => a.user === user)
}

/**
 * Return `true` iff a simulated `vm/<name>` run (`run`: its record, `outcomes[0].result`) mutated VFS, staged SQL/source writes, a stateful
 * VM session, or accounts.
 * @param {(Partial<Pick<VmState, 'accounts' | 'driveOutput' | 'staged'>>) | null | undefined} simState
 * @param {{ opId?: string } | null | undefined} run
 * @param {{ count?: number, accounts?: object | null } | null} [beforeState] an `accountCount` answer, or a state
 */
export function isMachineRunModifying(simState, run, beforeState = null, /** @type {{ session?: string | null }} */ { session = null } = {}) {
  if (session !== null) return true
  if (!simState || typeof simState !== 'object') return false
  // What the run staged names its write (`opId`): an earlier command's stays in the state
  const opId = run?.opId
  const own = (/** @type {{ opId?: string } | null | undefined} */ staged) => staged?.opId === opId
  if (own(simState.driveOutput) && Array.isArray(simState.driveOutput?.commands) && simState.driveOutput.commands.length > 0) return true
  if (own(simState.staged) && simState.staged?.topics && typeof simState.staged.topics === 'object' && Object.keys(simState.staged.topics).length > 0) return true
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

/**
 * @typedef {object} RunOnMachineOptions
 * @property {string} name
 * @property {string | null} [cmd]
 * @property {readonly unknown[] | null} [argv] each passed as a string
 * @property {string | Uint8Array | null} [stdin]
 * @property {string | null} [cwd]
 * @property {Record<string, string> | null} [env]
 * @property {number | null} [timeoutMs]
 * @property {string | null} [accountName]
 * @property {string | null} [session]
 * @property {{ step?: number } | null} [requires]
 * @property {number | null} [maxCycles]
 * @property {readonly string[]} [writes]
 * @property {string} [domain]
 * @property {string | null} [operationId]
 * @property {number | null} [authorTimeMs]
 * @property {boolean | 'deferred'} [attest]
 * @property {boolean} [wait]
 * @property {'never' | 'auto' | 'always'} [ephemeral]
 */
/**
 * What `runOnMachine` answers: `result` is null for a run that was refused (`code` says why) or,
 * with `wait: false`, is still queued.
 * @typedef {object} MachineRun
 * @property {string} operationId
 * @property {CommandResult | null} [result]
 * @property {string} [code]
 * @property {boolean} ephemeral it was only simulated: nothing was written
 * @property {boolean} modified
 * @property {boolean} [queued]
 * @property {Submitted} [operation]
 * @property {string} [factId]
 */
/**
 * Run a command on the shared machine `name` as this device's member.
 *
 * Interactive & shared-VM options:
 * - `attest`:
 *   - `'deferred'` (default): submit the signed command intent at once, without running Linux
 *     first, so a slow command does not hold back other people's commands or leave a stale read
 *     set. Each replica folds the intent in log order and an executing replica runs it there; with
 *     `wait`, this returns after this device folded it (provisionally; nothing waits for finality).
 *     The execution claim is published by `publishAttestations()` as its own fact, authored when
 *     the run ends. A command of any length is never refused as late.
 *   - `true`: execute locally before signing and attach the execution claim inline. The fact keeps
 *     the author time from before the run, so use it only for commands far shorter than the
 *     settlement window.
 *   - `false`: submit without attesting (still runs before signing; same caveat).
 * - `wait`: when `false` (paired with `attest: 'deferred'`), returns `{ operationId, operation, queued: true }`
 *   immediately without waiting for VM execution.
 * - `ephemeral`: `'never'` (default for heavy RV64 VMs), `'auto'` (simulate first and skip log
 *   write when proven non-modifying), or `'always'`.
 * @param {Session} app
 * @returns {Promise<MachineRun>}
 */
export async function runOnMachine(app, /** @type {RunOnMachineOptions} */ { name, cmd = null, argv = null, stdin = null, cwd = null, env = null, timeoutMs = null, accountName = null, session = null, requires = null, maxCycles = null, writes = [], domain = 'os', operationId = null, authorTimeMs = null, attest = 'deferred', wait = true, ephemeral = 'never' }) {
  const topic = machineTopic(name)
  const startedAtMs = authorTimeMs ?? app.session?.nextAuthorTime?.(domain) ?? Date.now()
  let submitAtMs = startedAtMs
  const id = operationId ?? `vm.${globalThis.crypto.randomUUID()}`
  const command = {
    ...(argv !== null ? { argv: argv.map(String) } : { cmd: String(cmd ?? '') }),
    ...(stdin !== null ? { stdin: Buffer.from(stdin).toString('base64') } : {}),
    ...(cwd !== null ? { cwd } : {}),
    ...(env !== null ? { env } : {}),
    ...(timeoutMs !== null ? { timeoutMs } : {}),
    ...(accountName !== null ? { name: accountName } : {}),
  }
  const runInput = { command, ...(session !== null ? { session } : {}), ...(requires !== null ? { requires } : {}), ...(maxCycles !== null ? { maxCycles } : {}), ...(writes.length > 0 ? { writes } : {}) }
  // One signed part: the machine applies the drive and the topics the run wrote right after it
  // (derived applies, as an OS run does)
  const updates = [{ topic, command: 'run', input: runInput }]

  if (ephemeral === 'always' || (ephemeral === 'auto' && wait !== false && session === null && typeof app.simulate === 'function')) {
    const before = ephemeral === 'always' ? null : /** @type {{ count?: number } | null} */ (await app.query(topic, { query: 'accountCount' }).catch(() => null))
    const sim = await app.simulate({ updates, operationId: id, authorTimeMs: startedAtMs })
    // A long simulation leaves its author time stale: submit at a fresh one then (and run again)
    if (authorTimeMs === null) submitAtMs = submitAuthorTime(app, domain, startedAtMs)
    const simState = /** @type {VmState | undefined} */ (sim.states?.[topic]), ran = /** @type {VmRunRecord | undefined} */ (sim.outcomes?.[0]?.result)
    const allAccepted = Array.isArray(sim.outcomes) && sim.outcomes.length > 0 && sim.outcomes.every(o => o.outcome === 'accepted')
    const modified = ephemeral !== 'always' && allAccepted && isMachineRunModifying(simState, ran, before, { session })
    if (ephemeral === 'always' || !modified) {
      if (!allAccepted) {
        const reason = sim.outcomes?.find(o => o.outcome !== 'accepted' && o.reason !== 'ATOMIC_FACT_ROLLED_BACK' && o.reason !== 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE')?.reason
          ?? sim.outcomes?.find(o => o.outcome !== 'accepted')?.reason
          ?? 'vm:refused'
        return { operationId: id, result: null, code: reason, ephemeral: true, modified: false }
      }
      return { operationId: id, result: ran?.result ?? null, ephemeral: true, modified: false }
    }
  }

  if (attest === 'deferred' && typeof app.submit === 'function') {
    const op = await submitOperation(app, { domain, operationId: id, authorTimeMs: submitAtMs, attest: 'deferred', updates })
    if (!wait) return { operationId: id, operation: op, queued: true, ephemeral: false, modified: true }
    // A deferred intent folds here once the service has it back; that fold, not finality, answers.
    await observeOperation(op, 'caughtUp', () => app.caughtUp())
    const done = await observeOperation(op)
    const found = await observeOperation(op, 'readback', () => machineResult(app, { name, operationId: id }))
    if (found !== null) return { operationId: id, result: found.result, ephemeral: false, modified: true }
    return { operationId: id, result: null, code: done.rejectionCode ?? 'vm:not_settled', ephemeral: false, modified: false }
  }

  const identity = { operationId: id }
  const written = await observeOperation(identity, 'submit', () => app.session.authorCommand({
    domain, topic, command: 'run', commandId: id, authorTimeMs: submitAtMs, attest,
    input: runInput,
  }))
  if (!wait) return { operationId: id, factId: written.factId, queued: true, ephemeral: false, modified: true }
  await observeOperation(identity, 'caughtUp', () => app.caughtUp())
  // The sync may have found the run late: it is written again now, before its result is read
  if (app.session.requeuePending?.(written.factId)) await observeOperation(identity, 'caughtUp', () => app.session.requeueQuotaWrites())
  const found = await observeOperation(identity, 'readback', () => machineResult(app, { name, operationId: id }))
  if (found !== null) return { operationId: id, result: found.result, ephemeral: false, modified: true }
  return { operationId: id, result: null, code: written.provisionalOutcome?.reason ?? 'vm:not_settled', ephemeral: false, modified: false }
}

/**
 * A recent command's settled result on the shared machine `name`, or null (refused, or no longer kept).
 * @param {TopicReader} app
 */
export async function machineResult(app, /** @type {{ name: string, operationId: string }} */ { name, operationId }) {
  return /** @type {VmKeptRun | null} */ (await app.query(machineTopic(name), { query: 'result', operationId }))
}
