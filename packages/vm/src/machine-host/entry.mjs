//! The machine host's entry inside the reducer sandbox: the `riscv-linux-v1` derivation of one
//! machine command, and its validity check.
//!
//! Runs as the package `chronolog/machine-host`, granted `chronolog:machine` (the descriptor's
//! emulator) and `chronolog:crypto`, and reads and writes the drive through `chronolog/vfs` itself.
//!
//! - `derive({ inputs, context, emulator })`: run `inputs.command` on `inputs.machine` against the
//!   drive `context`: `{ output, reads }`. The output is the command's result and the drive commands
//!   it made, and the machine after it unless `inputs.keep` is false (a run whose machine nobody
//!   continues), or `{ rejected }`; `reads` is what it read of the drive.
//! - `query(context, { query: 'valid', reads })`: whether a drive state agrees with everything a run
//!   read, so the run's output is what running it against that state gives.

import { open } from 'chronolog:machine'
import { sha256 } from 'chronolog:crypto'
import { vfsComponent } from 'chronolog/vfs'
import { Drive, readsHold } from './drive.mjs'
import { runCommand } from './run.mjs'

export const MACHINE_STATE_FORMAT = 'chronolog-machine/v1'
const digest = s => sha256(s)

/** One machine command (see the module comment). */
export function runMachine({ inputs, context, emulator }) {
  const from = inputs.machine
  const m = open({ emulator, snapshot: from.snapshot, ramRoot: from.ramRoot, ramSize: from.ramSize, profile: from.profile ?? 1 })
  try {
    const drive = new Drive({ vfs: vfsComponent, state: context, digest, author: inputs.author, timeMs: inputs.timeMs, opId: inputs.opId })
    const out = runCommand({ machine: m, drive, device: from.device ?? null, command: inputs.command, timeMs: inputs.timeMs, maxCycles: inputs.maxCycles })
    if (out.rejected !== undefined) return { output: { rejected: out.rejected, cycles: out.cycles }, reads: drive.readSet() }
    const roots = inputs.keep === false ? null : m.checkpoint()
    return {
      output: {
        ...(roots === null ? {} : { machine: { format: MACHINE_STATE_FORMAT, snapshot: roots.snapshot, ramRoot: roots.ramRoot, ramSize: from.ramSize, profile: from.profile ?? 1, device: out.device } }),
        result: out.result,
        commands: drive.commands,
        cycles: out.cycles,
      },
      reads: drive.readSet(),
    }
  } finally {
    m.close()
  }
}

export default {
  derive(payload) {
    return runMachine(payload)
  },
  query(context, q) {
    if (q && q.query === 'valid') return readsHold(vfsComponent, context, q.reads, digest)
    return null
  },
}
