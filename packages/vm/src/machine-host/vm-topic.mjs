//! The `vm/<name>` topic: a shared machine as a durable reducer. It sleeps as state and wakes only
//! for a command: `run` asks `chronolog:derive` for the command's output, which a replica takes from
//! an eligible claim still valid for its drive or computes itself, and the same fact's `vfs` part
//! (`applyFrom`) applies the drive writes the command made.
//!
//! What is kept on the log is the invocation, not the conditions one run happened to meet. A
//! command depends on as little as it can:
//! - By default it runs on the machine's image (a booted machine), not on what an earlier command
//!   left in memory. Its claim then depends only on the files and directories it read
//!   on the drive. Commands that read different things never conflict, and a stale read means the
//!   command is run again, never that it fails.
//! - A command that continues a computation names a session: it runs on that session's machine
//!   and leaves the machine after it there. Only commands in the same session depend on each
//!   other's memory. `requires.step` makes the session's position a precondition the author states
//!   (the command is refused if another got there first). For preconditions on the drive, add a
//!   `vfs` `checkReadSet` part to the same fact.
//!
//! One machine, many people: everyone who writes runs as their own Linux user, the same one on every
//! device and in every run. The topic keeps the users (`accounts`: principal -> `{ user, uid }`, in
//! log order, uids from `FIRST_UID`), and every run's machine has exactly these users (a command
//! depends only on those it looks up: the one it runs as, a home's owner, `ls -l`); a home is
//! `/home/<user>` on the drive, so it outlives the run and is the same in every session. A signer's
//! principal is its account (`tx.account`: a member's devices and a signed-in guest share it), else
//! its key (`signerPrincipal`).
//!
//! The binding's initial state (`vmTopicState` in `machines.mjs`) holds the image every command
//! starts from (a `chronolog-machine/v1` state) and the drive's topic.
//!
//! Commands:
//! - `account { name }`: take the Linux user `name` for the signer (runs nothing). Refused when the
//!   signer has one (`vm:already_has_account`), the name is not a login name or is the system's
//!   (`vm:invalid_name`), or someone has it (`vm:name_taken`).
//! - `run { command, session?, requires?: { step }, maxCycles?, writes? }`: one command
//!   (`{ cmd | argv, stdin? (base64), cwd?, env?, timeoutMs?, name? }`; nothing else), as the signer's
//!   user. A signer without one gets one first, named after `name` (`name2`, `name3`... when taken),
//!   unless the binding says users are claimed (`vm:no_account`). A command past its cycle budget
//!   is rejected and changes nothing. The topic keeps the last `RESULTS_KEPT` results, a shared
//!   transcript: who ran what, when, and what it printed; one is readable by its request's id
//!   (`query { query: 'result', operationId }`: the fact's `commandId`).
//!   Inside, the command reads the log as its fact sees it (`chronolog query`, `chronolog sql`:
//!   see `log-port.mjs`); what it read is part of its claim. It writes the drive, and the SQL
//!   topics it may (`writes: ['db', 'db/<name>']`): their writes are staged here (`staged`) and the
//!   run returns the topics it wrote as derived applies (the drive when it wrote files, each
//!   staged topic), which the fold applies right after it, so the command and all its writes are
//!   one atomic write with one signed part (a part the caller signs, `<t> applyFrom vm/<name>`,
//!   takes its topic's place; `applyDrive: false` leaves the drive). A write to a topic it may not
//!   write rejects it (`vm:undeclared_write`). A run that makes no user, keeps no
//!   session and stages nothing keeps the state as it was, so runs on one machine go on at once; `driveOutput` and `staged` are written only by a command that
//!   stages something, and their `opId` names its write.
//! - `boot { bundle, ramSize?, profile?, maxCycles? }`: make the image by booting Linux in a derivation
//!   (`bundle`: a `cas:sha256-` page file of firmware, kernel, initrd and arguments; see the machine
//!   host's `bootImage`). The image is replaced and every session ends. An administrator's
//!   (`vm:admin_only`). A machine bound with no image (`image: null`) runs nothing until it boots
//!   (`vm:no_image`).
//! - `promote { session }`: the session's machine becomes the image (say, after installing packages).
//!   An administrator's (`vm:admin_only`): it changes the machine everyone starts from.
//! - `image { machine }`: replace the image (an administrator's).
//! - `end { session }`: drop a session (its owner's, or an administrator's).
//!
//! A session is its creator's (`owner`: their principal): only they run in it (`vm:not_your_session`),
//! so a session named after a person is their own machine on the shared computer, needing no
//! binding of its own. Administrators are the log's (`ctx.can('administrator', author)`).
//!
//! Binding config (`vmTopicConfig`): `derive.descriptors` (the machine host); optionally `owners`,
//! who may write at all (`[{ account } | { key }]`: a signer's account, or its key as lowercase hex;
//! anyone else is refused, `vm:not_owner`; without it, anyone who may write the topic may run,
//! replace the image and end sessions); `accounts: 'claimed'`, so that only `account` makes a
//! user (`run` never does); or `accountsFrom: 'vm/<other>'`, a machine of the same domain whose users
//! this one has (it keeps none: `account` is refused, `vm:accounts_elsewhere`, and a signer without
//! a user there is refused, `vm:no_account`), so every machine of a log agrees who uid 1001 is.

import { derive } from 'chronolog:derive'
import { sha256 } from 'chronolog:crypto'
import {
  claimAccount,
  FIRST_UID,
  RESULTS_KEPT,
  runsKept,
  SYSTEM_NAMES,
  writesOf,
  guestPrincipal as resolveGuestPrincipal,
  isAdmin,
  mayWrite,
  resolveAccountForRun,
  signerPrincipal as resolveSignerPrincipal,
} from './accounts.mjs'
/** @import { DriveOutput, OsAccount, OsAccounts, OsContext, OsOwner, OsTx, StagedWrites } from '../../../wasm-os/src/shapes.mjs' */
/** @import { MachineOutput, MachineState } from './entry.mjs' */
/** @import { CommandResult, MachineCommand } from './run.mjs' */

/** @typedef {{ machine: MachineState, step: number, owner?: string }} VmSession `owner`: its creator's principal */
/**
 * A `vm/<name>` topic's state.
 * @typedef {object} VmState
 * @property {string} format `VM_TOPIC_FORMAT`
 * @property {string} drive the drive's topic
 * @property {MachineState | null} image what every command starts from
 * @property {OsAccounts} accounts
 * @property {number} nextUid
 * @property {Record<string, VmSession>} sessions
 * @property {DriveOutput | null} driveOutput
 * @property {StagedWrites | null} staged
 */
/**
 * The binding's config (`vmTopicConfig`).
 * @typedef {object} VmConfig
 * @property {{ descriptors?: readonly string[] }} [derive]
 * @property {number} [results]
 * @property {readonly OsOwner[]} [owners]
 * @property {'claimed'} [accounts]
 * @property {'generated' | 'allow'} [anonymousNames]
 * @property {string} [accountsFrom]
 */
/**
 * A command's record, the `result` the topic keeps of its last runs and boots.
 * @typedef {object} VmRunRecord
 * @property {string} opId
 * @property {string | null} session
 * @property {string} principal
 * @property {string} user
 * @property {{ argv?: string[], cmd?: string, cwd?: string, boot?: string }} command
 * @property {CommandResult} result
 * @property {number} cycles
 */
/** @typedef {VmRunRecord & { factId: string, operationId: string, timeMs: number }} VmKeptRun a record with its write's ids */
/** @typedef {OsTx<Record<string, unknown>> & { account?: string, intent?: unknown }} VmTx */
/** @typedef {OsContext<VmConfig>} VmContext */

/** The principal a Linux user records for an id: the id when Linux can store it, else its hash. */
export function guestPrincipal(/** @type {unknown} */ id) {
  return resolveGuestPrincipal(id, sha256)
}

export const VM_TOPIC_FORMAT = 'chronolog-vm/v2'
export { FIRST_UID, RESULTS_KEPT }
const DEFAULT_MAX_CYCLES = 20_000_000_000
const SESSION_RE = /^[A-Za-z0-9_.-]{1,64}$/u
const WRITE_TOPIC_RE = /^(?:db|source)(\/[A-Za-z0-9_.-]+)?$/u
const COMMAND_FIELDS = new Set(['cmd', 'argv', 'stdin', 'cwd', 'env', 'timeoutMs', 'name'])
/**
 * @param {unknown} v
 * @returns {v is Record<string, string>}
 */
const isStringMap = v => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string')

/** The principal of the Linux user a fact's signer runs as (see the module doc). */
export function signerPrincipal(/** @type {VmTx} */ tx) {
  return resolveSignerPrincipal(tx, sha256)
}

/**
 * The command as the machine runs it: only the fields a member may choose.
 * @param {unknown} raw
 * @returns {MachineCommand | null}
 */
function commandOf(raw) {
  if (!raw || typeof raw !== 'object' || Object.keys(raw).some(k => !COMMAND_FIELDS.has(k))) return null
  const c = /** @type {Record<string, unknown>} */ (raw)
  const argv = Array.isArray(c.argv) && c.argv.length > 0 && c.argv.every(a => typeof a === 'string') ? c.argv : null
  if (argv === null && typeof c.cmd !== 'string') return null
  for (const [k, ok] of /** @type {[string, boolean][]} */ ([['stdin', typeof c.stdin === 'string'], ['cwd', typeof c.cwd === 'string'], ['env', isStringMap(c.env)], ['timeoutMs', Number.isSafeInteger(c.timeoutMs) && /** @type {number} */ (c.timeoutMs) > 0], ['name', typeof c.name === 'string']])) {
    if (c[k] !== undefined && !ok) return null
  }
  // each field was checked above
  return /** @type {MachineCommand} */ ({
    ...(argv !== null ? { argv } : { cmd: c.cmd }),
    ...(c.stdin !== undefined ? { stdin: c.stdin } : {}),
    ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
    ...(c.env !== undefined ? { env: c.env } : {}),
    ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : {}),
  })
}

function descriptorOf(/** @type {VmContext} */ ctx) {
  const list = ctx.config && ctx.config.derive && ctx.config.derive.descriptors
  return Array.isArray(list) && typeof list[0] === 'string' ? list[0] : null
}

/**
 * @param {unknown} m
 * @returns {m is MachineState}
 */
const isMachine = m => !!m && typeof m === 'object' && /** @type {{ format?: unknown }} */ (m).format === 'chronolog-machine/v1'

/**
 * @param {VmState} state
 * @param {Record<string, unknown>} input
 * @param {VmTx} tx
 * @param {VmContext} ctx
 */
function run(state, input, tx, ctx) {
  const fn = descriptorOf(ctx)
  if (fn === null) return { ok: false, code: 'vm:no_descriptor' }
  if (!isMachine(state.image)) return { ok: false, code: 'vm:no_image' }
  const command = commandOf(input.command)
  if (command === null) return { ok: false, code: 'vm:invalid_command' }
  const writes = writesOf(input.writes, (/** @type {string} */ t) => WRITE_TOPIC_RE.test(t))
  if (writes === null) return { ok: false, code: 'vm:invalid_writes' }
  const session = /** @type {string | null} checked on the next line */ (input.session ?? null)
  if (session !== null && !(typeof session === 'string' && SESSION_RE.test(session))) return { ok: false, code: 'vm:invalid_session' }
  const current = session === null ? null : (state.sessions[session] ?? null)
  const requires = /** @type {{ step?: unknown }} */ (input.requires && typeof input.requires === 'object' ? input.requires : {})
  if (requires.step !== undefined) {
    if (session === null) return { ok: false, code: 'vm:invalid_requires' }
    if (requires.step !== (current?.step ?? 0)) return { ok: false, code: 'vm:precondition_failed' }
  }
  const principal = signerPrincipal(tx)
  if (current !== null && current.owner !== undefined && current.owner !== principal) return { ok: false, code: 'vm:not_your_session' }
  const shared = sharedAccounts(ctx)
  const resolved = resolveAccountForRun(state, tx, ctx, /** @type {MachineCommand} */ (input.command).name, { systemNames: SYSTEM_NAMES, codePrefix: 'vm', sha256, shared })
  if (!resolved.ok) return { ok: false, code: resolved.code }
  // `ok` sets all three
  const { accounts, nextUid, account } = /** @type {{ accounts: OsAccounts, nextUid: number, account: OsAccount }} */ (resolved)
  const asked = /** @type {number} */ (input.maxCycles)
  const maxCycles = Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, DEFAULT_MAX_CYCLES) : DEFAULT_MAX_CYCLES
  const out = /** @type {MachineOutput} */ (derive({
    fn,
    inputs: {
      machine: current?.machine ?? state.image,
      command: { ...command, account: { principal, ...account } },
      timeMs: tx.authorTimestampMs, author: tx.author, opId: tx.opId, maxCycles, keep: session !== null,
      ...(writes.length > 0 ? { writes } : {}),
    },
    // What the run may read: a claim names what it did read, so a new user (or a drive write) it
    // never looked at leaves the claim valid
    context: { drive: ctx.topic(state.drive), users: usersOf(accounts) },
  }))
  if (out.rejected !== undefined) return { ok: false, code: `vm:${out.rejected}` }
  const staged = out.writes ?? {}
  const undeclared = Object.keys(staged).find(t => !writes.includes(t))
  if (undeclared !== undefined) return { ok: false, code: 'vm:undeclared_write', detail: undeclared }
  const sessions = session === null ? state.sessions : { ...state.sessions, [session]: { machine: /** @type {MachineState} kept for a session */ (out.machine), step: (current?.step ?? 0) + 1, owner: current?.owner ?? principal } }
  const ran = { ...(command.argv !== undefined ? { argv: command.argv } : { cmd: command.cmd }), ...(command.cwd !== undefined ? { cwd: command.cwd } : {}) }
  const driveCommands = Array.isArray(out.commands) ? out.commands : []
  const stagedTopics = Object.keys(staged).filter(t => Array.isArray(staged[t]) && staged[t].length > 0).sort()
  // Written only when it stages something, or a part the caller signs (`<t> applyFrom vm/<name>`)
  // reads it: `opId` tells this fact's from an earlier one's
  const signed = signedApplies(tx)
  const stagesDrive = driveCommands.length > 0 || signed.has(state.drive)
  const stagesTopics = Object.keys(staged).length > 0 || [...signed].some(t => t !== state.drive)
  const changes = sessions !== state.sessions || (shared === null && (accounts !== state.accounts || nextUid !== state.nextUid)) ||
    stagesDrive || stagesTopics
  return {
    ok: true,
    ...(changes ? { state: {
      ...state,
      ...(shared === null ? { accounts, nextUid } : {}),
      sessions,
      ...(stagesDrive ? { driveOutput: { opId: tx.opId, commands: driveCommands } } : {}),
      ...(stagesTopics ? { staged: { opId: tx.opId, topics: staged } } : {}),
    } } : { keep: true }),
    result: { opId: tx.opId, session, principal, user: account.user, command: ran, result: out.result, cycles: out.cycles },
    ...appliesOf(tx, [...(input.applyDrive !== false && driveCommands.length > 0 ? [state.drive] : []), ...stagedTopics]),
  }
}

/** The topics the fact applies from this one in a signed part after it. */
function signedApplies(/** @type {VmTx} */ tx) {
  const self = tx.updates?.[tx.updateIndex]?.topic
  return new Set((tx.updates ?? []).slice(tx.updateIndex + 1)
    .filter(u => u?.input?.command === 'applyFrom' && u.input.arguments?.topic === self).map(u => u.topic))
}

/**
 * Derived applies (Chronolog docs/PARALLEL_FOLDS.md): the topics the fold runs `applyFrom` this
 * topic on right after the part, less those the fact applies from it in a signed part after it.
 * @param {VmTx} tx
 * @param {string[]} topics
 */
function appliesOf(tx, topics) {
  const self = tx.updates?.[tx.updateIndex]?.topic
  const signed = signedApplies(tx)
  const applies = topics.filter(t => t !== self && !signed.has(t))
  return applies.length > 0 ? { applies } : {}
}

const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/
const BOOT_MAX_CYCLES = 200_000_000_000

/**
 * Make the image by booting `input.bundle` in a derivation (see the module doc).
 * @param {VmState} state
 * @param {Record<string, unknown>} input
 * @param {VmTx} tx
 * @param {VmContext} ctx
 */
function boot(state, input, tx, ctx) {
  const fn = descriptorOf(ctx)
  if (fn === null) return { ok: false, code: 'vm:no_descriptor' }
  if (typeof input.bundle !== 'string' || !CAS_REF_RE.test(input.bundle)) return { ok: false, code: 'vm:invalid_boot' }
  const ramSize = /** @type {number} checked below */ (input.ramSize ?? 256 * 1024 * 1024)
  const profile = /** @type {number} checked below */ (input.profile ?? 1)
  if (!Number.isSafeInteger(ramSize) || ramSize <= 0 || ramSize % 65536 !== 0 || ![1, 2, 3].includes(profile)) return { ok: false, code: 'vm:invalid_boot' }
  const asked = /** @type {number} */ (input.maxCycles)
  const maxCycles = Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, BOOT_MAX_CYCLES) : BOOT_MAX_CYCLES
  const out = /** @type {MachineOutput} */ (derive({
    fn,
    inputs: { boot: { bundle: input.bundle, ramSize, profile }, timeMs: tx.authorTimestampMs, author: tx.author, opId: tx.opId, maxCycles },
    context: { drive: ctx.topic(state.drive), users: [] },
  }))
  if (out.rejected !== undefined) return { ok: false, code: `vm:${out.rejected}`, detail: String(out.console ?? '').slice(-400) }
  const driveCommands = Array.isArray(out.commands) ? out.commands : []
  return {
    ok: true,
    state: {
      ...state,
      image: out.machine,
      sessions: {},
      ...(driveCommands.length > 0 ? { driveOutput: { opId: tx.opId, commands: driveCommands } } : {}),
    },
    result: { opId: tx.opId, session: null, principal: signerPrincipal(tx), user: 'root', command: { boot: input.bundle }, result: out.result, cycles: out.cycles },
  }
}

/** The users of the machine `config.accountsFrom` names (`{ accounts, nextUid }`), or null when this one keeps its own. */
function sharedAccounts(/** @type {VmContext} */ ctx) {
  const from = ctx.config?.accountsFrom
  if (from === undefined) return null
  const other = /** @type {VmState | undefined} */ (typeof from === 'string' ? ctx.topic(from) : undefined)
  return other?.format === VM_TOPIC_FORMAT ? { accounts: other.accounts, nextUid: other.nextUid } : { accounts: {}, nextUid: FIRST_UID }
}

/** Every user, as each run's machine may look them up: `[{ principal, user, uid }]` by uid. */
function usersOf(/** @type {OsAccounts} */ accounts) {
  return Object.entries(accounts).map(([principal, a]) => ({ principal, user: a.user, uid: a.uid })).sort((a, b) => a.uid - b.uid)
}

export default {
  /**
   * @param {VmState | null | undefined} state
   * @param {VmTx} tx
   * @param {VmContext} ctx
   */
  reduce(state, tx, ctx) {
    const input = tx.payload && typeof tx.payload === 'object' ? tx.payload : {}
    const action = typeof tx.intent === 'string' ? tx.intent : input.action
    if (!mayWrite(tx, ctx)) return { ok: false, code: 'vm:not_owner' }
    if (state?.format !== VM_TOPIC_FORMAT) return { ok: false, code: 'vm:not_initialized' }
    if (action === 'run') return run(state, input, tx, ctx)
    if (action === 'boot') {
      if (!isAdmin(tx, ctx)) return { ok: false, code: 'vm:admin_only' }
      return boot(state, input, tx, ctx)
    }
    if (action === 'account') {
      if (ctx.config?.accountsFrom !== undefined) return { ok: false, code: 'vm:accounts_elsewhere' }
      const claimed = claimAccount(state, tx, ctx, input.name, { systemNames: SYSTEM_NAMES, codePrefix: 'vm', sha256 })
      if (!claimed.ok) return { ok: false, code: claimed.code }
      return { ok: true, state: { ...state, accounts: claimed.accounts, nextUid: claimed.nextUid, driveOutput: null, staged: null } }
    }
    if (action === 'image') {
      if (!isAdmin(tx, ctx)) return { ok: false, code: 'vm:admin_only' }
      if (!isMachine(input.machine)) return { ok: false, code: 'vm:invalid_machine' }
      return { ok: true, state: { ...state, image: input.machine, driveOutput: null, staged: null } }
    }
    if (action === 'promote' || action === 'end') {
      const s = typeof input.session === 'string' ? state.sessions[input.session] : undefined
      if (s === undefined) return { ok: false, code: 'vm:unknown_session' }
      if (action === 'promote' ? !isAdmin(tx, ctx) : (s.owner !== undefined && s.owner !== signerPrincipal(tx) && !isAdmin(tx, ctx))) {
        return { ok: false, code: action === 'promote' ? 'vm:admin_only' : 'vm:not_your_session' }
      }
      const { [/** @type {string} a session found above */ (input.session)]: _gone, ...rest } = state.sessions
      return { ok: true, state: { ...state, ...(action === 'promote' ? { image: s.machine } : { sessions: rest }), driveOutput: null, staged: null } }
    }
    return { ok: false, code: 'vm:unknown_command' }
  },
  /**
   * @param {VmState | null | undefined} state
   * @param {{ query?: string, operationId?: string, principal?: string } | null} q
   * @param {VmContext} ctx
   */
  query(state, q, ctx) {
    if (q && q.query === 'accountCount') return { count: Object.keys(state?.accounts ?? {}).length }
    if (q && q.query === 'result') return runsKept(ctx).find((/** @type {{ operationId: string }} */ r) => r.operationId === q.operationId) ?? null
    if (q && q.query === 'account') return state?.accounts[guestPrincipal(q.principal)] ?? null
    if (q && q.query === 'describe') {
      return {
        format: 'chronolog-tool/v1',
        kind: 'riscv-linux-vm',
        profile: 'chronolog-machine-v1',
        runtime: 'rv64gc-alpine-linux',
        drive: state?.drive ?? 'vfs',
        booted: isMachine(state?.image),
        capabilities: ['vfs', 'sql', 'source', 'elf', 'sessions'],
        supportsBranchPreview: true,
        supportsSessions: true,
      }
    }
    return state ? { ...state, results: runsKept(ctx) } : null
  },
}
