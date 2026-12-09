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

const STEP_CYCLES = 10_000_000
const IDLE_TICK = 50_000
const FIRST_PORT = 40_000

/**
 * `machine`: an open `chronolog:machine` (step, read9p, complete9p, vsockPush, vsockDrain).
 * `device`: what the last command left (`{ ninep, nextPort }`) or null.
 * `command`: `{ argv | cmd, stdin?, cwd?, env?, user?, account?: { principal, name?, displayName? }, timeoutMs? }`.
 * Returns `{ result, device, cycles }` or `{ rejected, cycles }`.
 */
export function runCommand({ machine, drive, device = null, command, timeMs, maxCycles }) {
  const server = new NinePServer({ drive, timeMs, state: device?.ninep ?? null })
  let nextPort = device?.nextPort ?? FIRST_PORT
  const rx = []
  const send = pkt => { rx.push(pkt) }
  const calls = []
  let user = command.user ?? null
  const begin = request => {
    const call = new ExecCall({ localPort: nextPort, request, send })
    nextPort = nextPort >= 60_000 ? FIRST_PORT : nextPort + 1
    calls.push(call)
  }
  const execRequest = () => ({
    op: 'exec',
    ...(command.argv ? { argv: command.argv } : { cmd: command.cmd ?? '' }),
    env: command.env ?? {},
    ...(command.cwd ? { cwd: command.cwd } : {}),
    ...(user ? { user } : {}),
    ...(command.stdin ? { stdinB64: command.stdin } : {}),
    timeoutMs: command.timeoutMs ?? 600_000,
  })
  if (command.account) {
    const a = command.account
    begin({ op: 'account', principal: a.principal, ...(a.name ? { name: a.name } : {}), ...(a.displayName ? { displayName: a.displayName } : {}) })
  } else {
    begin(execRequest())
  }

  const start = machine.step(0, 0).cycles
  let last = null
  for (;;) {
    while (rx.length > 0) machine.vsockPush(rx.shift())
    const current = calls[calls.length - 1]
    if (current.done) {
      if (command.account && calls.length === 1 && !current.error && current.answer?.ok) {
        user = current.answer.user
        begin(execRequest())
        continue
      }
      if (last !== null && last.kind === 'wfi' && rx.length === 0) break
    }
    const used = (last?.cycles ?? start) - start
    if (used >= maxCycles) return { rejected: 'out_of_fuel', cycles: used }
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
  if (code !== null) return { rejected: `drive:${code}`, cycles: (last?.cycles ?? start) - start }
  const final = calls[calls.length - 1]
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
  return { result, device: { ninep: server.exportState(), nextPort }, cycles: (last?.cycles ?? start) - start }
}
