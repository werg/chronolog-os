//! One machine command, run to its end inside a single invocation: the pump that steps the pinned
//! machine, serves its 9P requests from the drive, and holds the `chronolog-execd` conversation.
//!
//! Everything the run depends on is an argument: the machine (opened from its checkpoint), the
//! drive as the command found it, the device state the last command left, the command and its time.
//! No clock: guest time advances only by the guest's own cycles and, when it idles, straight to its
//! next timer. The run ends at the first idle moment after the answer with nothing in flight, so the
//! checkpoint it leaves is quiet; or, past the command's cycle budget, it is rejected.

import { base64Decode, utf8Decode } from './bytes.mjs'
import { decodeVsock, ExecCall, refuse } from './exec.mjs'
import { NinePServer } from './server.mjs'
/** @import { MachineStepResult } from '@chronolog/materializer' */
/** @import { Drive } from './drive.mjs' */
/** @import { ExecRequest } from './exec.mjs' */
/** @import { LogPort } from './log-port.mjs' */
/** @import { MachineUser, NineDeviceState, UserReads } from './server.mjs' */

/**
 * Where a command's caches go unless it says otherwise: the run's own memory (`/tmp`), never the
 * drive. A home is on the drive, so a cache under `~` would land in the log, cost every replica its
 * bytes, and make a command depend on another's cache writes. A session keeps its /tmp, so its
 * caches stay warm from one command to the next.
 */
export function cacheEnv(/** @type {string | null | undefined} */ user) {
  const dir = `/tmp/.cache-${user ?? 'root'}`
  return {
    XDG_CACHE_HOME: dir,
    PIP_CACHE_DIR: `${dir}/pip`,
    PYTHONPYCACHEPREFIX: `${dir}/pycache`,
    npm_config_cache: `${dir}/npm`,
    YARN_CACHE_FOLDER: `${dir}/yarn`,
    GOCACHE: `${dir}/go-build`,
  }
}

const STEP_CYCLES = 10_000_000
const IDLE_TICK = 50_000
const FIRST_PORT = 40_000

/**
 * The open `chronolog:machine` a run steps (`@chronolog/materializer`'s machine shim).
 * @typedef {{
 *   step(maxCycles: number, advanceMtime: number): MachineStepResult,
 *   read9p(): Uint8Array,
 *   complete9p(reply: Uint8Array): void,
 *   vsockPush(packet: Uint8Array): void,
 *   vsockDrain(): Uint8Array[],
 *   uart(): Uint8Array,
 *   checkpoint(): { snapshot: string, ramRoot: string | null },
 *   close(): void,
 * }} HostedMachine
 */
/** @typedef {{ ninep: NineDeviceState, nextPort: number }} DeviceState what one command leaves the next, besides the machine's memory */
/**
 * @typedef {object} MachineCommand
 * @property {string[]} [argv]
 * @property {string} [cmd]
 * @property {string} [stdin] base64
 * @property {string} [cwd]
 * @property {Record<string, string>} [env]
 * @property {number} [timeoutMs]
 * @property {string} [name]
 * @property {MachineUser} [account]
 */
/** @typedef {{ exitCode?: number, stdout: string, stderr: string, user?: string }} CommandResult */
/**
 * @typedef {{ rejected: string, cycles: number, users: UserReads, console?: string, result?: undefined, device?: undefined }
 *   | { rejected?: undefined, console?: undefined, result: CommandResult, device: DeviceState | null, cycles: number, users: UserReads }} RunOutcome
 */
/** @typedef {Omit<MachineStepResult, 'kind'> & { kind: MachineStepResult['kind'] | 'io' }} Stop the last step; `io` once its request is served */

/**
 * @typedef {object} RunCommandOptions
 * @property {Pick<HostedMachine, 'step' | 'read9p' | 'complete9p' | 'vsockPush' | 'vsockDrain'>} machine
 * @property {Drive} drive
 * @property {readonly MachineUser[]} [users]
 * @property {LogPort | null} [log]
 * @property {DeviceState | null} [device]
 * @property {MachineCommand} command
 * @property {number} timeMs
 * @property {number} maxCycles
 * @property {boolean} [keep]
 */
/**
 * `machine`: an open `chronolog:machine` (step, read9p, complete9p, vsockPush, vsockDrain).
 * `device`: what the last command left (`{ ninep, nextPort }`) or null.
 * `users`: the machine's users (`[{ principal, user, uid }]`), which it looks up through the share.
 * `log`: the command's way to the log (a `LogPort`), or null for none.
 * `command`: `{ argv | cmd, stdin?, cwd?, env?, timeoutMs?, account: { principal, user, uid } }`: the
 * command runs as `account.user`; `chronolog-execd` refuses one without an account (`EXEC_NO_ACCOUNT`).
 * Returns `{ result, device, cycles, users }` or `{ rejected, cycles, users }` (`users`: the lookups
 * it made, `UserTable.reads`).
 * @returns {RunOutcome}
 */
export function runCommand(/** @type {RunCommandOptions} */ { machine, drive, users = [], log = null, device = null, command, timeMs, maxCycles, keep = true }) {
  const server = new NinePServer({ drive, timeMs, state: device?.ninep ?? null, users, log })
  let nextPort = device?.nextPort ?? FIRST_PORT
  /** @type {Uint8Array[]} */
  const rx = []
  const send = (/** @type {Uint8Array} */ pkt) => { rx.push(pkt) }
  /** @type {ExecCall[]} */
  const calls = []
  const user = command.account?.user ?? null
  const begin = (/** @type {ExecRequest} */ request) => {
    const call = new ExecCall({ localPort: nextPort, request, send })
    nextPort = nextPort >= 60_000 ? FIRST_PORT : nextPort + 1
    calls.push(call)
  }
  const execRequest = () => /** @type {ExecRequest} */ ({
    op: 'exec',
    ...(command.argv ? { argv: command.argv } : { cmd: command.cmd ?? '' }),
    env: { ...cacheEnv(user), ...command.env },
    ...(command.cwd ? { cwd: command.cwd } : {}),
    // The guest learns the user, never the account behind it
    ...(command.account ? { account: { user: command.account.user, uid: command.account.uid } } : {}),
    ...(command.stdin ? { stdinB64: command.stdin } : {}),
    timeoutMs: command.timeoutMs ?? 600_000,
  })
  begin(execRequest())

  const start = machine.step(0, 0).cycles
  /** @type {Stop | null} */
  let last = null
  for (;;) {
    while (rx.length > 0) machine.vsockPush(/** @type {Uint8Array} */ (rx.shift()))
    const current = calls[calls.length - 1]
    if (current.done && last !== null && last.kind === 'wfi' && rx.length === 0) break
    const used = (last?.cycles ?? start) - start
    if (used >= maxCycles) return { rejected: 'out_of_fuel', cycles: used, users: server.users.reads }
    let advance = 0
    if (last !== null && last.kind === 'wfi') {
      const wake = last.wakeAtMtime
      advance = wake !== null && wake !== undefined && wake > last.mtime ? wake : last.mtime + IDLE_TICK
    }
    const res = machine.step(Math.min(STEP_CYCLES, maxCycles - used), advance)
    last = res
    if (res.kind === 'virtioMmio9p') {
      machine.complete9p(server.handleFrame(machine.read9p()))
      last = { ...res, kind: 'io' }
    } else if (res.kind === 'virtioMmioVsock') {
      for (const raw of machine.vsockDrain()) {
        const p = decodeVsock(raw)
        if (p === null || p.type !== 1) continue
        const call = calls.find(c => c.localPort === p.dstPort && !c.done)
        if (call !== undefined && p.srcPort === 2000) call.onPacket(p)
        else if (!(call === undefined && calls.some(c => c.localPort === p.dstPort))) refuse(p, send)
      }
      last = { ...res, kind: 'io' }
    } else if (res.kind === 'halted' || res.kind === 'fatal') {
      throw new Error(`MACHINE_STOPPED:${res.kind}`)
    }
  }

  const code = server.flush()
  if (code !== null) return { rejected: `drive:${code}`, cycles: (last?.cycles ?? start) - start, users: server.users.reads }
  const final = calls[calls.length - 1]
  /** @type {CommandResult} */
  let result
  if (final.error) result = { exitCode: 125, stdout: '', stderr: `chronolog: ${final.error.message}\n` }
  else if (!final.answer?.ok) result = { exitCode: 125, stdout: '', stderr: `chronolog: ${final.answer?.error ?? 'failed'}\n` }
  else {
    result = {
      exitCode: final.answer.exitCode,
      stdout: utf8Decode(base64Decode(final.answer.stdoutB64 ?? '')),
      stderr: utf8Decode(base64Decode(final.answer.stderrB64 ?? '')),
    }
  }
  if (user) result.user = user
  return { result, device: keep ? { ninep: server.exportState(), nextPort } : null, cycles: (last?.cycles ?? start) - start, users: server.users.reads }
}

/** What the image's init prints on the console once Alpine is up and `chronolog-execd` is starting. */
export const READY_MARKER = 'CHRONOLOG_ALPINE_READY'
/** Guest cycles between attempts to reach `chronolog-execd` while it is still binding its port. */
const EXECD_RETRY_CYCLES = 20_000_000
const CONSOLE_KEPT = 8192

/**
 * @typedef {object} BootMachineOptions
 * @property {Pick<HostedMachine, 'step' | 'read9p' | 'complete9p' | 'vsockPush' | 'vsockDrain' | 'uart'>} machine
 * @property {Drive} drive
 * @property {readonly MachineUser[]} [users]
 * @property {LogPort | null} [log]
 * @property {number} timeMs
 * @property {number} maxCycles
 */
/**
 * Boot a fresh machine (opened with `open({ boot })`) to the point every command starts from: Linux
 * up, the drive mounted, `chronolog-execd` answering. Steps it, serving 9P from the drive and
 * refusing vsock connections, until the console says `READY_MARKER`; then asks execd for a ping,
 * again every `EXECD_RETRY_CYCLES` until it answers; then runs on to the first quiet moment, so
 * the checkpoint is idle. Deterministic like a command: guest time moves only by its own cycles.
 * Returns `{ result, device, cycles, users }` (`result.stdout`: the console's last bytes) or
 * `{ rejected, cycles, console }`.
 * @returns {RunOutcome}
 */
export function bootMachine(/** @type {BootMachineOptions} */ { machine, drive, users = [], log = null, timeMs, maxCycles }) {
  const server = new NinePServer({ drive, timeMs, state: null, users, log })
  let nextPort = FIRST_PORT
  /** @type {Uint8Array[]} */
  const rx = []
  const send = (/** @type {Uint8Array} */ pkt) => { rx.push(pkt) }
  /** @type {ExecCall | null} */
  let call = null
  let callAt = 0
  let console = ''
  let ready = false
  const start = machine.step(0, 0).cycles
  /** @type {Stop | null} */
  let last = null
  const used = () => (last?.cycles ?? start) - start
  for (;;) {
    while (rx.length > 0) machine.vsockPush(/** @type {Uint8Array} */ (rx.shift()))
    const out = machine.uart()
    if (out.byteLength > 0) {
      console = (console + utf8Decode(out)).slice(-CONSOLE_KEPT)
      if (!ready && console.includes(READY_MARKER)) ready = true
    }
    if (ready) {
      const now = last?.cycles ?? start
      if (call !== null && call.done && !call.error && call.answer?.ok) {
        if (last !== null && last.kind === 'wfi' && rx.length === 0) break
      } else if (call === null || (call.done && now - callAt >= EXECD_RETRY_CYCLES) || (!call.done && now - callAt >= 4 * EXECD_RETRY_CYCLES)) {
        call = new ExecCall({ localPort: nextPort, request: { op: 'ping' }, send })
        callAt = now
        nextPort += 1
      }
    }
    if (used() >= maxCycles) return { rejected: ready ? 'execd_unreachable' : 'boot_out_of_fuel', cycles: used(), console, users: server.users.reads }
    let advance = 0
    if (last !== null && last.kind === 'wfi') {
      const wake = last.wakeAtMtime
      advance = wake !== null && wake !== undefined && wake > last.mtime ? wake : last.mtime + IDLE_TICK
    }
    const res = machine.step(Math.min(STEP_CYCLES, maxCycles - used()), advance)
    last = res
    if (res.kind === 'virtioMmio9p') {
      machine.complete9p(server.handleFrame(machine.read9p()))
      last = { ...res, kind: 'io' }
    } else if (res.kind === 'virtioMmioVsock') {
      for (const raw of machine.vsockDrain()) {
        const p = decodeVsock(raw)
        if (p === null || p.type !== 1) continue
        if (call !== null && p.dstPort === call.localPort && p.srcPort === 2000 && !call.done) call.onPacket(p)
        else if (call === null || p.dstPort !== call.localPort) refuse(p, send)
      }
      last = { ...res, kind: 'io' }
    } else if (res.kind === 'halted' || res.kind === 'fatal') {
      return { rejected: `boot_${res.kind}`, cycles: used(), console, users: server.users.reads }
    }
  }
  const code = server.flush()
  if (code !== null) return { rejected: `drive:${code}`, cycles: used(), console, users: server.users.reads }
  return {
    result: { exitCode: 0, stdout: console, stderr: '' },
    device: { ninep: server.exportState(), nextPort },
    cycles: used(),
    users: server.users.reads,
  }
}
