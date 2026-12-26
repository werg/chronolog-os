//! Shared account, principal, owner, and anonymous-name rules for `os/<name>` and `vm/<name>`.
//!
//! Zero external imports so the exact same module runs inside QuickJS reducer bundles
//! (`chronolog-os/os-topic`, `chronolog-os/vm-topic`) as well as Node and browser host helpers.

import type { OsAccounts, OsAccount, OsConfig, FactUpdate, ReducerContext } from './shapes.ts'
export type Sha256Hex = (text: string) => string
/** what these rules read of a write */
export type AccountTx = { author: string, account?: string | null, guest?: { account?: unknown } | null, updates?: readonly FactUpdate[] }
export type AccountContext = { can?: ReducerContext['can'], config?: Partial<Pick<OsConfig, 'owners' | 'anonymousNames' | 'accounts'>> }
export type AccountState = { accounts: OsAccounts, nextUid: number }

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
export const runsKept = (ctx: { results(): readonly Readonly<{ factId: string, operationId: string, timeMs: number, result: unknown }>[] | null }) => (ctx.results() ?? []).map(({ factId, operationId, timeMs, result }) => ({ factId, operationId, timeMs, ...(result as object) }))
export const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/u
// System accounts and groups belong to neither OS nor VM participants.
export const SYSTEM_NAMES = new Set(['root', 'bin', 'daemon', 'adm', 'lp', 'sync', 'shutdown', 'halt', 'mail', 'news', 'uucp', 'operator', 'man', 'postmaster', 'cron', 'ftp', 'sshd', 'at', 'squid', 'xfs', 'games', 'cyrus', 'vpopmail', 'ntp', 'smmsp', 'guest', 'nobody', 'chronolog', 'messagebus', 'polkitd', 'www-data', 'nginx', 'postgres', 'redis', 'git'])

/** The topics a command asks to write, sorted; null when the request is malformed. */
export function writesOf(writes: unknown, acceptsTopic: (topic: string) => boolean): string[] | null {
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

export function guestPrincipal(id: unknown, sha256: Sha256Hex) {
  const text = String(id)
  return /^[A-Za-z0-9_.-]{1,128}$/u.test(text) ? text : `sha256-${sha256(text)}`
}

export function signerPrincipal(tx: AccountTx, sha256: Sha256Hex) {
  return guestPrincipal(typeof tx.account === 'string' && tx.account !== '' ? tx.account : tx.author, sha256)
}

export function isAnonymousGuest(tx: Partial<AccountTx> | null | undefined) {
  return Boolean(tx?.guest && typeof tx.guest === 'object' && (tx.guest.account === null || tx.guest.account === undefined))
}

export function identityKind(tx: Partial<AccountTx> | null | undefined) {
  if (isAnonymousGuest(tx)) return 'anonymous'
  return tx?.guest ? 'signed-in' : 'member'
}

/** Whether the signer administers the log. Without the runtime's `ctx.can` nobody does. */
export function isAdmin(tx: AccountTx, ctx: AccountContext | null | undefined) {
  return typeof ctx?.can === 'function' && ctx.can('administrator', tx.author) === true
}

export function mayWrite(tx: AccountTx, ctx: AccountContext) {
  const owners = ctx.config?.owners
  if (owners === undefined) return true
  if (!Array.isArray(owners)) return false
  const key = String(tx.author).toLowerCase()
  return owners.some(o => !!o && typeof o === 'object' &&
    ((typeof o.account === 'string' && typeof tx.account === 'string' && o.account === tx.account) ||
     (typeof o.key === 'string' && o.key.toLowerCase() === key)))
}

export function isUserName(name: unknown, systemNames: ReadonlySet<string>, { allowAnonPrefix = false } = {}): name is string {
  if (typeof name !== 'string' || !USER_RE.test(name) || systemNames.has(name)) return false
  if (!allowAnonPrefix && name.startsWith(ANON_PREFIX)) return false
  return true
}

export function userTaken(accounts: OsAccounts, name: string) {
  for (const k in accounts) {
    if (Object.prototype.hasOwnProperty.call(accounts, k) && accounts[k]?.user === name) return true
  }
  return false
}

export function friendlyAnonName(accounts: OsAccounts, principal: string, sha256: Sha256Hex) {
  const digest = sha256(`chronolog-anon-name/v1:${principal}`)
  const adj = ANON_ADJECTIVES[parseInt(digest.slice(0, 4), 16) % ANON_ADJECTIVES.length]
  const noun = ANON_NOUNS[parseInt(digest.slice(4, 8), 16) % ANON_NOUNS.length]
  const base = `${ANON_PREFIX}${adj}-${noun}`
  if (!userTaken(accounts, base)) return base
  const taken = new Set<string>()
  for (const k in accounts) {
    const account = Object.prototype.hasOwnProperty.call(accounts, k) ? accounts[k] : undefined
    if (account) taken.add(account.user)
  }
  for (let n = 2; ; n++) {
    const suffix = String(n)
    const candidate = base.slice(0, 32 - suffix.length) + suffix
    if (!taken.has(candidate)) return candidate
  }
}

export function freeName(accounts: OsAccounts, suggested: unknown, systemNames: ReadonlySet<string>) {
  const base = isUserName(suggested, systemNames) ? suggested : 'user'
  if (!userTaken(accounts, base)) return base
  const taken = new Set<string>()
  for (const k in accounts) {
    const account = Object.prototype.hasOwnProperty.call(accounts, k) ? accounts[k] : undefined
    if (account) taken.add(account.user)
  }
  for (let n = 2; ; n++) {
    const suffix = String(n)
    const candidate = base.slice(0, 32 - suffix.length) + suffix
    if (!taken.has(candidate)) return candidate
  }
}

/** The accounts with one more, or the refusal's code. */
export function addAccount(state: AccountState, principal: string, name: unknown, systemNames: ReadonlySet<string>, codePrefix: string, { allowAnonPrefix = false } = {}): AccountState | string {
  if (state.accounts[principal] !== undefined) return `${codePrefix}:already_has_account`
  if (!isUserName(name, systemNames, { allowAnonPrefix })) return `${codePrefix}:invalid_name`
  if (userTaken(state.accounts, name)) return `${codePrefix}:name_taken`
  return { accounts: { ...state.accounts, [principal]: { user: name, uid: state.nextUid } }, nextUid: state.nextUid + 1 }
}

/** A claimed account or the refusal's code: `ok` says which fields are set. */
export type Claimed = { ok: boolean, code?: string, user?: string, accounts?: OsAccounts, nextUid?: number }
export type AccountRules = { systemNames: ReadonlySet<string>, codePrefix: string, sha256: Sha256Hex }
/**
 * Claim an account via the explicit `account` command.
 * Anonymous guests are restricted to generated friendly `anon-<adj>-<noun>` names by default
 * unless the topic binding sets `anonymousNames: 'allow'` (e.g. a public free-for-all OS demo).
 */
export function claimAccount(state: AccountState, tx: AccountTx, ctx: AccountContext, requestedName: unknown, { systemNames, codePrefix, sha256 }: AccountRules): Claimed {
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
  return { ok: true, user: (requestedName as string), ...added } // addAccount checked it
}

/**
 * Resolve (or lazily allocate) the Unix account for a `run` command.
 * Anonymous guests ignore `suggestedName` and receive a deterministic `anon-<adj>-<noun>` name
 * unless the topic binding opts in with `anonymousNames: 'allow'`.
 */
export function resolveAccountForRun(state: AccountState, tx: AccountTx, ctx: AccountContext, suggestedName: unknown, { systemNames, codePrefix, sha256, shared = null }: AccountRules & { shared?: AccountState | null }): { ok: boolean, code?: string, principal?: string, accounts?: OsAccounts, nextUid?: number, account?: OsAccount } {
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

export function normalizeOwnersConfig(owners: unknown, errorCode: string): import('./shapes.ts').OsOwner[] | null {
  if (owners === null || owners === undefined) return null
  const ok = Array.isArray(owners) && owners.every(o => o && typeof o === 'object' && Object.keys(o).length === 1 &&
    ((typeof o.account === 'string' && o.account !== '') || (typeof o.key === 'string' && /^[0-9a-fA-F]{64}$/u.test(o.key))))
  if (!ok) throw new Error(errorCode)
  return owners.map(o => o.key !== undefined ? { key: o.key.toLowerCase() } : { account: o.account })
}

export function normalizeAnonymousNamesConfig(anonymousNames: unknown, errorCode: string): 'generated' | 'allow' {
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

/** A sudo request as its topic keeps it. */
export interface SudoRequest {
  status: 'voting' | 'approved' | 'denied' | 'expired' | (string & {})
  executed?: unknown
  requestedBy?: { principal?: string }
  deadlineMs: number
  argv: readonly string[]
  cwd: string
}

/** The request ID when this fact's last update is `execute` on the configured sudo topic. */
export function sudoExecution(tx: Pick<AccountTx, 'updates'> | null | undefined, sudoTopic: unknown) {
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
 */
export function sending(drive: string, driveCommands: readonly import('./shapes.ts').StagedCommand[], writes: Readonly<Record<string, readonly import('./shapes.ts').StagedCommand[]>> = {}): { applies?: import('./shapes.ts').SentCommands[] } {
  const applies = [
    ...(driveCommands.length > 0 ? [{ topic: drive, commands: driveCommands }] : []),
    ...Object.keys(writes).sort().flatMap(topic => {
      const commands = writes[topic]
      return Array.isArray(commands) && commands.length > 0 ? [{ topic, commands }] : []
    }),
  ]
  return applies.length > 0 ? { applies } : {}
}

export const sameArgv = (a: unknown, b: unknown) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((arg, i) => arg === b[i])

/**
 * Null when `principal` may run `command` ({argv, cwd}) as root, else a reason. `before` says whether
 * the write is dated before a time: `ctx.before` in the sudo topic, whose deadline the end of that time is.
 */
export function sudoGrantCode(request: SudoRequest | null | undefined, principal: string, command: { argv?: readonly string[], cwd?: string } | null | undefined, before: (timeMs: number) => boolean) {
  if (!request || typeof request !== 'object') return 'sudo_unknown_request'
  if (request.status !== 'approved') return 'sudo_not_approved'
  if (request.executed) return 'sudo_already_executed'
  if (request.requestedBy?.principal !== principal) return 'sudo_not_requester'
  if (!before(request.deadlineMs + SUDO_EXECUTE_MS)) return 'sudo_expired'
  if (!command || !sameArgv(command.argv, request.argv) || command.cwd !== request.cwd) return 'sudo_command_mismatch'
  return null
}

/** A request as seen at `nowMs`: an open vote or an unused approval past its window is expired. */
export function sudoView<R extends Pick<SudoRequest, 'status' | 'deadlineMs' | 'executed'>>(request: R | null | undefined, nowMs: number | undefined): R | null {
  if (!request || !Number.isSafeInteger(nowMs)) return request ?? null
  const at = (nowMs as number)
  const expired = (request.status === 'voting' && at >= request.deadlineMs) ||
    (request.status === 'approved' && !request.executed && at >= request.deadlineMs + SUDO_EXECUTE_MS)
  return expired ? { ...request, status: 'expired' } : request
}
