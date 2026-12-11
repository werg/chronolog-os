//! The `os/<name>` topic: a svelte, Chronolog-native Wasm OS reducer (`wasi-proc-v3`).
//!
//! Zero emulated Linux kernel, zero 57 MiB initramfs, zero 256 MiB RAM checkpoints, zero boot
//! time: every command runs directly in `chronolog-shell.wasm` (or a hot-installed `/pkg/<name>`
//! Wasm tool) over demand-paged `chronolog/vfs` (`/mnt`), read-only CAS `/pkg`, ephemeral `/tmp`,
//! and direct `chronolog_proc` host imports (`log_query`, `sql_*`, `source_*`, `cas_*`, `spawn`).
//!
//! Commands:
//! - `account { name }`
//! - `installPackage { name, ref, description?, schema? }` (hot-install a CAS Wasm tool; zero reboots!)
//! - `removePackage { name }`
//! - `applyEnv { packages, remove, expected, policy?, seeds?, migration? }`
//! - `run { command: { cmd | argv, stdin?, stdinBase64?, cwd?, env?, name? }, writes?, maxFuel? }`
//!
//! Queries:
//! - `null` / `{ query: 'state' }` — topic summary
//! - `{ query: 'result', operationId }` — settled result for one invocation
//! - `{ query: 'describe' }` — unified `chronolog-tool/v1` descriptor for humans and agents

import { derive } from 'chronolog:derive'
import { sha256 } from 'chronolog:crypto'

export const OS_TOPIC_FORMAT = 'chronolog-os/v1'
export const TOOL_CONTRACT_FORMAT = 'chronolog-tool/v1'
export const FIRST_UID = 1001
export const RESULTS_KEPT = 32

const DEFAULT_MAX_FUEL = 500_000_000
const WRITE_TOPIC_RE = /^(?:db|source|procs)(\/[A-Za-z0-9_.-]+)?$/u
const CUSTOM_WRITE_TOPIC_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}(?:\/[A-Za-z0-9_.-]{1,64})*$/u
const FORBIDDEN_WRITE_TOPIC = t => t === 'vfs' || t === 'effects' || t.startsWith('os/') || t.startsWith('vm/')
const MAX_WRITES = 16
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/u
const PKG_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/u
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u
const RESERVED_ENV = new Set(['USER', 'UID', 'HOME', 'PWD', 'PATH', 'CHRONOLOG_PACKAGES', 'CHRONOLOG_ACCOUNTS'])
const isMount = name => typeof name === 'string' && PKG_NAME_RE.test(name) &&
  name !== '.' && name !== '..' && !Object.prototype.hasOwnProperty.call(Object.prototype, name)
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v)
const SYSTEM_NAMES = new Set(['root', 'bin', 'daemon', 'nobody', 'chronolog', 'git'])
const COMMAND_FIELDS = new Set(['cmd', 'argv', 'stdin', 'stdinBase64', 'cwd', 'env', 'name'])

const isStringMap = v => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string')
function sanitizeCallerEnv(raw) {
  if (!raw) return {}
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!RESERVED_ENV.has(k) && /^[A-Za-z_][A-Za-z_0-9]*$/u.test(k)) out[k] = v
  }
  return out
}

export function signerPrincipal(tx) {
  const id = typeof tx.account === 'string' && tx.account !== '' ? tx.account : tx.author
  const text = String(id)
  return /^[A-Za-z0-9_.-]{1,128}$/u.test(text) ? text : `sha256-${sha256(text)}`
}

const isAdmin = (tx, ctx) => typeof ctx?.can !== 'function' || ctx.can('administrator', tx.author) === true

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

function addAccount(state, principal, name) {
  if (state.accounts[principal] !== undefined) return 'os:already_has_account'
  if (!isUserName(name)) return 'os:invalid_name'
  if (userTaken(state.accounts, name)) return 'os:name_taken'
  return { accounts: { ...state.accounts, [principal]: { user: name, uid: state.nextUid } }, nextUid: state.nextUid + 1 }
}

function freeName(accounts, suggested) {
  const base = isUserName(suggested) ? suggested : 'user'
  if (!userTaken(accounts, base)) return base
  for (let n = 2; ; n++) {
    const suffix = String(n)
    const candidate = base.slice(0, 32 - suffix.length) + suffix
    if (!userTaken(accounts, candidate)) return candidate
  }
}

function descriptorOf(ctx) {
  const list = ctx.config && ctx.config.derive && ctx.config.derive.descriptors
  return Array.isArray(list) && typeof list[0] === 'string' ? list[0] : null
}

function writesOf(w, { allowCustom = false } = {}) {
  if (w === undefined) return []
  const valid = t => typeof t === 'string' && (allowCustom ? (CUSTOM_WRITE_TOPIC_RE.test(t) && !FORBIDDEN_WRITE_TOPIC(t)) : WRITE_TOPIC_RE.test(t))
  if (!Array.isArray(w) || w.length > MAX_WRITES || new Set(w).size !== w.length || !w.every(valid)) return null
  return [...w].sort()
}

function commandOf(c) {
  if (!c || typeof c !== 'object' || Object.keys(c).some(k => !COMMAND_FIELDS.has(k))) return null
  const argv = Array.isArray(c.argv) && c.argv.length > 0 && c.argv.every(a => typeof a === 'string') ? c.argv : null
  if (argv === null && typeof c.cmd !== 'string') return null
  if (c.stdin !== undefined && typeof c.stdin !== 'string') return null
  if (c.stdinBase64 !== undefined && typeof c.stdinBase64 !== 'string') return null
  if (c.cwd !== undefined && typeof c.cwd !== 'string') return null
  if (c.env !== undefined && !isStringMap(c.env)) return null
  if (c.name !== undefined && typeof c.name !== 'string') return null
  return {
    ...(argv !== null ? { argv } : { cmd: c.cmd }),
    ...(c.stdin !== undefined ? { stdin: c.stdin } : {}),
    ...(c.stdinBase64 !== undefined ? { stdinBase64: c.stdinBase64 } : {}),
    ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
    ...(c.env !== undefined ? { env: c.env } : {}),
    ...(c.name !== undefined ? { name: c.name } : {}),
  }
}

function validPolicy(policy, limit = DEFAULT_MAX_FUEL) {
  if (!isObject(policy) || Object.keys(policy).some(k => !['maxFuel', 'writes', 'egress', 'env'].includes(k))) return false
  const { maxFuel, writes, egress, env } = policy
  if (maxFuel !== undefined && (!Number.isSafeInteger(maxFuel) || maxFuel < 1 || maxFuel > limit)) return false
  if (writesOf(writes, { allowCustom: true }) === null) return false
  if (env !== undefined && (!isStringMap(env) || Object.keys(env).some(k => !/^[A-Za-z_][A-Za-z_0-9]*$/u.test(k)))) return false
  if (egress !== undefined) {
    const host = h => typeof h === 'string' && /^[a-z0-9.-]{1,253}$/u.test(h)
    if (!isObject(egress) || (egress.mode ?? 'outbox') !== 'outbox' ||
        Object.keys(egress).some(k => !['mode', 'allow', 'rules'].includes(k))) return false
    if (egress.rules === undefined) return egress.mode === 'outbox' && Array.isArray(egress.allow) && egress.allow.every(host)
    if (egress.allow !== undefined || !Array.isArray(egress.rules) || egress.rules.length > 256) return false
    return egress.rules.every(r => isObject(r) && host(r.host) &&
      Object.keys(r).every(k => ['host', 'methods', 'pathPrefix', 'secret'].includes(k)) &&
      Array.isArray(r.methods) && r.methods.length > 0 && r.methods.length <= 5 &&
      r.methods.every(m => ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) &&
      typeof r.pathPrefix === 'string' && /^\/[A-Za-z0-9._~/-]{0,1023}$/u.test(r.pathPrefix) &&
      !r.pathPrefix.split('/').some(part => part === '.' || part === '..') &&
      (r.secret === undefined || (typeof r.secret === 'string' && /^secret:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(r.secret))))
  }
  return true
}

// Validate every mount against the same prior state. No partial changes on a stale diff.
function applyEnvironment(state, input, tx, ctx) {
  if (!isAdmin(tx, ctx)) return { ok: false, code: 'os:admin_only' }
  const { packages: add, expected, remove = [], policy, seeds = {}, migration } = input
  if (!isObject(add) || !isObject(expected) || !Array.isArray(remove) || !isStringMap(seeds)) {
    return { ok: false, code: 'os:invalid_environment' }
  }
  const names = [...Object.keys(add), ...remove]
  if (new Set(names).size !== names.length || !names.every(isMount)) return { ok: false, code: 'os:invalid_package_name' }
  if (names.some(name => (state.packages?.[name]?.ref ?? null) !== expected[name])) return { ok: false, code: 'os:stale_package' }
  if (policy !== undefined && !validPolicy(policy, ctx.config?.maxFuel)) return { ok: false, code: 'os:invalid_policy' }
  if (input.expectedRevision !== undefined && input.expectedRevision !== (state.envRevision ?? 0)) {
    return { ok: false, code: 'os:stale_environment' }
  }
  if (migration !== undefined && (typeof migration !== 'string' || !/^[0-9a-f]{64}$/u.test(migration))) {
    return { ok: false, code: 'os:invalid_migration' }
  }
  const packages = { ...state.packages }
  const addedBy = signerPrincipal(tx)
  for (const [name, item] of Object.entries(add)) {
    if (!isObject(item) || typeof item.ref !== 'string' || !CAS_REF_RE.test(item.ref)) return { ok: false, code: 'os:invalid_package_ref' }
    packages[name] = {
      ref: item.ref, addedBy, addedAtMs: tx.authorTimestampMs,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      ...(isObject(item.schema) ? { schema: item.schema } : {}),
    }
  }
  for (const name of remove) delete packages[name]
  const commands = []
  for (const [path, text] of Object.entries(seeds)) {
    if (!path.startsWith('/mnt/') || path.split('/').slice(2).some(p => !p || p === '.' || p === '..' || p.includes('\0'))) {
      return { ok: false, code: 'os:invalid_seed_path' }
    }
    commands.push({ command: 'writeFile', arguments: { path: path.slice(4), text, expectedVersion: 0, onConflict: 'reject' } })
  }
  return { ok: true, state: {
    ...state, packages, envRevision: (state.envRevision ?? 0) + 1,
    ...(policy !== undefined ? { policy } : {}),
    ...(migration !== undefined ? { migration } : {}),
    driveOutput: commands.length ? { opId: tx.opId, commands } : null, staged: null,
  } }
}

function runCommand(state, input, tx, ctx) {
  const fn = descriptorOf(ctx)
  if (fn === null) return { ok: false, code: 'os:no_descriptor' }
  const command = commandOf(input.command)
  if (command === null) return { ok: false, code: 'os:invalid_command' }
  const allowCustomWrites = Array.isArray(state.policy?.writes)
  const writes = writesOf(input.writes, { allowCustom: allowCustomWrites })
  if (writes === null) return { ok: false, code: 'os:invalid_writes' }
  if (allowCustomWrites && writes.some(t => !state.policy.writes.includes(t))) return { ok: false, code: 'os:write_denied' }

  const principal = signerPrincipal(tx)
  let { accounts, nextUid } = state
  if (accounts[principal] === undefined) {
    if (ctx.config?.accounts === 'claimed') return { ok: false, code: 'os:no_account' }
    const added = addAccount(state, principal, freeName(accounts, command.name))
    ;({ accounts, nextUid } = added)
  }
  const account = accounts[principal]

  const pkgRefs = {}
  for (const [k, v] of Object.entries(state.packages || {})) {
    if (v && typeof v.ref === 'string') pkgRefs[k] = v.ref
  }
  const hasDynamicPkgs = Object.keys(pkgRefs).length > 0

  const pureMode = input.pure === true
  const cwd = command.cwd && command.cwd.startsWith('/') ? command.cwd : '/mnt'
  const callerEnv = sanitizeCallerEnv(command.env)
  const accountsList = pureMode ? null : Object.values(accounts).map(a => ({ user: a.user, uid: a.uid })).sort((a, b) => a.uid - b.uid)
  // Layer order: caller env (lowest, reserved keys stripped) < admin policy.env < system identity & package map (highest).
  const env = pureMode
    ? {
        ...callerEnv,
        ...state.policy?.env,
        PWD: cwd,
        PATH: '/pkg',
        ...(hasDynamicPkgs ? { CHRONOLOG_PACKAGES: JSON.stringify(pkgRefs) } : {}),
      }
    : {
        ...callerEnv,
        ...state.policy?.env,
        USER: account.user,
        UID: String(account.uid),
        HOME: `/mnt/home/${account.user}`,
        PWD: cwd,
        PATH: '/pkg',
        ...(accountsList && accountsList.length > 0 ? { CHRONOLOG_ACCOUNTS: JSON.stringify(accountsList) } : {}),
        ...(hasDynamicPkgs ? { CHRONOLOG_PACKAGES: JSON.stringify(pkgRefs) } : {}),
      }
  const args = command.argv !== undefined ? command.argv : ['sh', '-c', command.cmd]
  const ceiling = state.policy?.maxFuel ?? ctx.config?.maxFuel ?? DEFAULT_MAX_FUEL
  const maxFuel = Number.isSafeInteger(input.maxFuel) && input.maxFuel > 0 ? Math.min(input.maxFuel, ceiling) : ceiling

  const out = derive({
    fn,
    inputs: {
      args,
      env,
      cwd,
      ...(command.stdinBase64 !== undefined ? { stdinBase64: command.stdinBase64 } : command.stdin !== undefined ? { stdin: command.stdin } : {}),
      ...(writes.length > 0 ? { writes } : {}),
      ...(hasDynamicPkgs ? { packages: pkgRefs } : {}),
      // Clang distinguishes mounted headers by inode. Commit this ABI choice to the derivation.
      ...(pkgRefs.llvm ? { packageInodes: 'path-v1' } : {}),
      timeMs: pureMode ? 0 : tx.authorTimestampMs,
      intentId: pureMode ? '0'.repeat(64) : tx.opId,
      maxFuel,
    },
    context: { drive: ctx.topic(state.drive) },
  })
  if (out.rejected !== undefined) return { ok: false, code: `os:${out.rejected}` }

  const staged = out.writes && typeof out.writes === 'object' ? out.writes : {}
  const undeclared = Object.keys(staged).find(t => !writes.includes(t))
  if (undeclared !== undefined) return { ok: false, code: 'os:undeclared_write', detail: undeclared }

  const ran = command.argv !== undefined ? { argv: command.argv } : { cmd: command.cmd }
  const result = {
    exitCode: out.exitCode,
    stdout: out.stdout ?? '',
    stderr: out.stderr ?? '',
    cwd: typeof out.cwd === 'string' && out.cwd.startsWith('/') ? out.cwd : cwd,
    user: account.user,
    usage: out.usage ?? null,
  }
  return {
    ok: true,
    state: {
      ...state,
      accounts,
      nextUid,
      commands: state.commands + 1,
      results: [...state.results, {
        operationId: tx.operationId,
        principal,
        user: account.user,
        command: { ...ran, ...(command.cwd !== undefined ? { cwd: command.cwd } : {}) },
        timeMs: tx.authorTimestampMs,
        result,
      }].slice(-RESULTS_KEPT),
      driveOutput: { opId: tx.opId, commands: Array.isArray(out.commands) ? out.commands : [] },
      staged: { opId: tx.opId, topics: staged },
    },
  }
}

export default {
  reduce(state, tx, ctx) {
    if (!state || state.format !== OS_TOPIC_FORMAT) return { ok: false, code: 'os:uninitialized' }
    if (!mayWrite(tx, ctx)) return { ok: false, code: 'os:not_owner' }
    const input = tx.payload
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, code: 'os:invalid_input' }

    if (tx.intent === 'run') return runCommand(state, input, tx, ctx)
    if (tx.intent === 'applyEnv') return applyEnvironment(state, input, tx, ctx)

    if (tx.intent === 'account') {
      const added = addAccount(state, signerPrincipal(tx), input.name)
      if (typeof added === 'string') return { ok: false, code: added }
      const driveOutput = {
        opId: tx.opId,
        commands: [{ command: 'mkdir', arguments: { path: `/home/${input.name}`, recursive: true } }],
      }
      return { ok: true, state: { ...state, ...added, driveOutput, staged: null } }
    }

    if (tx.intent === 'installPackage') {
      if (!isAdmin(tx, ctx)) return { ok: false, code: 'os:admin_only' }
      if (!isMount(input.name)) return { ok: false, code: 'os:invalid_package_name' }
      if (typeof input.ref !== 'string' || !CAS_REF_RE.test(input.ref)) return { ok: false, code: 'os:invalid_package_ref' }
      const packages = {
        ...(state.packages || {}),
        [input.name]: {
          ref: input.ref,
          ...(typeof input.description === 'string' ? { description: input.description } : {}),
          ...(input.schema && typeof input.schema === 'object' ? { schema: input.schema } : {}),
          addedBy: signerPrincipal(tx),
          addedAtMs: tx.authorTimestampMs,
        },
      }
      return { ok: true, state: { ...state, packages, driveOutput: null, staged: null } }
    }

    if (tx.intent === 'removePackage') {
      if (!isAdmin(tx, ctx)) return { ok: false, code: 'os:admin_only' }
      if (typeof input.name !== 'string' || !state.packages || state.packages[input.name] === undefined) {
        return { ok: false, code: 'os:unknown_package' }
      }
      const packages = { ...state.packages }
      delete packages[input.name]
      return { ok: true, state: { ...state, packages, driveOutput: null, staged: null } }
    }

    return { ok: false, code: 'os:unknown_command' }
  },

  query(state, q) {
    if (!state) return null
    if (q?.query === 'environment') {
      return { packages: state.packages, policy: state.policy ?? {}, drive: state.drive,
        migration: state.migration ?? null, envRevision: state.envRevision ?? 0 }
    }
    if (q && typeof q === 'object' && q.query === 'result') {
      return state.results.find(r => r.operationId === q.operationId) ?? null
    }
    if (q && typeof q === 'object' && q.query === 'describe') {
      return {
        format: TOOL_CONTRACT_FORMAT,
        kind: 'wasm-os',
        profile: 'wasi-proc-v3',
        runtime: 'chronolog-shell/cposix-v1',
        drive: state.drive,
        capabilities: ['vfs', 'sql', 'source', 'cas', 'git', 'spawn'],
        builtins: [
          'sh', 'git', 'chronolog', 'ls', 'cat', 'echo', 'printf', 'mkdir', 'rm', 'cp', 'mv',
          'touch', 'head', 'tail', 'wc', 'grep', 'rg', 'awk', 'xargs', 'sort', 'uniq', 'tr',
          'cut', 'tee', 'find', 'stat', 'diff', 'sed', 'jq', 'sha256sum', 'sha1sum', 'base64',
          'test', 'uname', 'whoami', 'eval', 'patch', 'cmp', 'comm', 'realpath',
          'tar', 'gzip', 'gunzip', 'zcat', 'zstd', 'unzstd', 'zstdcat',
        ],
        packages: Object.entries(state.packages || {}).map(([name, info]) => ({
          name,
          ref: info.ref,
          description: info.description ?? null,
          schema: info.schema ?? null,
        })),
        commands: {
          run: {
            description: 'Execute a shell command or argv invocation in deterministic Wasm over /mnt, /pkg, /tmp and chronolog_proc',
            inputSchema: {
              type: 'object',
              properties: {
                command: {
                  type: 'object',
                  properties: {
                    cmd: { type: 'string' },
                    argv: { type: 'array', items: { type: 'string' } },
                    cwd: { type: 'string' },
                    env: { type: 'object' },
                    stdin: { type: 'string' },
                  },
                },
                writes: { type: 'array', items: { type: 'string' } },
              },
              required: ['command'],
            },
          },
          installPackage: {
            description: 'Hot-install an immutable CAS Wasm binary or package at /pkg/<name> (zero reboots)',
          },
          applyEnv: { description: 'Apply an admin-approved package diff and OS policy atomically' },
        },
        supportsBranchPreview: true,
      }
    }
    return {
      format: state.format,
      drive: state.drive,
      accounts: state.accounts,
      packages: state.packages,
      commands: state.commands,
      results: state.results,
    }
  },
}
