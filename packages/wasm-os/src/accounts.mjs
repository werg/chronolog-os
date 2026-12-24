//! Shared account, principal, owner, and anonymous-name rules for `os/<name>` and `vm/<name>`.
//!
//! Zero external imports so the exact same module runs inside QuickJS reducer bundles
//! (`chronolog-os/os-topic`, `chronolog-os/vm-topic`) as well as Node and browser host helpers.

/** @import { OsAccounts, OsAccount, OsConfig, FactUpdate, ReducerContext } from './shapes.mjs' */
/** @typedef {(text: string) => string} Sha256Hex */
/** @typedef {{ author: string, account?: string | null, guest?: { account?: unknown } | null, updates?: readonly FactUpdate[] }} AccountTx what these rules read of a write */
/** @typedef {{ can?: ReducerContext['can'], config?: Partial<Pick<OsConfig, 'owners' | 'anonymousNames' | 'accounts'>> }} AccountContext */
/** @typedef {{ accounts: OsAccounts, nextUid: number }} AccountState */

// The fuel a run may use when neither the page's configuration nor the OS's policy names a number.
// Every device in the page runs what another ran, unless it takes the result on trust, so a visitor
// gets less than a member: enough for the largest single tool (`nix` evaluating firefox, 60 G). A
// member gets ten times what `./configure && make` of GNU hello takes (84 G).
export const MEMBER_MAX_FUEL = 1_000_000_000_000
export const GUEST_MAX_FUEL = 100_000_000_000
/** Where a program looks for commands: the packages, and `/bin`, which lists the same commands as files. */
export const OS_PATH = '/pkg:/bin'
export const FIRST_UID = 1001
export const RESULTS_KEPT = 32

/**
 * The kept runs of the queried topic, oldest first: each run's record with the ids of its write
 * (`factId` is the signed fact, which history, moment links and evidence name). None where the
 * query comes from a command: no write depends on results.
 */
export const runsKept = (/** @type {{ results(): readonly Readonly<{ factId: string, operationId: string, timeMs: number, result: unknown }>[] | null }} */ ctx) => (ctx.results() ?? []).map(({ factId, operationId, timeMs, result }) => ({ factId, operationId, timeMs, .../** @type {object} */ (result) }))
export const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/u
// System accounts and groups belong to neither OS nor VM participants.
export const SYSTEM_NAMES = new Set(['root', 'bin', 'daemon', 'adm', 'lp', 'sync', 'shutdown', 'halt', 'mail', 'news', 'uucp', 'operator', 'man', 'postmaster', 'cron', 'ftp', 'sshd', 'at', 'squid', 'xfs', 'games', 'cyrus', 'vpopmail', 'ntp', 'smmsp', 'guest', 'nobody', 'chronolog', 'messagebus', 'polkitd', 'www-data', 'nginx', 'postgres', 'redis', 'git'])

/**
 * The topics a command asks to write, sorted; null when the request is malformed.
 * @param {unknown} writes
 * @param {(topic: string) => boolean} acceptsTopic
 * @returns {string[] | null}
 */
export function writesOf(writes, acceptsTopic) {
  if (writes === undefined) return []
  if (!Array.isArray(writes) || writes.length > 16 || new Set(writes).size !== writes.length ||
      !writes.every(t => typeof t === 'string' && acceptsTopic(t))) return null
  return [...writes].sort()
}
export const ANON_PREFIX = 'anon-'

export const ANON_ADJECTIVES = Object.freeze([
  'amber', 'aspen', 'azure', 'birch', 'brisk', 'cedar', 'clear', 'coral',
  'crisp', 'dusk', 'fern', 'frost', 'glade', 'hazel', 'ivory', 'jade',
  'larch', 'linden', 'maple', 'meadow', 'misty', 'mossy', 'ochre', 'olive',
  'pebble', 'pine', 'quiet', 'river', 'sage', 'solar', 'spruce', 'willow',
])

export const ANON_NOUNS = Object.freeze([
  'badger', 'beaver', 'crane', 'deer', 'dove', 'falcon', 'finch', 'fox',
  'gecko', 'hare', 'heron', 'ibis', 'jay', 'koala', 'lark', 'lemur',
  'lynx', 'marten', 'newt', 'osprey', 'otter', 'owl', 'panda', 'plover',
  'puffin', 'quail', 'robin', 'seal', 'swift', 'tern', 'vole', 'wren',
])

/** @param {unknown} id @param {Sha256Hex} sha256 */
export function guestPrincipal(id, sha256) {
  const text = String(id)
  return /^[A-Za-z0-9_.-]{1,128}$/u.test(text) ? text : `sha256-${sha256(text)}`
}

/** @param {AccountTx} tx @param {Sha256Hex} sha256 */
export function signerPrincipal(tx, sha256) {
  return guestPrincipal(typeof tx.account === 'string' && tx.account !== '' ? tx.account : tx.author, sha256)
}

/** @param {Partial<AccountTx> | null | undefined} tx */
export function isAnonymousGuest(tx) {
  return Boolean(tx?.guest && typeof tx.guest === 'object' && (tx.guest.account === null || tx.guest.account === undefined))
}

/** @param {Partial<AccountTx> | null | undefined} tx */
export function identityKind(tx) {
  if (isAnonymousGuest(tx)) return 'anonymous'
  return tx?.guest ? 'signed-in' : 'member'
}

/** Whether the signer administers the log. Without the runtime's `ctx.can` nobody does. */
/** @param {AccountTx} tx @param {AccountContext | null | undefined} ctx */
export function isAdmin(tx, ctx) {
  return typeof ctx?.can === 'function' && ctx.can('administrator', tx.author) === true
}

/** @param {AccountTx} tx @param {AccountContext} ctx */
export function mayWrite(tx, ctx) {
  const owners = ctx.config?.owners
  if (owners === undefined) return true
  if (!Array.isArray(owners)) return false
  const key = String(tx.author).toLowerCase()
  return owners.some(o => !!o && typeof o === 'object' &&
    ((typeof o.account === 'string' && typeof tx.account === 'string' && o.account === tx.account) ||
     (typeof o.key === 'string' && o.key.toLowerCase() === key)))
}

/**
 * @param {unknown} name
 * @param {ReadonlySet<string>} systemNames
 * @returns {name is string}
 */
export function isUserName(name, systemNames, { allowAnonPrefix = false } = {}) {
  if (typeof name !== 'string' || !USER_RE.test(name) || systemNames.has(name)) return false
  if (!allowAnonPrefix && name.startsWith(ANON_PREFIX)) return false
  return true
}

/** @param {OsAccounts} accounts @param {string} name */
export function userTaken(accounts, name) {
  for (const k in accounts) {
    if (Object.prototype.hasOwnProperty.call(accounts, k) && accounts[k].user === name) return true
  }
  return false
}

/** @param {OsAccounts} accounts @param {string} principal @param {Sha256Hex} sha256 */
export function friendlyAnonName(accounts, principal, sha256) {
  const digest = sha256(`chronolog-anon-name/v1:${principal}`)
  const adj = ANON_ADJECTIVES[parseInt(digest.slice(0, 4), 16) % ANON_ADJECTIVES.length]
  const noun = ANON_NOUNS[parseInt(digest.slice(4, 8), 16) % ANON_NOUNS.length]
  const base = `${ANON_PREFIX}${adj}-${noun}`
  if (!userTaken(accounts, base)) return base
  const taken = new Set()
  for (const k in accounts) {
    if (Object.prototype.hasOwnProperty.call(accounts, k)) taken.add(accounts[k].user)
  }
  for (let n = 2; ; n++) {
    const suffix = String(n)
    const candidate = base.slice(0, 32 - suffix.length) + suffix
    if (!taken.has(candidate)) return candidate
  }
}

/** @param {OsAccounts} accounts @param {unknown} suggested @param {ReadonlySet<string>} systemNames */
export function freeName(accounts, suggested, systemNames) {
  const base = isUserName(suggested, systemNames) ? suggested : 'user'
  if (!userTaken(accounts, base)) return base
  const taken = new Set()
  for (const k in accounts) {
    if (Object.prototype.hasOwnProperty.call(accounts, k)) taken.add(accounts[k].user)
  }
  for (let n = 2; ; n++) {
    const suffix = String(n)
    const candidate = base.slice(0, 32 - suffix.length) + suffix
    if (!taken.has(candidate)) return candidate
  }
}

/**
 * The accounts with one more, or the refusal's code.
 * @param {AccountState} state
 * @param {string} principal
 * @param {unknown} name
 * @param {ReadonlySet<string>} systemNames
 * @param {string} codePrefix
 * @returns {AccountState | string}
 */
export function addAccount(state, principal, name, systemNames, codePrefix, { allowAnonPrefix = false } = {}) {
  if (state.accounts[principal] !== undefined) return `${codePrefix}:already_has_account`
  if (!isUserName(name, systemNames, { allowAnonPrefix })) return `${codePrefix}:invalid_name`
  if (userTaken(state.accounts, name)) return `${codePrefix}:name_taken`
  return { accounts: { ...state.accounts, [principal]: { user: name, uid: state.nextUid } }, nextUid: state.nextUid + 1 }
}

/**
 * A claimed account or the refusal's code: `ok` says which fields are set.
 * @typedef {{ ok: boolean, code?: string, user?: string, accounts?: OsAccounts, nextUid?: number }} Claimed
 */
/** @typedef {{ systemNames: ReadonlySet<string>, codePrefix: string, sha256: Sha256Hex }} AccountRules */
/**
 * Claim an account via the explicit `account` command.
 * Anonymous guests are restricted to generated friendly `anon-<adj>-<noun>` names by default
 * unless the topic binding sets `anonymousNames: 'allow'` (e.g. a public free-for-all OS demo).
 * @param {AccountState} state
 * @param {AccountTx} tx
 * @param {AccountContext} ctx
 * @param {unknown} requestedName
 * @param {AccountRules} rules
 * @returns {Claimed}
 */
export function claimAccount(state, tx, ctx, requestedName, { systemNames, codePrefix, sha256 }) {
  const principal = signerPrincipal(tx, sha256)
  const restricted = isAnonymousGuest(tx) && ctx.config?.anonymousNames !== 'allow'
  if (restricted) {
    if (requestedName !== undefined && requestedName !== null && requestedName !== '') {
      return { ok: false, code: `${codePrefix}:anonymous_name_restricted` }
    }
    const assigned = friendlyAnonName(state.accounts, principal, sha256)
    const added = addAccount(state, principal, assigned, systemNames, codePrefix, { allowAnonPrefix: true })
    if (typeof added === 'string') return { ok: false, code: added }
    return { ok: true, user: assigned, ...added }
  }
  const added = addAccount(state, principal, requestedName, systemNames, codePrefix)
  if (typeof added === 'string') return { ok: false, code: added }
  return { ok: true, user: /** @type {string} */ (requestedName), ...added } // addAccount checked it
}

/**
 * Resolve (or lazily allocate) the Unix account for a `run` command.
 * Anonymous guests ignore `suggestedName` and receive a deterministic `anon-<adj>-<noun>` name
 * unless the topic binding opts in with `anonymousNames: 'allow'`.
 * @param {AccountState} state
 * @param {AccountTx} tx
 * @param {AccountContext} ctx
 * @param {unknown} suggestedName
 * @param {AccountRules & { shared?: AccountState | null }} rules
 * @returns {{ ok: boolean, code?: string, principal?: string, accounts?: OsAccounts, nextUid?: number, account?: OsAccount }} `ok` says which fields are set
 */
export function resolveAccountForRun(state, tx, ctx, suggestedName, { systemNames, codePrefix, sha256, shared = null }) {
  const principal = signerPrincipal(tx, sha256)
  let { accounts, nextUid } = shared ?? state
  if (accounts[principal] === undefined) {
    if (shared !== null || ctx.config?.accounts === 'claimed') {
      return { ok: false, code: `${codePrefix}:no_account` }
    }
    const anon = isAnonymousGuest(tx)
    const allowCustom = !anon || ctx.config?.anonymousNames === 'allow'
    const chosen = (!allowCustom || (anon && !isUserName(suggestedName, systemNames)))
      ? friendlyAnonName(accounts, principal, sha256)
      : freeName(accounts, suggestedName, systemNames)
    const added = addAccount(state, principal, chosen, systemNames, codePrefix, { allowAnonPrefix: anon })
    if (typeof added === 'string') return { ok: false, code: added }
    ;({ accounts, nextUid } = added)
  }
  return { ok: true, principal, accounts, nextUid, account: accounts[principal] }
}

/**
 * @param {unknown} owners
 * @param {string} errorCode
 * @returns {import('./shapes.mjs').OsOwner[] | null}
 */
export function normalizeOwnersConfig(owners, errorCode) {
  if (owners === null || owners === undefined) return null
  const ok = Array.isArray(owners) && owners.every(o => o && typeof o === 'object' && Object.keys(o).length === 1 &&
    ((typeof o.account === 'string' && o.account !== '') || (typeof o.key === 'string' && /^[0-9a-fA-F]{64}$/u.test(o.key))))
  if (!ok) throw new Error(errorCode)
  return owners.map(o => o.key !== undefined ? { key: o.key.toLowerCase() } : { account: o.account })
}

/**
 * @param {unknown} anonymousNames
 * @param {string} errorCode
 * @returns {'generated' | 'allow'}
 */
export function normalizeAnonymousNamesConfig(anonymousNames, errorCode) {
  if (anonymousNames === undefined || anonymousNames === 'generated') return 'generated'
  if (anonymousNames === 'allow') return 'allow'
  throw new Error(errorCode)
}

// Root by consensus. A sudo request passes by vote; its requester may then run exactly the voted
// argv and cwd as root once, in one fact that starts with the `os/<name>` run and ends with the
// sudo topic's `execute`. The OS topic checks these rules before it runs the command, and the
// sudo topic checks them again when it records the single execution.
export const SUDO_VOTE_MS = 120_000
export const SUDO_EXECUTE_MS = 120_000
export const SUDO_MAX_QUORUM = 64

/**
 * A sudo request as its topic keeps it.
 * @typedef {object} SudoRequest
 * @property {'voting' | 'approved' | 'denied' | 'expired' | (string & {})} status
 * @property {unknown} [executed]
 * @property {{ principal?: string }} [requestedBy]
 * @property {number} deadlineMs
 * @property {readonly string[]} argv
 * @property {string} cwd
 */

/**
 * The request ID when this fact's last update is `execute` on the configured sudo topic.
 * @param {Pick<AccountTx, 'updates'> | null | undefined} tx
 * @param {unknown} sudoTopic
 */
export function sudoExecution(tx, sudoTopic) {
  const updates = tx?.updates
  if (typeof sudoTopic !== 'string' || !Array.isArray(updates) || updates.length < 2) return null
  const last = updates[updates.length - 1]
  if (last?.topic !== sudoTopic || last.input?.command !== 'execute') return null
  const id = last.input.arguments?.id
  return typeof id === 'string' && id !== '' ? id : null
}

/**
 * What a run wrote beyond its own topic, as the fold hands it on right after the run (`applies`, Chronolog
 * docs/PARALLEL_FOLDS.md): the drive's commands first, then each other topic's. Nothing of it stays in the state.
 * @param {string} drive
 * @param {readonly import('./shapes.mjs').StagedCommand[]} driveCommands
 * @param {Readonly<Record<string, readonly import('./shapes.mjs').StagedCommand[]>>} [writes] for other topics
 * @returns {{ applies?: import('./shapes.mjs').SentCommands[] }}
 */
export function sending(drive, driveCommands, writes = {}) {
  const applies = [
    ...(driveCommands.length > 0 ? [{ topic: drive, commands: driveCommands }] : []),
    ...Object.keys(writes).filter(t => Array.isArray(writes[t]) && writes[t].length > 0).sort().map(topic => ({ topic, commands: writes[topic] })),
  ]
  return applies.length > 0 ? { applies } : {}
}

export const sameArgv = (/** @type {unknown} */ a, /** @type {unknown} */ b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((arg, i) => arg === b[i])

/**
 * Null when `principal` may run `command` ({argv, cwd}) as root, else a reason. `before` says whether
 * the write is dated before a time: `ctx.before` in the sudo topic, whose deadline the end of that time is.
 * @param {SudoRequest | null | undefined} request
 * @param {string} principal
 * @param {{ argv?: readonly string[], cwd?: string } | null | undefined} command
 * @param {(timeMs: number) => boolean} before
 */
export function sudoGrantCode(request, principal, command, before) {
  if (!request || typeof request !== 'object') return 'sudo_unknown_request'
  if (request.status !== 'approved') return 'sudo_not_approved'
  if (request.executed) return 'sudo_already_executed'
  if (request.requestedBy?.principal !== principal) return 'sudo_not_requester'
  if (!before(request.deadlineMs + SUDO_EXECUTE_MS)) return 'sudo_expired'
  if (!command || !sameArgv(command.argv, request.argv) || command.cwd !== request.cwd) return 'sudo_command_mismatch'
  return null
}

/**
 * A request as seen at `nowMs`: an open vote or an unused approval past its window is expired.
 * @template {Pick<SudoRequest, 'status' | 'deadlineMs' | 'executed'>} R
 * @param {R | null | undefined} request
 * @param {number | undefined} nowMs
 * @returns {R | null}
 */
export function sudoView(request, nowMs) {
  if (!request || !Number.isSafeInteger(nowMs)) return request ?? null
  const at = /** @type {number} */ (nowMs)
  const expired = (request.status === 'voting' && at >= request.deadlineMs) ||
    (request.status === 'approved' && !request.executed && at >= request.deadlineMs + SUDO_EXECUTE_MS)
  return expired ? { ...request, status: 'expired' } : request
}
