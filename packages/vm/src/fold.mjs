//! A machine command as a pure function: the reference for folding a Linux machine as a reducer.
//!
//!   runMachineCommand({ from, drive, command, timeMs }) -> { to, result, writes, drive }
//!
//! Everything the run depends on is an argument: the machine checkpoint it starts from, the drive
//! (`vfs` state) as of the command, the command, its time. Nothing comes from the device that runs
//! it: no wall clock, no live view of the log, no host timing. Two devices running the same command
//! reach the same checkpoint, output and drive writes, bit for bit.
//!
//! - The drive is a `DriveView`: reads at the given state, writes folded onto it and returned as
//!   `vfs` updates (`writes`), which the command's author signs when the result is settled.
//! - Guest time advances only through the guest's own timers (idle time is skipped), and the
//!   drive's clock (`/chronolog/utc`, file times) is the command's time.
//! - The host side of exec reacts to guest packets synchronously, inside the step loop, so its
//!   replies do not depend on how the host's event loop is scheduled.
//! - Control files that sign, send or read the live log refuse (`NOT_IN_A_FOLD`).
//! - A command that does not finish within `maxCycles` is rejected (`{ rejected: 'out_of_fuel' }`): no
//!   checkpoint, no drive writes, the machine stays where it was. The budget is part of the command,
//!   so every run of it is rejected the same way; its author may retry with a larger one.

import { decodeUtf8, utf8 } from '../../os-runtime/src/bytes.mjs'
import {
  PersistentNativeRiscvJet,
  putCasBlob,
  readMachineCheckpoint,
  restoreMachineCheckpoint,
  saveMachineCheckpoint,
} from '../../riscv-core/ts/index.mjs'
import { VsockHostMux } from '../../sandbox/src/vsock-mux.mjs'
import { Virtio9pVfsBridge } from '../../virtio-9p/src/bridge.mjs'
import { DriveView } from './drive.mjs'

export const FOLD_FORMAT = 'chronolog-machine-fold/v1'
const VSOCK_EXECD_PORT = 2000
const STEP_CYCLES = 10_000_000n
const IDLE_TICK = 50_000n
export const DEFAULT_COMMAND_CYCLES = 20_000_000_000n

/** One request/answer conversation with `chronolog-execd`, driven synchronously by guest packets. */
class ExecdCall {
  constructor(mux, request) {
    this.done = false
    this.answer = null
    this.error = null
    // connect() makes the stream at once; the request waits in its queue until the guest accepts
    mux.connect(VSOCK_EXECD_PORT, { timeoutMs: 2 ** 31 - 1 }).catch(e => { this.error ??= e; this.done = true })
    this.stream = [...mux._streams.values()].at(-1)
    let buf = Buffer.alloc(0)
    this.stream.on('data', chunk => {
      if (this.done) return
      buf = Buffer.concat([buf, chunk])
      const nl = buf.indexOf(0x0a)
      if (nl < 0) return
      try { this.answer = JSON.parse(buf.subarray(0, nl).toString('utf8')) } catch (e) { this.error = e }
      this.done = true
      this.stream.close()
    })
    this.stream.on('close', () => { if (!this.done) { this.error = new Error('EXECD_CLOSED'); this.done = true } })
    this.stream.write(`${JSON.stringify(request)}\n`)
  }
}

/**
 * Run `command` on the machine at checkpoint `from`, against the drive at `drive` (a `vfs` state;
 * default the one this device holds). `command`:
 *   { kind: 'exec', argv | cmd, stdin?, cwd?, env?, user?, account?: { principal, name, displayName } }
 * `account` makes (or finds) the account first and runs the command as it.
 */
export async function runMachineCommand({ app, from, drive = undefined, command, timeMs, author = null, maxCycles = DEFAULT_COMMAND_CYCLES, jet = null }) {
  if (!Number.isSafeInteger(timeMs)) throw new Error('FOLD_TIME_REQUIRED')
  const cas = app.cas
  const view = drive instanceof DriveView ? drive : DriveView.open(app, { state: drive, author, timeMs })
  view.timeMs = timeMs
  const core = jet ?? new PersistentNativeRiscvJet()
  const bridge = new Virtio9pVfsBridge({
    app: view.asBridgeApp({ intentId: `fold:${from}` }),
    batchWrites: true,
    flushThresholdBytes: Number.MAX_SAFE_INTEGER,
    now: () => timeMs,
    intentId: `fold:${from}`,
    allowSecretSign: false,
    db: { access: 'off' },
    liveControls: false,
  })
  const rx = []
  const mux = new VsockHostMux({ sendToGuest: pkt => { rx.push(pkt) } })
  mux._nextEphemeralPort = 40_000 // the host's port numbers are part of what the guest sees
  try {
    const manifest = await readMachineCheckpoint({ cas, checkpointRoot: from })
    await restoreMachineCheckpoint({ cas, checkpointRoot: from, jet: core, bridge })

    // The conversation: an account first (when asked), then the command as that account
    const calls = []
    let user = command.user ?? null
    const start = () => {
      if (command.account && calls.length === 0) {
        calls.push(new ExecdCall(mux, { op: 'account', principal: command.account.principal, ...(command.account.name ? { name: command.account.name } : {}), ...(command.account.displayName ? { displayName: command.account.displayName } : {}) }))
        return
      }
      calls.push(new ExecdCall(mux, {
        op: 'exec',
        ...(command.argv ? { argv: command.argv } : { cmd: command.cmd ?? '' }),
        env: command.env ?? {},
        ...(command.cwd ? { cwd: command.cwd } : {}),
        ...(user ? { user } : {}),
        ...(command.stdin ? { stdinB64: command.stdin } : {}),
        timeoutMs: command.timeoutMs ?? 600_000,
      }))
    }
    start()

    let cycles = 0n
    let prevMcycle = null
    let last = null
    let outOfFuel = false
    for (;;) {
      while (rx.length > 0) await core.vsockPushRx(rx.shift())
      const current = calls.at(-1)
      if (current.done) {
        if (current === calls[0] && command.account && calls.length === 1 && !current.error && current.answer?.ok) {
          user = current.answer.user
          start()
          continue
        }
        // Done: run on to the guest's next idle moment with nothing in flight, so the checkpoint is quiet
        if (last?.stop.kind === 'wfi' && rx.length === 0) break
      }
      if (cycles >= maxCycles) { outOfFuel = true; break }
      let advanceMtime = 0n
      if (last?.stop.kind === 'wfi') {
        const wake = last.stop.wakeAtMtime
        advanceMtime = wake && wake > last.mtime ? wake : last.mtime + IDLE_TICK
      }
      const budget = maxCycles - cycles < STEP_CYCLES ? maxCycles - cycles : STEP_CYCLES
      const res = await core.step({ maxCycles: budget, advanceMtime, fastStep: true })
      // the guest's cycle counter: what the command spent (the first step counts from its own start)
      const now = BigInt(res.mcycle)
      cycles += (prevMcycle === null ? 0n : now - prevMcycle) + 1n
      prevMcycle = now
      last = res
      if (res.stop.kind === 'virtioMmio9p') {
        const req = await core.readMmio9pRequest()
        await core.complete9p(await bridge.handleFrame(req))
        last = null
      } else if (res.stop.kind === 'virtioMmioVsock') {
        for (const p of await core.vsockDrainTx()) mux.handleGuestPacket(p)
        last = null
      } else if (res.stop.kind === 'halted' || res.stop.kind === 'fatal') {
        throw new Error(`FOLD_MACHINE_STOPPED:${res.stop.kind}`)
      }
    }

    if (outOfFuel) return { rejected: 'out_of_fuel', cycles: cycles.toString() }

    // The drive writes the command made, folded onto the view (and listed for its author to sign)
    const flushed = await bridge.flush()
    if (!flushed.ok) throw new Error(`FOLD_DRIVE_REJECTED:${flushed.rejectionCode}`)
    const snap = await core.step({ maxCycles: 0, cas, ramRoot: manifest.ramRoot })
    const ramRoot = snap.ramRoot ?? manifest.ramRoot
    const to = await saveMachineCheckpoint({
      cas,
      deviceSnapBytes: snap.snapshot,
      ramRoot,
      ramSize: manifest.ramSize,
      bridge,
      ...(manifest.baseRamRoot ? { baseRamRoot: manifest.baseRamRoot } : {}),
    })

    const final = calls.at(-1)
    let result
    if (final.error) result = { exitCode: 125, stdout: '', stderr: `chronolog: ${final.error.message}\n` }
    else if (!final.answer?.ok) result = { exitCode: 125, stdout: '', stderr: `chronolog: ${final.answer?.error ?? 'failed'}\n` }
    else {
      result = {
        exitCode: final.answer.exitCode,
        stdout: Buffer.from(final.answer.stdoutB64 ?? '', 'base64').toString('utf8'),
        stderr: Buffer.from(final.answer.stderrB64 ?? '', 'base64').toString('utf8'),
      }
    }
    if (user) result.user = user
    return {
      to: { checkpointRoot: to.checkpointRoot, ramRoot: to.ramRoot, deviceSnapRoot: to.deviceSnapRoot },
      result,
      writes: view.writes,
      drive: view.state,
      cycles: cycles.toString(),
    }
  } finally {
    if (!jet) core.close()
  }
}

/** A run's outputs as one CAS value: what a fold's result commits to (and a claim names). */
export async function putFoldOutput(cas, run) {
  const body = { format: FOLD_FORMAT, to: run.to, result: run.result, writes: run.writes, drive: run.drive, cycles: run.cycles }
  const hash = await putCasBlob(cas, utf8(JSON.stringify(body)))
  return { hash, body }
}

export const decodeFoldOutput = bytes => JSON.parse(decodeUtf8(bytes))
