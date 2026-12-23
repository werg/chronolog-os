//! The machine host's entry inside the reducer sandbox: the `riscv-linux-v1` derivation of one
//! machine command, and its validity check.
//!
//! Runs as the package `chronolog/machine-host`, granted `chronolog:machine` (the descriptor's
//! emulator) and `chronolog:crypto`, and reads and writes the drive through `chronolog/vfs` itself.
//!
//! - `derive({ inputs, context: { drive, users }, emulator })`: run `inputs.command` on
//!   `inputs.machine` against the drive state `drive`, with the machine's users `users`:
//!   `{ output, reads }`. The output is the command's result and the drive commands it made, and the
//!   machine after it unless `inputs.keep` is false (a run whose machine nobody continues), and the
//!   writes it staged for other topics (`writes`, only of `inputs.writes`), or `{ rejected }`; `reads`
//!   is what it read of the drive, which users it looked up, and what it asked the log (the
//!   descriptor `queriesLog`: `ctx.query` is the asking reducer's view, see `log-port.mjs`).
//! - `derive({ inputs: { boot: { bundle, ramSize?, profile? }, ... } })`: make a machine instead of
//!   restoring one: boot the bundle (firmware, kernel, initrd, arguments; a page file in the store)
//!   on a fresh machine until Linux is up with the drive mounted and `chronolog-execd` answering
//!   (`bootMachine`), and give that machine as the output. How every image is made: Linux never
//!   runs anywhere but in a derivation.
//! - `query(context, { query: 'valid', reads })`: whether a context agrees with everything a run
//!   read, so the run's output is what running it in that context gives.

import { open } from 'chronolog:machine'
import { sha256 } from 'chronolog:crypto'
import { get as casGet, put as casPut } from 'chronolog:cas'
import { vfsComponent } from 'chronolog/vfs'
import { Drive, readsHold } from './drive.mjs'
import { bootMachine, runCommand } from './run.mjs'
import { userReadsHold } from './server.mjs'
import { LogPort, logReadsHold } from './log-port.mjs'
/** @import { VfsCommand } from './drive.mjs' */
/** @import { LogQuery, TopicWrites } from './log-port.mjs' */
/** @import { CommandResult, DeviceState, HostedMachine, MachineCommand } from './run.mjs' */
/** @import { MachineUser } from './server.mjs' */

export const MACHINE_STATE_FORMAT = 'chronolog-machine/v1'
const digest = (/** @type {string} */ s) => sha256(s)

const HEX_NIBBLE = (() => {
  const t = new Uint8Array(128)
  for (let i = 0; i < 10; i++) t[48 + i] = i
  for (let i = 0; i < 6; i++) { t[65 + i] = 10 + i; t[97 + i] = 10 + i }
  return t
})()

function hexToBytes(/** @type {string} */ hex) {
  const n = hex.length >>> 1
  const out = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    out[i] = (HEX_NIBBLE[hex.charCodeAt(i << 1)] << 4) | HEX_NIBBLE[hex.charCodeAt((i << 1) | 1)]
  }
  return out
}

const casPort = {
  /** @param {string} hash */
  get(hash) {
    const raw = casGet(hash)
    if (typeof raw !== 'string') return null
    const parsed = JSON.parse(raw)
    return typeof parsed?.bytesHex === 'string' ? { bytes: hexToBytes(parsed.bytesHex), links: parsed.links } : null
  },
  /**
   * @param {Uint8Array} bytes
   * @param {readonly string[]} [links]
   */
  put(bytes, links = []) {
    return casPut(bytes instanceof Uint8Array ? Array.from(bytes) : bytes, links)
  },
}

/**
 * A machine as a command leaves it, and the next starts from (RAM and device snapshot are CAS refs).
 * @typedef {object} MachineState
 * @property {string} format `MACHINE_STATE_FORMAT`
 * @property {string} snapshot
 * @property {string | null} ramRoot
 * @property {number} ramSize
 * @property {number} [profile]
 * @property {DeviceState | null} [device]
 */
/** @typedef {{ timeMs: number, author: string, opId: string, maxCycles: number }} RunFacts */
/** @typedef {RunFacts & { boot?: undefined, machine: MachineState, command: MachineCommand, keep?: boolean, writes?: string[] }} CommandInputs */
/** @typedef {RunFacts & { boot: { bundle: string, ramSize?: number, profile?: number }, machine?: undefined, command?: undefined, keep?: undefined, writes?: undefined }} BootInputs */
/** @typedef {{ drive: unknown, users: MachineUser[] }} DriveContext */
/**
 * @typedef {{ rejected: string, cycles: number, console?: string, machine?: undefined, result?: undefined, commands?: undefined, writes?: undefined }
 *   | { rejected?: undefined, console?: undefined, machine?: MachineState, result: CommandResult, commands: VfsCommand[], writes: TopicWrites, cycles: number }} MachineOutput
 */
/** @typedef {{ query: LogQuery }} DeriveContext */

/**
 * One machine command (see the module comment).
 * @param {{ inputs: CommandInputs | BootInputs, context: DriveContext, emulator: string }} payload
 * @param {DeriveContext} ctx
 * @returns {{ output: MachineOutput, reads: Record<string, unknown> }}
 */
export function runMachine({ inputs, context, emulator }, ctx) {
  if (inputs.boot) return bootImage({ inputs: /** @type {BootInputs} */ (inputs), context, emulator }, ctx)
  const from = inputs.machine
  const m = /** @type {HostedMachine} the granted machine has these members */ (open({ emulator, snapshot: from.snapshot, ramRoot: from.ramRoot, ramSize: from.ramSize, profile: from.profile ?? 1 }))
  try {
    const drive = new Drive({ vfs: vfsComponent, state: context.drive, digest, author: inputs.author, timeMs: inputs.timeMs, opId: inputs.opId })
    const log = new LogPort({ query: (topic, input) => ctx.query(topic, input), writes: inputs.writes ?? [], digest, cas: casPort })
    const keep = inputs.keep !== false
    const out = runCommand({ machine: m, drive, users: context.users, log, device: from.device ?? null, command: inputs.command, timeMs: inputs.timeMs, maxCycles: inputs.maxCycles, keep })
    const reads = { ...drive.readSet(), users: out.users, log: log.reads }
    if (out.rejected !== undefined) return { output: { rejected: out.rejected, cycles: out.cycles }, reads }
    const roots = keep ? m.checkpoint() : null
    return {
      output: {
        ...(roots === null ? {} : { machine: { format: MACHINE_STATE_FORMAT, snapshot: roots.snapshot, ramRoot: roots.ramRoot, ramSize: from.ramSize, profile: from.profile ?? 1, device: out.device } }),
        result: out.result,
        commands: drive.commands,
        writes: log.staged,
        cycles: out.cycles,
      },
      reads,
    }
  } finally {
    m.close()
  }
}

/**
 * A fresh machine booted from `inputs.boot` (see the module comment).
 * @param {{ inputs: BootInputs, context: DriveContext, emulator: string }} payload
 * @param {DeriveContext} ctx
 * @returns {{ output: MachineOutput, reads: Record<string, unknown> }}
 */
function bootImage({ inputs, context, emulator }, ctx) {
  const { bundle, ramSize = 256 * 1024 * 1024, profile = 1 } = inputs.boot
  const m = /** @type {HostedMachine} */ (open({ emulator, boot: bundle, ramSize, profile }))
  try {
    const drive = new Drive({ vfs: vfsComponent, state: context.drive, digest, author: inputs.author, timeMs: inputs.timeMs, opId: inputs.opId })
    const log = new LogPort({ query: (topic, input) => ctx.query(topic, input), writes: [], digest })
    const out = bootMachine({ machine: m, drive, users: context.users, log, timeMs: inputs.timeMs, maxCycles: inputs.maxCycles })
    const reads = { ...drive.readSet(), users: out.users, log: log.reads }
    if (out.rejected !== undefined) return { output: { rejected: out.rejected, cycles: out.cycles, console: out.console }, reads }
    const roots = m.checkpoint()
    return {
      output: {
        machine: { format: MACHINE_STATE_FORMAT, snapshot: roots.snapshot, ramRoot: roots.ramRoot, ramSize, profile, device: out.device },
        result: out.result,
        commands: drive.commands,
        writes: {},
        cycles: out.cycles,
      },
      reads,
    }
  } finally {
    m.close()
  }
}

export default {
  /**
   * @param {Parameters<typeof runMachine>[0]} payload
   * @param {DeriveContext} ctx
   */
  derive(payload, ctx) {
    return runMachine(payload, ctx)
  },
  /**
   * @param {DriveContext} context
   * @param {{ query?: string, reads?: { users?: unknown, log?: unknown } } | null} q
   * @param {DeriveContext} ctx
   */
  query(context, q, ctx) {
    if (q && q.query === 'valid') {
      return readsHold(vfsComponent, context.drive, q.reads, digest) && userReadsHold(context.users, q.reads?.users) &&
        logReadsHold((topic, input) => ctx.query(topic, input), q.reads?.log, digest)
    }
    return null
  },
}
