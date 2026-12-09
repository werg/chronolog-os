//! Machine tapes: the ordered record of every call that changes an emulated machine's state.
//!
//! The RISC-V/ARM core is deterministic: given the same starting checkpoint and the same calls in
//! the same order (step budgets and time advances, console bytes, 9P replies, vsock packets), any
//! device reaches the same RAM and device state, bit for bit. A tape is exactly those calls. Whoever
//! runs a machine with live devices records its tape; anyone else replays it to reach (and check)
//! the same machine without the devices, the network or the wall clock that drove the original run.
//!
//! - `TapeRecorder.wrap(jet)` returns the jet with every state-changing call recorded, in the order
//!   it reaches the core (calls are numbered when made, not when they answer). Reads (`readMem`,
//!   `readGpuScanout`) and checkpoint exports (`step` with `cas` and no cycles) are not recorded.
//! - Each recorded call carries a check of what the core answered (stop reason, cycle counter, RAM
//!   digest, a hash of drained bytes), so a replay that diverges stops at the first differing call.
//! - `putTape` / `getTape` store a tape in CAS; `replayTape` applies one to a jet;
//!   `verifyTransition` restores a checkpoint into a fresh core, replays, and compares the result.

import { bytesToHex, decodeUtf8, sha256Sync, utf8 } from '../../os-runtime/src/bytes.mjs'
import {
  getCasBlob,
  PersistentNativeRiscvJet,
  putCasBlob,
  readMachineCheckpoint,
  restoreMachineCheckpoint,
} from '../../riscv-core/ts/index.mjs'

export const TAPE_FORMAT = 'chronolog-vm-tape/v1'

const b64 = bytes => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
const unb64 = text => new Uint8Array(Buffer.from(text ?? '', 'base64'))
const hashBytes = bytes => bytesToHex(sha256Sync(bytes))
function hashPackets(packets) {
  const parts = packets.map(p => `${p.byteLength}:${hashBytes(p)}`)
  return hashBytes(utf8(parts.join(',')))
}
const stepCheck = res => ({ stop: res.stop.kind, mcycle: String(res.mcycle), ramDigest: res.ramDigest })

export class TapeDivergedError extends Error {
  constructor(index, op, field, expected, actual) {
    super(`TAPE_DIVERGED:${index}:${op}:${field}: expected ${expected}, replay gave ${actual}`)
    this.name = 'TapeDivergedError'
    this.code = 'TAPE_DIVERGED'
    Object.assign(this, { index, op, field, expected, actual })
  }
}

/**
 * Records the calls a machine makes on its core. `start()` begins a new tape (the machine must be at
 * a checkpoint the replayer can restore), `stop()` ends it and returns the entries. `onEntry` sees
 * each entry as it completes, in tape order (a live share streams them).
 */
export class TapeRecorder {
  constructor({ onEntry = null } = {}) {
    this.entries = []
    this.recording = false
    this.onEntry = onEntry
    this._last = Promise.resolve()
    this._startAtExport = false
    this._stopAtExport = false
    this._rotateAtExport = false
    this._ended = null
  }

  start() {
    this.entries = []
    this._last = Promise.resolve()
    this.recording = true
  }

  /** Start a new tape at the machine's next checkpoint export (the state that checkpoint stores). */
  startAtNextCheckpoint() { this._startAtExport = true; this._stopAtExport = false }

  /** End the tape at the machine's next checkpoint export. */
  stopAtNextCheckpoint() { this._stopAtExport = true; this._startAtExport = false }

  /** At the machine's next checkpoint export, end the current tape and start the next one there. */
  rotateAtNextCheckpoint() { this._rotateAtExport = true; this._startAtExport = false; this._stopAtExport = false }

  /** The tape the last rotation ended, once every call on it has answered. */
  async takeEnded() {
    const ended = this._ended
    this._ended = null
    if (!ended) throw new Error('TAPE_NOT_ROTATED')
    await ended.last
    return ended.entries
  }

  /** Stop recording (if still recording) once every recorded call has answered; returns the entries. */
  async stop() {
    this.recording = false
    await this._last
    return this.entries
  }

  _record(entry, call, fill = null) {
    this.entries.push(entry)
    const done = call.then(result => {
      if (fill) fill(entry, result)
      return result
    })
    // emit in tape order: each entry after the previous one completed
    this._last = Promise.all([this._last, done]).then(() => { this.onEntry?.(entry) }, () => {})
    return done
  }

  wrap(jet) {
    const rec = this
    const calls = {
      step(args = {}) {
        const call = jet.step(args)
        const exportOnly = args.cas != null && BigInt(args.maxCycles ?? 1_000_000) === 0n
        if (exportOnly) {
          // A checkpoint's export marks a tape boundary: the exported state is where a tape
          // starts or ends, and no other call can come between (checkpoints pause the machine)
          if (rec._startAtExport) { rec._startAtExport = false; rec.start() } else if (rec._stopAtExport) { rec._stopAtExport = false; rec.recording = false } else if (rec._rotateAtExport) {
            rec._rotateAtExport = false
            rec._ended = { entries: rec.entries, last: rec._last }
            rec.start()
          }
          return call
        }
        if (!rec.recording) return call
        const uart = args.uartInput ?? new Uint8Array(0)
        return rec._record({
          op: 'step',
          maxCycles: String(args.maxCycles ?? 1_000_000),
          advanceMtime: String(args.advanceMtime ?? 0n),
          ...(uart.byteLength > 0 ? { uart: b64(uart) } : {}),
          ...(args.fastStep ? { fast: true } : {}),
        }, call, (e, res) => { e.check = stepCheck(res) })
      },
      readMmio9pRequest() {
        const call = jet.readMmio9pRequest()
        return rec.recording ? rec._record({ op: '9p-req' }, call, (e, req) => { e.check = hashBytes(req) }) : call
      },
      complete9p(resp) {
        const call = jet.complete9p(resp)
        return rec.recording ? rec._record({ op: '9p-resp', data: b64(resp) }, call) : call
      },
      vsockPushRx(pkt) {
        const call = jet.vsockPushRx(pkt)
        return rec.recording ? rec._record({ op: 'vsock-rx', data: b64(pkt) }, call) : call
      },
      vsockDrainTx() {
        const call = jet.vsockDrainTx()
        return rec.recording ? rec._record({ op: 'vsock-tx' }, call, (e, pkts) => { e.check = hashPackets(pkts) }) : call
      },
      consoleWrite(bytes) {
        const call = jet.consoleWrite(bytes)
        return rec.recording ? rec._record({ op: 'console-in', data: b64(bytes) }, call) : call
      },
      consoleResize(cols, rows) {
        const call = jet.consoleResize(cols, rows)
        return rec.recording ? rec._record({ op: 'console-resize', cols, rows }, call) : call
      },
      consoleDrain() {
        const call = jet.consoleDrain()
        return rec.recording ? rec._record({ op: 'console-out' }, call, (e, out) => { e.check = hashBytes(out) }) : call
      },
      activateFork(vmgenid, rngSeed) {
        const call = jet.activateFork(vmgenid, rngSeed)
        return rec.recording ? rec._record({ op: 'fork', vmgenid: bytesToHex(vmgenid), rngSeed: String(rngSeed) }, call) : call
      },
    }
    // Calls that rewrite the whole machine cannot be part of a tape: a tape starts at a checkpoint
    const unrecordable = new Set(['init', 'loadMem', 'bootLinux', 'restoreFromCasSnapshot', 'loadGoldenFile', 'restoreDeviceKeepRam', '_loadPages'])
    return new Proxy(jet, {
      get(target, prop) {
        if (Object.hasOwn(calls, prop)) return calls[prop]
        const value = Reflect.get(target, prop, target)
        if (typeof value !== 'function') return value
        if (rec.recording && unrecordable.has(prop)) {
          return () => Promise.reject(new Error(`TAPE_UNRECORDABLE:${String(prop)} rewrites the machine while a tape is recording`))
        }
        return value.bind(target)
      },
    })
  }
}

/** Apply `entries` to `jet` in order, checking each call's answer against the recorded one. */
export async function replayTape(jet, entries, { from = 0, onEntry = null } = {}) {
  for (let i = from; i < entries.length; i++) {
    const e = entries[i]
    switch (e.op) {
      case 'step': {
        const res = await jet.step({ maxCycles: BigInt(e.maxCycles), advanceMtime: BigInt(e.advanceMtime), uartInput: unb64(e.uart), fastStep: e.fast === true })
        if (e.check) {
          const got = stepCheck(res)
          for (const field of ['stop', 'mcycle', 'ramDigest']) {
            if (got[field] !== e.check[field]) throw new TapeDivergedError(i, e.op, field, e.check[field], got[field])
          }
        }
        onEntry?.(e, res)
        break
      }
      case '9p-req': {
        const req = await jet.readMmio9pRequest()
        if (e.check && hashBytes(req) !== e.check) throw new TapeDivergedError(i, e.op, 'request', e.check, hashBytes(req))
        break
      }
      case '9p-resp': await jet.complete9p(unb64(e.data)); break
      case 'vsock-rx': await jet.vsockPushRx(unb64(e.data)); break
      case 'vsock-tx': {
        const pkts = await jet.vsockDrainTx()
        if (e.check && hashPackets(pkts) !== e.check) throw new TapeDivergedError(i, e.op, 'packets', e.check, hashPackets(pkts))
        onEntry?.(e, pkts)
        break
      }
      case 'console-in': await jet.consoleWrite(unb64(e.data)); break
      case 'console-resize': await jet.consoleResize(e.cols, e.rows); break
      case 'console-out': {
        const out = await jet.consoleDrain()
        if (e.check && hashBytes(out) !== e.check) throw new TapeDivergedError(i, e.op, 'output', e.check, hashBytes(out))
        onEntry?.(e, out)
        break
      }
      case 'fork': await jet.activateFork(Buffer.from(e.vmgenid, 'hex'), BigInt(e.rngSeed)); break
      default: throw new Error(`TAPE_UNKNOWN_OP:${i}:${e.op}`)
    }
  }
}

/** Store a tape in CAS; returns its hash. */
export async function putTape(cas, entries, { partition = 'public' } = {}) {
  return putCasBlob(cas, utf8(JSON.stringify({ format: TAPE_FORMAT, entries })), { partition })
}

export async function getTape(cas, hash, { partition = 'public' } = {}) {
  const bytes = await getCasBlob(cas, hash, partition)
  if (!bytes) throw new Error(`TAPE_MISSING:${hash}`)
  const tape = JSON.parse(decodeUtf8(bytes))
  if (tape.format !== TAPE_FORMAT || !Array.isArray(tape.entries)) throw new Error(`TAPE_BAD_FORMAT:${hash}`)
  return tape.entries
}

/** The machine state a checkpoint (or a replay) ends in: RAM and devices, without metadata. */
export async function exportMachineState(jet, cas, baseRamRoot, { partition = 'public' } = {}) {
  const snap = await jet.step({ maxCycles: 0, cas, ramRoot: baseRamRoot, partition })
  const deviceSnapRoot = await putCasBlob(cas, snap.snapshot, { partition })
  return { ramRoot: snap.ramRoot ?? baseRamRoot, deviceSnapRoot }
}

/**
 * Check a recorded transition: restore `from` (a machine checkpoint) into a fresh core, replay the
 * tape, and compare the machine it ends in with `expect` (`{ ramRoot, deviceSnapRoot }`).
 * Returns `{ ok, ramRoot, deviceSnapRoot, entries }`; a divergence inside the tape throws
 * `TapeDivergedError` naming the first differing call.
 */
export async function verifyTransition({ cas, from, entries, expect = null, partition = 'public', resolveGolden = null, jet = null }) {
  const core = jet ?? new PersistentNativeRiscvJet()
  try {
    const manifest = await readMachineCheckpoint({ cas, checkpointRoot: from, partition })
    await restoreMachineCheckpoint({ cas, checkpointRoot: from, jet: core, partition, resolveGolden })
    await replayTape(core, entries)
    const state = await exportMachineState(core, cas, manifest.ramRoot, { partition })
    const ok = expect ? state.ramRoot === expect.ramRoot && state.deviceSnapRoot === expect.deviceSnapRoot : true
    return { ok, ...state, entries: entries.length }
  } finally {
    if (!jet) core.close()
  }
}
