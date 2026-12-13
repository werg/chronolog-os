//! Shared machines: a Linux machine that belongs to the log, as the `vm/<name>` topic
//! (`machine-host/vm-topic.mjs`). It sleeps as state and wakes only for a command, which every
//! replica folds: from the submitter's attestation when it trusts the submitter, or by running it.
//!
//!   const m = await createMachine(app, { name: 'build' })                    // Linux booted in a derivation
//!   const r = await runOnMachine(app, { name: 'build', cmd: 'make test' })   // { operationId, result }
//!
//! Linux runs only in these derivations: the image itself is made by one (`boot`), from the kernel
//! and initrd in the content store.
//!
//! A command runs on the machine's image as the signer's own account and reads and writes the
//! shared drive; `session` continues a computation in memory (see `vm-topic.mjs`). Who a device
//! believes, and whether it attests what it runs for others, is its session's derive policy
//! (`LogApplicationSession.open({ derive })`).

import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  MACHINE_BUILTIN_ID, MACHINE_DESCRIPTOR_FORMAT, MACHINE_PAGE_SIZE, MACHINE_PROFILE, putMachineDescriptor,
  seedStandardModules, seedStandardPackages,
} from '@chronolog/materializer'
import { MerklePageFile, putPackageDag } from '@chronolog/records'
import { encodeBootBundle, linuxBootArtifacts } from '../../riscv-core/ts/boot.mjs'
import { REACTOR_WASM_PATH } from '../../riscv-core/ts/reactor.mjs'
import { FIRST_UID, normalizeAnonymousNamesConfig, normalizeOwnersConfig } from '../../wasm-os/src/accounts.mjs'
import { submitAuthorTime } from '../../wasm-os/src/author-time.mjs'

const HOST_DIR = resolve(import.meta.dirname, 'machine-host')
const ACCOUNTS_PATH = resolve(import.meta.dirname, '../../wasm-os/src/accounts.mjs')
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const MACHINE_RAM_BYTES = 1 << 30
const MACHINE_FUEL = 1_000_000_000

/** The topic of the shared machine `name`. */
export function machineTopic(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error(`VM_NAME_INVALID:${name}`)
  return `vm/${name}`
}

/**
 * The boot bundle of the Linux this checkout builds (`artifacts/linux`, `npm run build:linux:*` and
 * `build:alpine:*`): firmware, kernel, initrd and arguments, as the `boot` command takes them.
 * Returns `{ bytes, profile }`.
 */
export function linuxBootBundle({ arch = 'riscv64', linuxDir = undefined, initrdFile = null, bootargs = null } = {}) {
  const a = linuxBootArtifacts({ arch, linuxDir, initrdFile })
  const bytes = encodeBootBundle({
    fwJump: a.fwPath ? new Uint8Array(readFileSync(a.fwPath)) : new Uint8Array(0),
    kernelImage: new Uint8Array(readFileSync(a.imgPath)),
    initrd: new Uint8Array(readFileSync(a.initrdPath)),
    bootargs: bootargs ?? a.bootargs,
  })
  return { bytes, profile: a.profileId }
}

/** A boot bundle as the page file `boot` reads (`cas:sha256-` reference). */
export async function putBootBundle(cas, bytes) {
  const file = new MerklePageFile({ dbRoot: null, cas, partition: 'public', pageSize: MACHINE_PAGE_SIZE, onMissingCas: h => { throw new Error(`VM_BOOT_BUNDLE_MISSING:${h}`) } })
  file.writeFrom(0, bytes)
  return `cas:sha256-${file.commit()}`
}

const installed = new WeakMap()

/**
 * Put the machine host in `cas`: the canonical emulator, the device host package and the
 * descriptor that names them (`chronolog-machine-descriptor/v1`), and the `vm/<name>` topic's
 * program. Returns refs: `descriptor`; the topic program's `module` and `imports`; and what the
 * descriptor names, `emulator` (a bare hash, as `chronolog:machine` grants it), `host` and `hostImports`.
 */
export function installMachineHost(cas) {
  let done = installed.get(cas)
  if (done === undefined) {
    done = (async () => {
      const files = Object.fromEntries(readdirSync(HOST_DIR).filter(n => n.endsWith('.mjs') && n !== 'vm-topic.mjs').map(n => [n, readFileSync(resolve(HOST_DIR, n), 'utf8')]))
      const [emulator, host, hostImports, topic, imports] = await Promise.all([
        cas.put(new Uint8Array(readFileSync(REACTOR_WASM_PATH)), [], 'public'),
        putPackageDag(cas, { name: 'chronolog/machine-host', version: '1.0.0', runtime: 'esm-quickjs', files, exports: { '.': 'entry.mjs' }, builtins: ['chronolog:machine', 'chronolog:crypto', 'chronolog:cas'] }, 'public'),
        seedStandardPackages(cas),
        putPackageDag(cas, {
          name: 'chronolog-os/vm-topic',
          version: '1.0.0',
          runtime: 'esm-quickjs',
          files: { 'index.mjs': readFileSync(resolve(HOST_DIR, 'vm-topic.mjs'), 'utf8'), 'accounts.mjs': readFileSync(ACCOUNTS_PATH, 'utf8') },
          exports: { '.': 'index.mjs' },
          builtins: ['chronolog:derive', 'chronolog:crypto'],
        }, 'public'),
        seedStandardModules(cas),
      ])
      const descriptor = await putMachineDescriptor(cas, {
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

/** The `vm/<name>` topic's state as a binding starts it: `machine` (`chronolog-machine/v1`) is the image; null until `boot` makes one. */
export function vmTopicState(machine, { drive = 'vfs' } = {}) {
  if (machine !== null && machine?.format !== 'chronolog-machine/v1') throw new Error('VM_MACHINE_INVALID')
  return { format: 'chronolog-vm/v2', drive, image: machine, accounts: {}, nextUid: FIRST_UID, sessions: {}, commands: 0, results: [], driveOutput: null, staged: null }
}

/**
 * The `vm/<name>` binding's config: the machine host `descriptor`; `owners`, who alone may write
 * (`[{ account } | { key }]`: a signer's account, `tx.account`, or its key as hex; null for anyone
 * who may write the topic); `claimedAccounts`, so that a Linux user is only ever taken with the
 * `account` command (a `run` by a signer without one is refused), never made by a run; or
 * `accountsFrom` (`vm/<other>` in the same domain), whose users this machine has instead of its own.
 */
export function vmTopicConfig(descriptor, { owners = null, claimedAccounts = false, anonymousNames = 'generated', accountsFrom = null } = {}) {
  if (accountsFrom !== null && (claimedAccounts || typeof accountsFrom !== 'string' || !accountsFrom.startsWith('vm/') || !NAME_RE.test(accountsFrom.slice(3)))) throw new Error('VM_ACCOUNTS_FROM_INVALID')
  const normalizedOwners = normalizeOwnersConfig(owners, 'VM_OWNERS_INVALID')
  const anonMode = normalizeAnonymousNamesConfig(anonymousNames, 'VM_ANONYMOUS_NAMES_INVALID')
  return {
    derive: { descriptors: [descriptor] },
    ...(normalizedOwners !== null ? { owners: normalizedOwners } : {}),
    ...(claimedAccounts ? { accounts: 'claimed' } : {}),
    ...(anonMode !== 'generated' ? { anonymousNames: anonMode } : {}),
    ...(accountsFrom !== null ? { accountsFrom } : {}),
  }
}

/**
 * Bind the shared machine `name` and make its image: the topic lives in the drive's domain
 * (`domain`, `drive`), so a command and its drive writes are one atomic fact; then a `boot` command
 * (an administrator's) boots `boot` (`linuxBootBundle()` by default) in a derivation this device
 * runs and attests. The binding declares what it names (descriptor, emulator, host), and the boot's
 * fact its bundle. `owners` gates every command (`vmTopicConfig`).
 */
export async function createMachine(app, { name, boot = null, ramSize = 256 * 1024 * 1024, domain = 'os', drive = 'vfs', owners = null, claimedAccounts = false, anonymousNames = 'generated', accountsFrom = null }) {
  const topic = machineTopic(name)
  const { descriptor, module, imports } = await installMachineHost(app.cas)
  const bound = await app.session.bindTopic({
    domain, topic, module, imports,
    config: vmTopicConfig(descriptor, { owners, claimedAccounts, anonymousNames, accountsFrom }),
    initialState: vmTopicState(null, { drive }),
  })
  if (!bound.ok) throw new Error(`VM_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  await bootMachine(app, { name, boot, ramSize })
  return { topic, state: await app.query(topic, null) }
}

/**
 * Make (or remake) the shared machine `name`'s image by booting `boot` (`{ bytes, profile }`, as
 * `linuxBootBundle` gives it) in a derivation. Every session ends. An administrator's.
 *
 * A boot can take a minute or more, longer than the settlement window, so the boot's intent is
 * queued at once (`attest: 'deferred'`) and the boot runs when this device folds it, its
 * execution claim recorded as its own fact authored when the run ends. Run before signing, the
 * fact would carry an author time a whole boot old and its signers would refuse it as late.
 */
export async function bootMachine(app, { name, boot = null, ramSize = 256 * 1024 * 1024, maxCycles = null }) {
  const topic = machineTopic(name)
  const { bytes, profile } = boot ?? linuxBootBundle()
  const bundle = await putBootBundle(app.cas, bytes)
  const op = await app.submit({
    updates: [{ topic, command: 'boot', input: { bundle, ramSize, profile, ...(maxCycles !== null ? { maxCycles } : {}) } }],
    content: [bundle.slice('cas:sha256-'.length)],
    attest: 'deferred',
  })
  // The intent goes out with this sync, and this device folds (runs) the boot when it comes back
  await app.sync()
  const done = await op.materialized()
  if (done.outcome !== 'accepted') throw new Error(`VM_BOOT_FAILED:${done.rejectionCode ?? 'refused'}`)
}

/**
 * Take the Linux user `user` on the shared machine `name` for this device's signer (its account,
 * else its key): the same user on every device of that account. Returns `{ user, uid }`, or throws
 * `VM_ACCOUNT_REFUSED:<code>` (`vm:name_taken`, `vm:already_has_account`, `vm:invalid_name`...).
 */
export async function claimMachineAccount(app, { name, user, domain = 'os' }) {
  const topic = machineTopic(name)
  const written = await app.session.authorCommand({ domain, topic, command: 'account', input: { name: user } })
  if (written.provisionalOutcome?.status !== 'accepted') throw new Error(`VM_ACCOUNT_REFUSED:${written.provisionalOutcome?.reason ?? 'refused'}`)
  await app.sync()
  return Object.values((await app.query(topic, null)).accounts).find(a => a.user === user)
}

/**
 * Return `true` iff a simulated `vm/<name>` run mutated VFS, staged SQL/source writes, a stateful
 * VM session, or accounts.
 */
export function isMachineRunModifying(simState, beforeState = null, { session = null } = {}) {
  if (session !== null) return true
  if (!simState || typeof simState !== 'object') return false
  if (Array.isArray(simState.driveOutput?.commands) && simState.driveOutput.commands.length > 0) return true
  if (simState.staged?.topics && typeof simState.staged.topics === 'object' && Object.keys(simState.staged.topics).length > 0) return true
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
 * Run a command on the shared machine `name` as this device's member.
 *
 * Interactive & shared-VM options:
 * - `attest`:
 *   - `'deferred'` (default): **shared-VM fast path** — enqueue the signed command intent to the sequencer
 *     immediately (~1–2 ms) without waiting for this machine to finish running Linux! Avoids
 *     head-of-line lag contention and stale read-sets when multiple people share a VM. Once
 *     sequenced, the fastest executor (or this peer's background sync) folds it once in authored
 *     order (provisionally; nothing waits for finality) and publishes the execution claim via `publishAttestations()`,
 *     as its own fact authored when the run ends. A command of any length is never refused as late.
 *   - `true`: execute locally before signing and attach the execution claim inline. The fact keeps
 *     the author time from before the run, so use it only for commands far shorter than the
 *     settlement window.
 *   - `false`: submit without attesting (still runs before signing; same caveat).
 * - `wait`: when `false` (paired with `attest: 'deferred'`), returns `{ operationId, operation, queued: true }`
 *   immediately without waiting for VM execution.
 * - `ephemeral`: `'never'` (default for heavy RV64 VMs), `'auto'` (simulate first and skip log
 *   write when proven non-modifying), or `'always'`.
 */
export async function runOnMachine(app, { name, cmd = null, argv = null, stdin = null, cwd = null, env = null, timeoutMs = null, accountName = null, session = null, requires = null, maxCycles = null, writes = [], domain = 'os', drive = 'vfs', operationId = null, authorTimeMs = null, attest = 'deferred', wait = true, ephemeral = 'never' }) {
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
  const updates = [
    { topic, command: 'run', input: runInput },
    ...[drive, ...writes].map(t => ({ topic: t, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } })),
  ]

  if (ephemeral === 'always' || (ephemeral === 'auto' && wait !== false && session === null && typeof app.simulate === 'function')) {
    const before = ephemeral === 'always' ? null : await app.query(topic, { query: 'accountCount' }).catch(() => null)
    const sim = await app.simulate({ updates, operationId: id, authorTimeMs: startedAtMs })
    // A long simulation leaves its author time stale: submit at a fresh one then (and run again)
    if (authorTimeMs === null) submitAtMs = submitAuthorTime(app, domain, startedAtMs)
    const simState = sim.states?.[topic]
    const allAccepted = Array.isArray(sim.outcomes) && sim.outcomes.length > 0 && sim.outcomes.every(o => o.outcome === 'accepted')
    const modified = ephemeral !== 'always' && allAccepted && isMachineRunModifying(simState, before, { session })
    if (ephemeral === 'always' || !modified) {
      if (!allAccepted) {
        const reason = sim.outcomes?.find(o => o.outcome !== 'accepted' && o.reason !== 'ATOMIC_FACT_ROLLED_BACK' && o.reason !== 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE')?.reason
          ?? sim.outcomes?.find(o => o.outcome !== 'accepted')?.reason
          ?? 'vm:refused'
        return { operationId: id, result: null, code: reason, ephemeral: true, modified: false }
      }
      const last = Array.isArray(simState?.results) ? simState.results[simState.results.length - 1] : null
      return { operationId: id, result: last?.result ?? null, ephemeral: true, modified: false }
    }
  }

  if (attest === 'deferred' && typeof app.submit === 'function') {
    const op = await app.submit({ domain, operationId: id, authorTimeMs: submitAtMs, attest: 'deferred', updates })
    if (!wait) return { operationId: id, operation: op, queued: true, ephemeral: false, modified: true }
    // A deferred intent folds here once the service has it back; that fold, not finality, answers.
    await app.sync()
    const done = await op.materialized()
    const found = await machineResult(app, { name, operationId: id })
    if (found !== null) return { operationId: id, result: found.result, ephemeral: false, modified: true }
    return { operationId: id, result: null, code: done.rejectionCode ?? 'vm:not_settled', ephemeral: false, modified: false }
  }

  const written = await app.session.authorCommand({
    domain, topic, command: 'run', commandId: id, authorTimeMs: submitAtMs, attest,
    input: runInput,
    more: [drive, ...writes].map(t => ({ topic: t, command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } })),
  })
  if (!wait) return { operationId: id, factId: written.factId, queued: true, ephemeral: false, modified: true }
  await app.sync()
  const found = await machineResult(app, { name, operationId: id })
  if (found !== null) return { operationId: id, result: found.result, ephemeral: false, modified: true }
  return { operationId: id, result: null, code: written.provisionalOutcome?.reason ?? 'vm:not_settled', ephemeral: false, modified: false }
}

/** A recent command's settled result on the shared machine `name`, or null (refused, or no longer kept). */
export async function machineResult(app, { name, operationId }) {
  return app.query(machineTopic(name), { query: 'result', operationId })
}

/** Query the unified `chronolog-tool/v1` contract descriptor for `vm/<name>`. */
export async function describeMachine(app, { name }) {
  return app.query(machineTopic(name), { query: 'describe' })
}
