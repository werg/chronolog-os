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
//!   is rejected and changes nothing. The last `RESULTS_KEPT` results stay in the state, a shared
//!   transcript: who ran what, when, and what it printed; one is readable by its request's id
//!   (`query { query: 'result', operationId }`: the fact's `commandId`).
//!   Inside, the command reads the log as its fact sees it (`chronolog query`, `chronolog sql`:
//!   see `log-port.mjs`); what it read is part of its claim. It writes the drive, and the SQL
//!   topics it declares (`writes: ['db', 'db/<name>']`): their writes are staged here (`staged`) and
//!   the fact's `applyFrom` part on each applies them, so the command and all its writes are one
//!   atomic fact. A write to a topic it did not declare rejects it (`vm:undeclared_write`).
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

/** The principal a Linux user records for an id: the id when Linux can store it, else its hash. */
export function guestPrincipal(id) {
  const text = String(id)
  return /^[A-Za-z0-9_.-]{1,128}$/u.test(text) ? text : `sha256-${sha256(text)}`
}

export const VM_TOPIC_FORMAT = 'chronolog-vm/v2'
export const FIRST_UID = 1001
export const RESULTS_KEPT = 32
const DEFAULT_MAX_CYCLES = 20_000_000_000
const SESSION_RE = /^[A-Za-z0-9_.-]{1,64}$/u
const WRITE_TOPIC_RE = /^(?:db|source)(\/[A-Za-z0-9_.-]+)?$/u
const MAX_WRITES = 16
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/u
/** Names the image's own accounts and groups hold (Alpine's, and execd's shared group). */
const SYSTEM_NAMES = new Set(['root', 'bin', 'daemon', 'adm', 'lp', 'sync', 'shutdown', 'halt', 'mail', 'news', 'uucp', 'operator', 'man', 'postmaster', 'cron', 'ftp', 'sshd', 'at', 'squid', 'xfs', 'games', 'cyrus', 'vpopmail', 'ntp', 'smmsp', 'guest', 'nobody', 'chronolog', 'messagebus', 'polkitd', 'www-data', 'nginx', 'postgres', 'redis', 'git'])

const COMMAND_FIELDS = new Set(['cmd', 'argv', 'stdin', 'cwd', 'env', 'timeoutMs', 'name'])
const isStringMap = v => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string')

/** The principal of the Linux user a fact's signer runs as (see the module doc). */
export function signerPrincipal(tx) {
  return guestPrincipal(typeof tx.account === 'string' && tx.account !== '' ? tx.account : tx.author)
}

/** Whether the fact's signer administers the log (a binding without a role check: everyone). */
const isAdmin = (tx, ctx) => typeof ctx?.can !== 'function' || ctx.can('administrator', tx.author) === true

/** Whether the binding lets this fact's signer write (`config.owners`; absent: everyone). */
function mayWrite(tx, ctx) {
  const owners = ctx.config?.owners
  if (owners === undefined) return true
  if (!Array.isArray(owners)) return false
  const key = String(tx.author).toLowerCase()
  return owners.some(o => !!o && typeof o === 'object' &&
    ((typeof o.account === 'string' && typeof tx.account === 'string' && o.account === tx.account) ||
     (typeof o.key === 'string' && o.key.toLowerCase() === key)))
}

const isUserName = name => typeof name === 'string' && USER_RE.test(name) && !SYSTEM_NAMES.has(name)
const userTaken = (accounts, name) => Object.values(accounts).some(a => a.user === name)

/** `accounts` with a user for `principal` named `name`, or a refusal code. */
function addAccount(state, principal, name) {
  if (state.accounts[principal] !== undefined) return 'vm:already_has_account'
  if (!isUserName(name)) return 'vm:invalid_name'
  if (userTaken(state.accounts, name)) return 'vm:name_taken'
  return { accounts: { ...state.accounts, [principal]: { user: name, uid: state.nextUid } }, nextUid: state.nextUid + 1 }
}

/** The first free user name after `suggested` (`name2`, `name3`...; `user` when it is no login name). */
function freeName(accounts, suggested) {
  const base = isUserName(suggested) ? suggested : 'user'
  if (!userTaken(accounts, base)) return base
  for (let n = 2; ; n++) {
    const suffix = String(n)
    const candidate = base.slice(0, 32 - suffix.length) + suffix
    if (!userTaken(accounts, candidate)) return candidate
  }
}

/** The command as the machine runs it: only the fields a member may choose. */
function commandOf(c) {
  if (!c || typeof c !== 'object' || Object.keys(c).some(k => !COMMAND_FIELDS.has(k))) return null
  const argv = Array.isArray(c.argv) && c.argv.length > 0 && c.argv.every(a => typeof a === 'string') ? c.argv : null
  if (argv === null && typeof c.cmd !== 'string') return null
  for (const [k, ok] of [['stdin', typeof c.stdin === 'string'], ['cwd', typeof c.cwd === 'string'], ['env', isStringMap(c.env)], ['timeoutMs', Number.isSafeInteger(c.timeoutMs) && c.timeoutMs > 0], ['name', typeof c.name === 'string']]) {
    if (c[k] !== undefined && !ok) return null
  }
  return {
    ...(argv !== null ? { argv } : { cmd: c.cmd }),
    ...(c.stdin !== undefined ? { stdin: c.stdin } : {}),
    ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
    ...(c.env !== undefined ? { env: c.env } : {}),
    ...(c.timeoutMs !== undefined ? { timeoutMs: c.timeoutMs } : {}),
  }
}

function descriptorOf(ctx) {
  const list = ctx.config && ctx.config.derive && ctx.config.derive.descriptors
  return Array.isArray(list) && typeof list[0] === 'string' ? list[0] : null
}

const isMachine = m => !!m && typeof m === 'object' && m.format === 'chronolog-machine/v1'

/** The topics a run declares it writes besides the drive (each has an `applyFrom` part in its fact), or null. */
function writesOf(w) {
  if (w === undefined) return []
  if (!Array.isArray(w) || w.length > MAX_WRITES || new Set(w).size !== w.length || !w.every(t => typeof t === 'string' && WRITE_TOPIC_RE.test(t))) return null
  return [...w].sort()
}

function run(state, input, tx, ctx) {
  const fn = descriptorOf(ctx)
  if (fn === null) return { ok: false, code: 'vm:no_descriptor' }
  if (!isMachine(state.image)) return { ok: false, code: 'vm:no_image' }
  const command = commandOf(input.command)
  if (command === null) return { ok: false, code: 'vm:invalid_command' }
  const writes = writesOf(input.writes)
  if (writes === null) return { ok: false, code: 'vm:invalid_writes' }
  const session = input.session ?? null
  if (session !== null && !(typeof session === 'string' && SESSION_RE.test(session))) return { ok: false, code: 'vm:invalid_session' }
  const current = session === null ? null : (state.sessions[session] ?? null)
  const requires = input.requires && typeof input.requires === 'object' ? input.requires : {}
  if (requires.step !== undefined) {
    if (session === null) return { ok: false, code: 'vm:invalid_requires' }
    if (requires.step !== (current?.step ?? 0)) return { ok: false, code: 'vm:precondition_failed' }
  }
  const principal = signerPrincipal(tx)
  if (current !== null && current.owner !== undefined && current.owner !== principal) return { ok: false, code: 'vm:not_your_session' }
  const shared = sharedAccounts(ctx)
  let { accounts, nextUid } = shared ?? state
  if (accounts[principal] === undefined) {
    if (shared !== null || ctx.config?.accounts === 'claimed') return { ok: false, code: 'vm:no_account' }
    const added = addAccount(state, principal, freeName(accounts, input.command.name))
    ;({ accounts, nextUid } = added)
  }
  const account = accounts[principal]
  const maxCycles = Number.isSafeInteger(input.maxCycles) && input.maxCycles > 0 ? Math.min(input.maxCycles, DEFAULT_MAX_CYCLES) : DEFAULT_MAX_CYCLES
  const out = derive({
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
  })
  if (out.rejected !== undefined) return { ok: false, code: `vm:${out.rejected}` }
  const staged = out.writes ?? {}
  const undeclared = Object.keys(staged).find(t => !writes.includes(t))
  if (undeclared !== undefined) return { ok: false, code: 'vm:undeclared_write', detail: undeclared }
  const sessions = session === null ? state.sessions : { ...state.sessions, [session]: { machine: out.machine, step: (current?.step ?? 0) + 1, owner: current?.owner ?? principal } }
  const ran = { ...(command.argv !== undefined ? { argv: command.argv } : { cmd: command.cmd }), ...(command.cwd !== undefined ? { cwd: command.cwd } : {}) }
  return {
    ok: true,
    state: {
      ...state,
      ...(shared === null ? { accounts, nextUid } : {}),
      sessions,
      commands: state.commands + 1,
      results: [...state.results, {
        operationId: tx.operationId, session, principal, user: account.user, command: ran, timeMs: tx.authorTimestampMs,
        result: out.result, cycles: out.cycles,
      }].slice(-RESULTS_KEPT),
      driveOutput: { opId: tx.opId, commands: out.commands },
      staged: { opId: tx.opId, topics: staged },
    },
  }
}

const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/
const BOOT_MAX_CYCLES = 200_000_000_000

/** Make the image by booting `input.bundle` in a derivation (see the module doc). */
function boot(state, input, tx, ctx) {
  const fn = descriptorOf(ctx)
  if (fn === null) return { ok: false, code: 'vm:no_descriptor' }
  if (typeof input.bundle !== 'string' || !CAS_REF_RE.test(input.bundle)) return { ok: false, code: 'vm:invalid_boot' }
  const ramSize = input.ramSize ?? 256 * 1024 * 1024
  const profile = input.profile ?? 1
  if (!Number.isSafeInteger(ramSize) || ramSize <= 0 || ramSize % 65536 !== 0 || ![1, 2, 3].includes(profile)) return { ok: false, code: 'vm:invalid_boot' }
  const maxCycles = Number.isSafeInteger(input.maxCycles) && input.maxCycles > 0 ? Math.min(input.maxCycles, BOOT_MAX_CYCLES) : BOOT_MAX_CYCLES
  const out = derive({
    fn,
    inputs: { boot: { bundle: input.bundle, ramSize, profile }, timeMs: tx.authorTimestampMs, author: tx.author, opId: tx.opId, maxCycles },
    context: { drive: ctx.topic(state.drive), users: [] },
  })
  if (out.rejected !== undefined) return { ok: false, code: `vm:${out.rejected}`, detail: String(out.console ?? '').slice(-400) }
  return {
    ok: true,
    state: {
      ...state,
      image: out.machine,
      sessions: {},
      commands: state.commands + 1,
      results: [...state.results, {
        operationId: tx.operationId, session: null, principal: signerPrincipal(tx), user: 'root', command: { boot: input.bundle }, timeMs: tx.authorTimestampMs,
        result: out.result, cycles: out.cycles,
      }].slice(-RESULTS_KEPT),
      driveOutput: { opId: tx.opId, commands: out.commands },
      staged: null,
    },
  }
}

/** The users of the machine `config.accountsFrom` names (`{ accounts, nextUid }`), or null when this one keeps its own. */
function sharedAccounts(ctx) {
  const from = ctx.config?.accountsFrom
  if (from === undefined) return null
  const other = typeof from === 'string' ? ctx.topic(from) : undefined
  return other?.format === VM_TOPIC_FORMAT ? { accounts: other.accounts, nextUid: other.nextUid } : { accounts: {}, nextUid: FIRST_UID }
}

/** Every user, as each run's machine may look them up: `[{ principal, user, uid }]` by uid. */
function usersOf(accounts) {
  return Object.entries(accounts).map(([principal, a]) => ({ principal, user: a.user, uid: a.uid })).sort((a, b) => a.uid - b.uid)
}

export default {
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
      const added = addAccount(state, signerPrincipal(tx), input.name)
      if (typeof added === 'string') return { ok: false, code: added }
      return { ok: true, state: { ...state, ...added, driveOutput: null, staged: null } }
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
      const { [input.session]: _gone, ...rest } = state.sessions
      return { ok: true, state: { ...state, ...(action === 'promote' ? { image: s.machine } : { sessions: rest }), driveOutput: null, staged: null } }
    }
    return { ok: false, code: 'vm:unknown_command' }
  },
  query(state, q) {
    if (q && q.query === 'result') return state?.results.find(r => r.operationId === q.operationId) ?? null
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
    return state ?? null
  },
}
