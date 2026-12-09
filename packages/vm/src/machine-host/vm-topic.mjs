//! The `vm/<name>` topic: a shared machine as a durable reducer. It sleeps as state (a checkpoint)
//! and wakes only for a command: `run` asks `chronolog:derive` for the command's output (the
//! binding's descriptor run on the machine, the command and the drive as it is), which a replica
//! takes from an eligible claim valid for its drive or computes itself, and the same fact's `vfs`
//! part (`applyFrom`) applies the drive writes the command made.
//!
//! Commands:
//! - `init { machine }`: the machine to start from (a `chronolog-machine/v1` state).
//! - `run { command, maxCycles? }`: one command (`{ cmd | argv, stdin?, cwd?, env?, name? }`),
//!   run as the signer's own Linux account: its principal is the fact's author (`guestPrincipal`,
//!   as desktops name it), never what the command says, so no member can act as another. `name`
//!   only suggests the account's login name when it is first created.
//!   A command past its cycle budget is rejected and changes nothing.

import { derive } from 'chronolog:derive'
import { sha256 } from 'chronolog:crypto'

/** The principal a guest account records for an id (packages/sandbox `guestPrincipal`). */
export function guestPrincipal(id) {
  const text = String(id)
  return /^[A-Za-z0-9_.-]{1,128}$/u.test(text) ? text : `sha256-${sha256(text)}`
}

export const VM_TOPIC_FORMAT = 'chronolog-vm/v1'
const DEFAULT_MAX_CYCLES = 20_000_000_000

function descriptorOf(ctx) {
  const list = ctx.config && ctx.config.derive && ctx.config.derive.descriptors
  return Array.isArray(list) && typeof list[0] === 'string' ? list[0] : null
}

export default {
  reduce(state, tx, ctx) {
    const input = tx.payload && typeof tx.payload === 'object' ? tx.payload : {}
    const action = typeof tx.intent === 'string' ? tx.intent : input.action
    if (action === 'init') {
      if (state !== null && state !== undefined) return { ok: false, code: 'vm:already_initialized' }
      if (!input.machine || input.machine.format !== 'chronolog-machine/v1') return { ok: false, code: 'vm:invalid_machine' }
      return { ok: true, state: { format: VM_TOPIC_FORMAT, drive: typeof input.drive === 'string' ? input.drive : 'vfs', machine: input.machine, commands: 0, last: null, driveOutput: null } }
    }
    if (action === 'run') {
      if (state === null || state === undefined) return { ok: false, code: 'vm:not_initialized' }
      const fn = descriptorOf(ctx)
      if (fn === null) return { ok: false, code: 'vm:no_descriptor' }
      if (!input.command || typeof input.command !== 'object') return { ok: false, code: 'vm:invalid_command' }
      const { account: _ignored, name, ...rest } = input.command
      const command = { ...rest, account: { principal: guestPrincipal(tx.author), ...(typeof name === 'string' ? { name } : {}) } }
      const maxCycles = Number.isSafeInteger(input.maxCycles) && input.maxCycles > 0 ? Math.min(input.maxCycles, DEFAULT_MAX_CYCLES) : DEFAULT_MAX_CYCLES
      const out = derive({
        fn,
        inputs: { machine: state.machine, command, timeMs: tx.authorTimestampMs, author: tx.author, opId: tx.opId, maxCycles },
        context: ctx.topic(state.drive),
      })
      if (out.rejected !== undefined) return { ok: false, code: `vm:${out.rejected}` }
      return {
        ok: true,
        state: {
          ...state,
          machine: out.machine,
          commands: state.commands + 1,
          last: { opId: tx.opId, result: out.result, cycles: out.cycles },
          driveOutput: { opId: tx.opId, commands: out.commands },
        },
      }
    }
    return { ok: false, code: 'vm:unknown_command' }
  },
  query(state) {
    return state ?? null
  },
}
