//! Shared machines: a Linux machine that belongs to the log, not to a device.
//!
//! A shared machine is a topic, `vm/<name>`, whose state is the machine's head: a checkpoint that
//! every member agrees on. It runs only when someone asks it to do something, and nobody owns it:
//!
//! - **Requests** (`request`) are signed by whoever sends them and wait in order. A request runs a
//!   command (`argv` or a shell `cmd`, with stdin, cwd and env) as the requester's own account in
//!   the machine (`guestAccountName` of their principal), so the machine's users are the log's members.
//! - **Runners** are any members' devices. A runner claims the next request (`claim`, settled by the
//!   sequencer, so two devices never run the same request), restores the head, runs the request
//!   with the tape recording (`tape.mjs`), and posts the new head with the tape and the result
//!   (`advance`). By default the requester's own device runs its request (`execShared`): nothing
//!   runs between requests, and the machine's time passes only while it works.
//! - **Checking**: a tape replays to the same machine on any core, so any member can check a
//!   transition (`verifySharedTransition`) and record that it did (`attest`).
//! - **Sharing**: a shared machine mounts the same drive as every other machine of the log (the
//!   `vfs` topic at `/mnt`), the same SQL database and the same control files. Its writes to the
//!   drive are signed by the runner, like any machine's.

import { bytesToHex, decodeUtf8, sha256Sync, utf8 } from '../../os-runtime/src/bytes.mjs'
import { getCasBlob, putCasBlob } from '../../riscv-core/ts/index.mjs'
import { describeMemberFromApp, guestAccountName } from '../../sandbox/src/ssh-server.mjs'
import { TapedMachine } from './machine.mjs'
import { getTape, putTape, verifyTransition } from './tape.mjs'

export const SHARED_MACHINE_FORMAT = 'chronolog-shared-machine/v1'
const NAME_RE = /^[a-z][a-z0-9-]{0,62}$/u
export const sharedMachineTopic = name => {
  if (!NAME_RE.test(String(name))) throw new Error(`VM_NAME_INVALID:${name} (lowercase letters, digits and dashes)`)
  return `vm/${name}`
}

/** Output up to this size is kept in the log; larger output is a CAS blob the result names. */
const INLINE_OUTPUT_BYTES = 32 * 1024

/** The `vm/<name>` program. Plain JSON state, cheap to fold: the machine itself lives in CAS. */
export const SHARED_MACHINE_SOURCE = `const HEX = /^[0-9a-f]{64}$/;
const FORMAT = ${JSON.stringify(SHARED_MACHINE_FORMAT)};
const KEEP_RESULTS = 64;
const MAX_PENDING = 1024;
const MAX_CLAIM_MS = 30 * 60 * 1000;
const fail = (code, detail) => ({ ok: false, code: 'vm:' + code, detail: String(detail || code) });
const empty = () => ({ format: FORMAT, machine: null, head: null, nextSeq: 1, pending: {}, claims: {}, results: {}, attestations: {} });
const isRoots = r => r && HEX.test(r.checkpointRoot) && HEX.test(r.ramRoot) && HEX.test(r.deviceSnapRoot);
const roots = r => ({ checkpointRoot: r.checkpointRoot, ramRoot: r.ramRoot, deviceSnapRoot: r.deviceSnapRoot });
function checkRequest(r) {
  if (!r || typeof r !== 'object') return 'a request is an object';
  if (r.kind !== 'exec') return 'kind must be exec';
  const hasArgv = Array.isArray(r.argv) && r.argv.length > 0 && r.argv.length <= 256 && r.argv.every(a => typeof a === 'string' && a.length <= 65536);
  const hasCmd = typeof r.cmd === 'string' && r.cmd.length > 0 && r.cmd.length <= 65536;
  if (hasArgv === hasCmd) return 'exactly one of argv or cmd';
  if (r.stdin !== undefined && (typeof r.stdin !== 'string' || r.stdin.length > 1398104)) return 'stdin is base64 of at most 1 MiB';
  if (r.cwd !== undefined && (typeof r.cwd !== 'string' || r.cwd.length > 4096)) return 'cwd is a path';
  if (r.env !== undefined && (typeof r.env !== 'object' || r.env === null || Array.isArray(r.env) || Object.keys(r.env).length > 128 || Object.values(r.env).some(v => typeof v !== 'string'))) return 'env maps names to strings';
  if (r.timeoutMs !== undefined && !(Number.isSafeInteger(r.timeoutMs) && r.timeoutMs > 0 && r.timeoutMs <= 600000)) return 'timeoutMs is 1..600000';
  return null;
}
function prune(s) {
  const seqs = Object.keys(s.results).map(Number).sort((a, b) => a - b);
  for (const seq of seqs.slice(0, Math.max(0, seqs.length - KEEP_RESULTS))) { delete s.results[seq]; delete s.attestations[seq]; }
}
export default {
  reduce(state, tx) {
    const s = state && state.format === FORMAT ? JSON.parse(JSON.stringify(state)) : empty();
    const input = tx.payload || {};
    const at = tx.authorTimestampMs;
    if (tx.intent === 'create') {
      if (s.machine) return fail('exists', 'this machine was created already');
      if (!isRoots(input.base)) return fail('invalid', 'base names a checkpoint: { checkpointRoot, ramRoot, deviceSnapRoot }');
      if (typeof input.arch !== 'string' || !Number.isSafeInteger(input.ramSize)) return fail('invalid', 'arch and ramSize');
      s.machine = { arch: input.arch, ramSize: input.ramSize, createdBy: tx.author, createdAtMs: at, ...(typeof input.image === 'string' ? { image: input.image.slice(0, 256) } : {}) };
      s.head = { seq: 0, ...roots(input.base), atMs: at };
      return { ok: true, state: s, events: [{ type: 'vm.created', payload: { head: s.head } }] };
    }
    if (!s.machine) return fail('not_created', 'create the machine first');
    if (tx.intent === 'request') {
      const problem = checkRequest(input.request);
      if (problem) return fail('invalid', problem);
      if (Object.keys(s.pending).length >= MAX_PENDING) return fail('busy', 'too many requests waiting');
      const seq = s.nextSeq++;
      s.pending[seq] = { seq, author: tx.author, atMs: at, operationId: tx.operationId || null, request: input.request };
      return { ok: true, state: s, events: [{ type: 'vm.requested', payload: { seq } }] };
    }
    const next = s.head.seq + 1;
    if (tx.intent === 'claim') {
      if (input.seq !== next || !s.pending[next]) return fail('not_next', 'claim the next waiting request: ' + next);
      const held = s.claims[next];
      if (held && held.runner !== tx.author && held.untilMs > at) return fail('claimed', 'request ' + next + ' is claimed until ' + held.untilMs);
      const forMs = Number.isSafeInteger(input.forMs) && input.forMs > 0 ? Math.min(input.forMs, MAX_CLAIM_MS) : 120000;
      s.claims[next] = { runner: tx.author, untilMs: at + forMs };
      return { ok: true, state: s };
    }
    if (tx.intent === 'advance') {
      if (input.seq !== next || !s.pending[next]) return fail('not_next', 'advance the next waiting request: ' + next);
      const held = s.claims[next];
      if (held && held.runner !== tx.author && held.untilMs > at) return fail('claimed', 'request ' + next + ' is claimed by another runner');
      if (input.from !== s.head.checkpointRoot) return fail('stale', 'the transition starts from ' + input.from + ', the head is ' + s.head.checkpointRoot);
      if (!isRoots(input.to) || !HEX.test(input.tape)) return fail('invalid', 'to names a checkpoint and tape a CAS hash');
      const r = input.result || {};
      if (!Number.isSafeInteger(r.exitCode)) return fail('invalid', 'result.exitCode');
      const request = s.pending[next];
      s.results[next] = { seq: next, author: request.author, operationId: request.operationId, runner: tx.author, atMs: at, from: s.head.checkpointRoot, fromRoots: { ramRoot: s.head.ramRoot, deviceSnapRoot: s.head.deviceSnapRoot }, to: roots(input.to), tape: input.tape, result: r };
      s.head = { seq: next, ...roots(input.to), atMs: at };
      delete s.pending[next];
      delete s.claims[next];
      prune(s);
      return { ok: true, state: s, events: [{ type: 'vm.advanced', payload: { seq: next, head: s.head } }] };
    }
    if (tx.intent === 'attest') {
      const done = s.results[input.seq];
      if (!done) return fail('unknown', 'no recent transition ' + input.seq);
      if (typeof input.ok !== 'boolean') return fail('invalid', 'ok is a boolean');
      s.attestations[input.seq] = { ...(s.attestations[input.seq] || {}), [tx.author]: { ok: input.ok, atMs: at, ...(input.ok ? {} : { ramRoot: String(input.ramRoot || ''), deviceSnapRoot: String(input.deviceSnapRoot || '') }) } };
      return { ok: true, state: s, events: [{ type: 'vm.attested', payload: { seq: input.seq, ok: input.ok } }] };
    }
    return fail('unknown_command', tx.intent);
  },
  query(state, input) {
    const s = state && state.format === FORMAT ? state : empty();
    const q = input && input.query;
    const args = (input && input.arguments) || {};
    if (q === 'head') return s.head;
    if (q === 'next') return s.head ? s.pending[s.head.seq + 1] || null : null;
    if (q === 'result') return s.results[args.seq] || null;
    if (q === 'find') {
      for (const r of Object.values(s.results)) if (r.operationId === args.operationId) return { status: 'done', seq: r.seq, result: r };
      for (const p of Object.values(s.pending)) if (p.operationId === args.operationId) return { status: 'waiting', seq: p.seq, claim: s.claims[p.seq] || null };
      return null;
    }
    if (q === 'status') return { machine: s.machine, head: s.head, waiting: Object.keys(s.pending).length, claims: s.claims };
    return s;
  },
};`

/** Bind `vm/<name>` and create the machine from a checkpoint (`base`) already in the log's CAS. */
export async function createSharedMachine(app, { name, base, arch = 'riscv64', ramSize, image = null, domain = 'os' }) {
  const topic = sharedMachineTopic(name)
  const module = `cas:sha256-${await app.cas.put(utf8(SHARED_MACHINE_SOURCE), [], 'public')}`
  const bound = await app.session.bindTopic({ domain, topic, module, initialState: null })
  if (!bound.ok) throw new Error(`VM_BIND_REFUSED:${topic}:${bound.code ?? 'refused'}`)
  await app.session.publishContent([base.checkpointRoot])
  const created = await (await app.write(topic, 'create', { base: rootsOf(base), arch, ramSize, ...(image ? { image } : {}) })).finalized()
  if (created.outcome !== 'accepted') throw new Error(`VM_CREATE_REJECTED:${created.rejectionCode}`)
  await app.sync()
  return { topic, head: await app.query(topic, { query: 'head' }) }
}

/** A device key as a guest account's principal: as is when short, else a digest (post-quantum keys are kilobytes). */
export const guestPrincipal = key => (/^[A-Za-z0-9_.-]{1,128}$/u.test(key) ? key : `key-${bytesToHex(sha256Sync(utf8(key))).slice(0, 40)}`)

const rootsOf = c => ({ checkpointRoot: c.checkpointRoot, ramRoot: c.ramRoot, deviceSnapRoot: c.deviceSnapRoot })

/** Ask a shared machine to run a command. Returns `{ operationId }`; the reply comes with `waitForResult`. */
export async function requestSharedExec(app, { name, cmd = null, argv = null, stdin = null, cwd = null, env = null, timeoutMs = null, operationId = null }) {
  const topic = sharedMachineTopic(name)
  const request = {
    kind: 'exec',
    ...(argv ? { argv } : { cmd }),
    ...(stdin !== null ? { stdin: Buffer.from(stdin).toString('base64') } : {}),
    ...(cwd !== null ? { cwd } : {}),
    ...(env !== null ? { env } : {}),
    ...(timeoutMs !== null ? { timeoutMs } : {}),
  }
  const id = operationId ?? `vm-req:${bytesToHex(sha256Sync(utf8(`${topic}:${Date.now()}:${Math.random()}`))).slice(0, 48)}`
  if (!(await app.query(topic, { query: 'status' }).catch(() => null))?.machine) await app.sync()
  const op = await app.write(topic, 'request', { request }, { operationId: id })
  const outcome = await op.materialized()
  if (outcome.outcome !== 'accepted') throw new Error(`VM_REQUEST_REJECTED:${outcome.rejectionCode}`)
  return { operationId: id, topic }
}

/** Read a finished request's reply: `{ seq, exitCode, stdout, stderr, runner }` (output decoded from CAS when large). */
export async function readSharedResult(app, done) {
  const r = done.result.result
  const text = async (inline, ref) => {
    if (typeof inline === 'string') return inline
    if (!ref) return ''
    await app.session.fetchContent([ref]).catch(() => {})
    const bytes = await getCasBlob(app.cas, ref)
    return bytes ? decodeUtf8(bytes) : ''
  }
  return {
    seq: done.seq,
    exitCode: r.exitCode,
    stdout: await text(r.stdout, r.stdoutRef),
    stderr: await text(r.stderr, r.stderrRef),
    runner: done.result.runner,
    tape: done.result.tape,
  }
}

/** Wait until a request has run; syncs with the log while waiting. */
export async function waitForResult(app, { name, operationId, timeoutMs = 120_000, pollMs = 100 }) {
  const topic = sharedMachineTopic(name)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await app.query(topic, { query: 'find', arguments: { operationId } })
    if (found?.status === 'done') return readSharedResult(app, found)
    if (Date.now() > deadline) throw new Error(`VM_RESULT_TIMEOUT:${operationId}:${found?.status ?? 'unknown'}`)
    await new Promise(r => setTimeout(r, pollMs))
    await app.sync()
  }
}

/**
 * Runs a shared machine's waiting requests on this device. `runPending()` runs them in order until
 * none waits (or another device holds the next one), then leaves the machine warm for `keepWarmMs`
 * so a following request skips the restore; `close()` ends it.
 */
export class SharedMachineRunner {
  constructor({ app, name, machineOptions = {}, claimMs = 120_000, keepWarmMs = 30_000 }) {
    this.app = app
    this.name = name
    this.topic = sharedMachineTopic(name)
    this.machineOptions = machineOptions
    this.claimMs = claimMs
    this.keepWarmMs = keepWarmMs
    this.machine = null
    this.machineAt = null // checkpointRoot the warm machine's current tape starts from
    this._coolTimer = null
    this._running = null
  }

  /** Run every waiting request this device can claim. Returns the replies it produced. */
  runPending() {
    this._running ??= this._runPending().finally(() => { this._running = null })
    return this._running
  }

  async _runPending() {
    const done = []
    for (;;) {
      await this.app.sync()
      const next = await this.app.query(this.topic, { query: 'next' })
      if (!next) break
      const head = await this.app.query(this.topic, { query: 'head' })
      const claim = await (await this.app.write(this.topic, 'claim', { seq: next.seq, forMs: this.claimMs })).finalized()
      if (claim.outcome !== 'accepted') break // another runner has it
      const r = await this._run(head, next)
      if (r) done.push(r)
    }
    this._scheduleCool()
    return done
  }

  async _machineAt(head) {
    clearTimeout(this._coolTimer)
    if (this.machine && this.machineAt === head.checkpointRoot) return this.machine
    await this._closeMachine()
    await this.app.session.fetchContent([head.checkpointRoot])
    const status = await this.app.query(this.topic, { query: 'status' })
    const vm = new TapedMachine({
      id: `${this.topic}@${head.seq}`,
      app: this.app,
      arch: status.machine.arch,
      ramSize: status.machine.ramSize,
      timeWarp: true,
      ...this.machineOptions,
    })
    vm.startAfterRestore = true
    await vm.start({ checkpointRoot: head.checkpointRoot })
    this.machine = vm
    this.machineAt = head.checkpointRoot
    return vm
  }

  async _run(head, next) {
    const vm = await this._machineAt(head)
    const req = next.request
    let result
    try {
      // The requester's own account, as on every machine of the log: keyed by their account id
      // (one account across their devices), named after the name they chose
      const who = (await describeMemberFromApp(this.app)(next.author)) ?? {}
      const { user } = await vm.ensureGuestAccount({
        principal: who.accountId ?? guestPrincipal(next.author),
        name: guestAccountName(who.displayName, next.author),
        displayName: who.displayName ?? null,
      })
      const r = await vm.exec({
        ...(req.argv ? { argv: req.argv } : { cmd: req.cmd }),
        ...(req.stdin ? { stdin: Buffer.from(req.stdin, 'base64') } : {}),
        ...(req.cwd ? { cwd: req.cwd } : {}),
        env: req.env ?? {},
        timeoutMs: req.timeoutMs ?? 60_000,
        user,
      })
      result = { exitCode: r.exitCode ?? (r.ok ? 0 : 1), user, ...(await this._output('stdout', r.stdout ?? '')), ...(await this._output('stderr', r.stderr ?? '')) }
    } catch (e) {
      result = { exitCode: 125, stdout: '', stderr: `chronolog: the request did not run: ${e?.message ?? e}\n` }
    }
    // End this request's tape at the new head and start the next one there (the machine stays warm)
    const { checkpoint: to, entries } = await vm.checkpointAndRotateTape({ label: `${this.topic}#${next.seq}` })
    const tape = await putTape(this.app.cas, entries)
    const published = [to.checkpointRoot, tape, ...[result.stdoutRef, result.stderrRef].filter(Boolean)]
    await this.app.session.publishContent(published)
    const advanced = await (await this.app.write(this.topic, 'advance', {
      seq: next.seq, from: head.checkpointRoot, to: rootsOf(to), tape, result,
    })).finalized()
    if (advanced.outcome !== 'accepted') {
      await this._closeMachine() // the log moved on without this run: the warm machine is not the head
      return null
    }
    this.machineAt = to.checkpointRoot
    return { seq: next.seq, ...result, tape, to: rootsOf(to) }
  }

  async _output(stream, text) {
    const bytes = utf8(text)
    if (bytes.byteLength <= INLINE_OUTPUT_BYTES) return { [stream]: text }
    const ref = await putCasBlob(this.app.cas, bytes)
    return { [`${stream}Ref`]: ref, [`${stream}Bytes`]: bytes.byteLength }
  }

  _scheduleCool() {
    clearTimeout(this._coolTimer)
    if (!this.machine) return
    this._coolTimer = setTimeout(() => { void this._closeMachine() }, this.keepWarmMs)
    this._coolTimer.unref?.()
  }

  async _closeMachine() {
    clearTimeout(this._coolTimer)
    const vm = this.machine
    this.machine = null
    this.machineAt = null
    if (vm) await vm.close().catch(() => {})
  }

  async close() {
    await this._running?.catch(() => {})
    await this._closeMachine()
  }
}

const runners = new WeakMap()
/** This device's runner for a shared machine (one per session and machine). */
export function sharedMachineRunner(app, name, options = {}) {
  let byName = runners.get(app)
  if (!byName) runners.set(app, byName = new Map())
  if (!byName.has(name)) byName.set(name, new SharedMachineRunner({ app, name, ...options }))
  return byName.get(name)
}

/**
 * Run a command on a shared machine and return its reply. Unless `run: false`, this device runs
 * waiting requests itself when no other runner has them (so a machine needs no always-on host).
 */
export async function execShared(app, { name, run = true, timeoutMs = 120_000, runner = null, ...request }) {
  const { operationId } = await requestSharedExec(app, { name, ...request })
  if (run) await (runner ?? sharedMachineRunner(app, name)).runPending()
  return waitForResult(app, { name, operationId, timeoutMs })
}

/**
 * Check transition `seq` of a shared machine by replaying its tape from the previous head on a fresh
 * core, and record the verdict on the log (`attest`) unless `attest: false`.
 */
export async function verifySharedTransition(app, { name, seq, attest = true }) {
  const topic = sharedMachineTopic(name)
  const t = await app.query(topic, { query: 'result', arguments: { seq } })
  if (!t) throw new Error(`VM_TRANSITION_UNKNOWN:${topic}#${seq}`)
  await app.session.fetchContent([t.from, t.tape, t.to.checkpointRoot])
  const entries = await getTape(app.cas, t.tape)
  const verdict = await verifyTransition({ cas: app.cas, from: t.from, entries, expect: t.to })
  if (attest) {
    const recorded = await (await app.write(topic, 'attest', { seq, ok: verdict.ok, ...(verdict.ok ? {} : { ramRoot: verdict.ramRoot, deviceSnapRoot: verdict.deviceSnapRoot }) })).finalized()
    if (recorded.outcome !== 'accepted') throw new Error(`VM_ATTEST_REJECTED:${recorded.rejectionCode}`)
  }
  return verdict
}
