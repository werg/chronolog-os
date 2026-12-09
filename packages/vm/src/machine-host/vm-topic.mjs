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
//! Commands:
//! - `init { machine, drive? }`: the image every command starts from (a `chronolog-machine/v1` state).
//! - `run { command, session?, requires?: { step }, maxCycles? }`: one command
//!   (`{ cmd | argv, stdin?, cwd?, env?, name? }`), run as the signer's own Linux account: its
//!   principal is the fact's author (`guestPrincipal`, as desktops name it), never what the command
//!   says, so no member can act as another. `name` only suggests the account's login name when it
//!   is first created. A command past its cycle budget is rejected and changes nothing.
//! - `promote { session }`: the session's machine becomes the image (say, after installing packages).
//! - `image { machine }`: replace the image.
//! - `end { session }`: drop a session.

import { derive } from 'chronolog:derive'
import { sha256 } from 'chronolog:crypto'

/** The principal a guest account records for an id (packages/sandbox `guestPrincipal`). */
export function guestPrincipal(id) {
  const text = String(id)
  return /^[A-Za-z0-9_.-]{1,128}$/u.test(text) ? text : `sha256-${sha256(text)}`
}

export const VM_TOPIC_FORMAT = 'chronolog-vm/v2'
const DEFAULT_MAX_CYCLES = 20_000_000_000
const SESSION_RE = /^[A-Za-z0-9_.-]{1,64}$/u

function descriptorOf(ctx) {
  const list = ctx.config && ctx.config.derive && ctx.config.derive.descriptors
  return Array.isArray(list) && typeof list[0] === 'string' ? list[0] : null
}

const isMachine = m => !!m && typeof m === 'object' && m.format === 'chronolog-machine/v1'

function run(state, input, tx, ctx) {
  const fn = descriptorOf(ctx)
  if (fn === null) return { ok: false, code: 'vm:no_descriptor' }
  if (!input.command || typeof input.command !== 'object') return { ok: false, code: 'vm:invalid_command' }
  const session = input.session ?? null
  if (session !== null && !(typeof session === 'string' && SESSION_RE.test(session))) return { ok: false, code: 'vm:invalid_session' }
  const current = session === null ? null : (state.sessions[session] ?? null)
  const requires = input.requires && typeof input.requires === 'object' ? input.requires : {}
  if (requires.step !== undefined) {
    if (session === null) return { ok: false, code: 'vm:invalid_requires' }
    if (requires.step !== (current?.step ?? 0)) return { ok: false, code: 'vm:precondition_failed' }
  }
  const { account: _ignored, name, ...rest } = input.command
  const command = { ...rest, account: { principal: guestPrincipal(tx.author), ...(typeof name === 'string' ? { name } : {}) } }
  const maxCycles = Number.isSafeInteger(input.maxCycles) && input.maxCycles > 0 ? Math.min(input.maxCycles, DEFAULT_MAX_CYCLES) : DEFAULT_MAX_CYCLES
  const out = derive({
    fn,
    inputs: { machine: current?.machine ?? state.image, command, timeMs: tx.authorTimestampMs, author: tx.author, opId: tx.opId, maxCycles, keep: session !== null },
    context: ctx.topic(state.drive),
  })
  if (out.rejected !== undefined) return { ok: false, code: `vm:${out.rejected}` }
  const sessions = session === null ? state.sessions : { ...state.sessions, [session]: { machine: out.machine, step: (current?.step ?? 0) + 1 } }
  return {
    ok: true,
    state: {
      ...state,
      sessions,
      commands: state.commands + 1,
      last: { opId: tx.opId, session, result: out.result, cycles: out.cycles },
      driveOutput: { opId: tx.opId, commands: out.commands },
    },
  }
}

export default {
  reduce(state, tx, ctx) {
    const input = tx.payload && typeof tx.payload === 'object' ? tx.payload : {}
    const action = typeof tx.intent === 'string' ? tx.intent : input.action
    if (action === 'init') {
      if (state !== null && state !== undefined) return { ok: false, code: 'vm:already_initialized' }
      if (!isMachine(input.machine)) return { ok: false, code: 'vm:invalid_machine' }
      return { ok: true, state: { format: VM_TOPIC_FORMAT, drive: typeof input.drive === 'string' ? input.drive : 'vfs', image: input.machine, sessions: {}, commands: 0, last: null, driveOutput: null } }
    }
    if (state === null || state === undefined) return { ok: false, code: 'vm:not_initialized' }
    if (action === 'run') return run(state, input, tx, ctx)
    if (action === 'image') {
      if (!isMachine(input.machine)) return { ok: false, code: 'vm:invalid_machine' }
      return { ok: true, state: { ...state, image: input.machine, driveOutput: null } }
    }
    if (action === 'promote' || action === 'end') {
      const s = typeof input.session === 'string' ? state.sessions[input.session] : undefined
      if (s === undefined) return { ok: false, code: 'vm:unknown_session' }
      const { [input.session]: _gone, ...rest } = state.sessions
      return { ok: true, state: { ...state, ...(action === 'promote' ? { image: s.machine } : { sessions: rest }), driveOutput: null } }
    }
    return { ok: false, code: 'vm:unknown_command' }
  },
  query(state) {
    return state ?? null
  },
}
