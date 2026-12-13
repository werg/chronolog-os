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
//! Root by consensus: with `config.sudo` naming the sudo vote topic, a `run` whose fact ends with
//! `<sudo> execute {id}` runs as root (`USER=root`, `UID=0`, `HOME=/root`) when that request
//! passed, belongs to the signer, is unused and names this run's exact argv and cwd. A root run
//! may stage `installPackage {name, ref, description?}` and `removePackage {name}` to this topic
//! (`chronolog pkg install|remove`). Its drive and other staged writes still apply as the signer.
//!
//! Queries:
//! - `null` / `{ query: 'state' }` — topic summary
//! - `{ query: 'result', operationId }` — settled result for one invocation
//! - `{ query: 'describe' }` — unified `chronolog-tool/v1` descriptor for humans and agents

import { derive } from 'chronolog:derive'
import { sha256 } from 'chronolog:crypto'
import {
  claimAccount,
  RESULTS_KEPT,
  SYSTEM_NAMES,
  writesOf,
  identityKind,
  isAdmin,
  mayWrite,
  resolveAccountForRun,
  signerPrincipal as resolveSignerPrincipal,
  sudoExecution,
  sudoGrantCode,
} from './accounts.mjs'

export const OS_TOPIC_FORMAT = 'chronolog-os/v1'
export const TOOL_CONTRACT_FORMAT = 'chronolog-tool/v1'
export { FIRST_UID, RESULTS_KEPT } from './accounts.mjs'

const DEFAULT_MAX_FUEL = 500_000_000
const WRITE_TOPIC_RE = /^(?:db|source|mail|sudo|procs)(\/[A-Za-z0-9_.-]+)?$/u
const CUSTOM_WRITE_TOPIC_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}(?:\/[A-Za-z0-9_.-]{1,64})*$/u
const FORBIDDEN_WRITE_TOPIC = t => t === 'vfs' || t === 'effects' || t.startsWith('os/') || t.startsWith('vm/')
const PKG_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/u
const CAS_REF_RE = /^cas:sha256-[0-9a-f]{64}$/u
const RESERVED_ENV = new Set(['USER', 'UID', 'HOME', 'PWD', 'PATH', 'CHRONOLOG_PACKAGES', 'CHRONOLOG_ACCOUNTS', 'CHRONOLOG_PRINCIPAL',
  'CHRONOLOG_IDENTITY', 'CHRONOLOG_OS_TOPIC', 'SUDO_USER', 'SUDO_UID'])
const isMount = name => typeof name === 'string' && PKG_NAME_RE.test(name) &&
  name !== '.' && name !== '..' && !Object.prototype.hasOwnProperty.call(Object.prototype, name)
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v)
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
  return resolveSignerPrincipal(tx, sha256)
}

function descriptorOf(ctx) {
  const list = ctx.config && ctx.config.derive && ctx.config.derive.descriptors
  return Array.isArray(list) && typeof list[0] === 'string' ? list[0] : null
}

const standardWriteTopic = t => WRITE_TOPIC_RE.test(t)
const customWriteTopic = t => CUSTOM_WRITE_TOPIC_RE.test(t) && !FORBIDDEN_WRITE_TOPIC(t)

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
  if (writesOf(writes, customWriteTopic) === null) return false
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

function packageEntry(input, tx, extra = {}) {
  return {
    ref: input.ref,
    ...(typeof input.description === 'string' ? { description: input.description } : {}),
    ...(input.schema && typeof input.schema === 'object' ? { schema: input.schema } : {}),
    addedBy: signerPrincipal(tx),
    addedAtMs: tx.authorTimestampMs,
    ...extra,
  }
}

// A root run's staged package changes, applied in order to this topic's own package map.
function applyRootPackages(packages, writes, tx, sudo) {
  const next = { ...packages }
  for (const write of writes) {
    const args = write?.arguments
    if (!isObject(args) || !isMount(args.name)) return { ok: false, code: 'os:invalid_package_name' }
    if (write.command === 'installPackage') {
      if (Object.keys(args).some(k => !['name', 'ref', 'description'].includes(k)) ||
          typeof args.ref !== 'string' || !CAS_REF_RE.test(args.ref) ||
          (args.description !== undefined && typeof args.description !== 'string')) return { ok: false, code: 'os:invalid_package_ref' }
      next[args.name] = packageEntry(args, tx, { sudo })
    } else if (write.command === 'removePackage') {
      if (Object.keys(args).length !== 1 || !Object.hasOwn(next, args.name)) return { ok: false, code: 'os:unknown_package' }
      delete next[args.name]
    } else {
      return { ok: false, code: 'os:invalid_package_write' }
    }
  }
  return { ok: true, packages: next }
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
  const writes = writesOf(input.writes, allowCustomWrites ? customWriteTopic : standardWriteTopic)
  if (writes === null) return { ok: false, code: 'os:invalid_writes' }
  if (allowCustomWrites && writes.some(t => !state.policy.writes.includes(t))) return { ok: false, code: 'os:write_denied' }

  const resolved = resolveAccountForRun(state, tx, ctx, command.name, { systemNames: SYSTEM_NAMES, codePrefix: 'os', sha256 })
  if (!resolved.ok) return { ok: false, code: resolved.code }
  const { principal, accounts, nextUid, account } = resolved

  // Root by consensus: decided from the prior sudo state before anything runs.
  const sudo = sudoExecution(tx, ctx.config?.sudo)
  const self = sudo === null ? null : tx.updates[tx.updateIndex]?.topic
  if (sudo !== null) {
    if (input.pure === true || tx.updateIndex !== 0 || typeof self !== 'string' || !self.startsWith('os/')) {
      return { ok: false, code: 'os:sudo_execute_outside_run' }
    }
    const requests = ctx.topic(ctx.config.sudo)?.requests
    const request = requests && Object.hasOwn(requests, sudo) ? requests[sudo] : null
    const denied = sudoGrantCode(request, principal, { argv: command.argv, cwd: command.cwd }, tx.authorTimestampMs)
    if (denied !== null) return { ok: false, code: `os:${denied}` }
  }

  const pkgRefs = {}
  let hasDynamicPkgs = false
  if (state.packages) {
    for (const [k, v] of Object.entries(state.packages)) {
      if (v && typeof v.ref === 'string') {
        pkgRefs[k] = v.ref
        hasDynamicPkgs = true
      }
    }
  }

  const pureMode = input.pure === true
  const cwd = command.cwd && command.cwd.startsWith('/') ? command.cwd : '/mnt'
  const callerEnv = sanitizeCallerEnv(command.env)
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
        ...(sudo !== null
          ? { USER: 'root', UID: '0', HOME: '/root', SUDO_USER: account.user, SUDO_UID: String(account.uid), CHRONOLOG_OS_TOPIC: self }
          : { USER: account.user, UID: String(account.uid), HOME: `/mnt/home/${account.user}` }),
        CHRONOLOG_PRINCIPAL: principal,
        CHRONOLOG_IDENTITY: identityKind(tx),
        PWD: cwd,
        PATH: '/pkg',
        ...(hasDynamicPkgs ? { CHRONOLOG_PACKAGES: JSON.stringify(pkgRefs) } : {}),
      }
  delete env.CHRONOLOG_ACCOUNTS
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
      ...(writes.length > 0 || sudo !== null ? { writes: sudo !== null ? [...writes, self] : writes } : {}),
      ...(hasDynamicPkgs ? { packages: pkgRefs } : {}),
      // Clang distinguishes mounted headers by inode. Commit this ABI choice to the derivation.
      ...(pkgRefs.llvm ? { packageInodes: 'path-v1' } : {}),
      timeMs: pureMode ? 0 : tx.authorTimestampMs,
      intentId: pureMode ? '0'.repeat(64) : tx.opId,
      maxFuel,
    },
    context: { drive: ctx.topic(state.drive), ...(!pureMode ? { accounts } : {}) },
  })
  if (out.rejected !== undefined) return { ok: false, code: `os:${out.rejected}` }

  const staged = out.writes && typeof out.writes === 'object' ? { ...out.writes } : {}
  let packages = state.packages
  if (sudo !== null && Object.hasOwn(staged, self)) {
    const changed = applyRootPackages(state.packages ?? {}, Array.isArray(staged[self]) ? staged[self] : [null], tx, sudo)
    if (!changed.ok) return changed
    packages = changed.packages
    delete staged[self]
  }
  const undeclared = Object.keys(staged).find(t => !writes.includes(t))
  if (undeclared !== undefined) return { ok: false, code: 'os:undeclared_write', detail: undeclared }
  const user = sudo !== null ? 'root' : account.user

  const ran = command.argv !== undefined ? { argv: command.argv } : { cmd: command.cmd }
  const result = {
    exitCode: out.exitCode,
    stdout: out.stdout ?? '',
    stderr: out.stderr ?? '',
    cwd: typeof out.cwd === 'string' && out.cwd.startsWith('/') ? out.cwd : cwd,
    user,
    usage: out.usage ?? null,
  }
  return {
    ok: true,
    state: {
      ...state,
      accounts,
      nextUid,
      ...(packages !== state.packages ? { packages } : {}),
      commands: state.commands + 1,
      results: [...state.results, {
        operationId: tx.operationId,
        principal,
        user,
        command: { ...ran, ...(command.cwd !== undefined ? { cwd: command.cwd } : {}) },
        ...(sudo !== null ? { sudo } : {}),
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
      const claimed = claimAccount(state, tx, ctx, input.name, { systemNames: SYSTEM_NAMES, codePrefix: 'os', sha256 })
      if (!claimed.ok) return { ok: false, code: claimed.code }
      const driveOutput = {
        opId: tx.opId,
        commands: [{ command: 'mkdir', arguments: { path: `/home/${claimed.user}`, recursive: true } }],
      }
      return { ok: true, state: { ...state, accounts: claimed.accounts, nextUid: claimed.nextUid, driveOutput, staged: null } }
    }

    if (tx.intent === 'installPackage') {
      if (!isAdmin(tx, ctx)) return { ok: false, code: 'os:admin_only' }
      if (!isMount(input.name)) return { ok: false, code: 'os:invalid_package_name' }
      if (typeof input.ref !== 'string' || !CAS_REF_RE.test(input.ref)) return { ok: false, code: 'os:invalid_package_ref' }
      const packages = { ...(state.packages || {}), [input.name]: packageEntry(input, tx) }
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
    if (q?.query === 'accountCount') {
      return { count: Object.keys(state.accounts).length }
    }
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
          'test', 'uname', 'whoami', 'sudo', 'eval', 'patch', 'cmp', 'comm', 'realpath',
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
