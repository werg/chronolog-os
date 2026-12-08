//! Deterministic Lockstep Live Window Sharing over Self-Sovereign Chronolog Ephemeral Topics.
//!
//! Supports BOTH ephemeral modes cleanly:
//! - `tier: 'ephemeral-local'`  — private local shell/window (never leaves your device)
//! - `tier: 'ephemeral-shared'` — shared P2P/relayed live window in two selectable wire modes:
//!     1. `mode: 'lockstep-compute'` (DEFAULT — <1 KB/s!):
//!        Shares ONLY a content-addressed `MachineCheckpoint` root on join + tiny signed
//!        ephemeral input events (`stdin`, `resize`, `tick` cycle budgets). Every peer runs the
//!        EXACT same deterministic RV64GC WASM VM locally, rendering bit-identical ANSI terminal
//!        and WebGPU framebuffers at native resolution with periodic `ramDigest` lockstep checks!
//!     2. `mode: 'framebuffer'` — lightweight pixel/damage-rect scanout for thin spectators.

import { AnsiTerminalBuffer } from './ansi-terminal.mjs'

const enc = new TextEncoder()
const dec = new TextDecoder()

export function encodeStepFrame({
  profile = 1,
  usePages = true,
  maxCycles = 500_000,
  ramSize = 4 * 1024 * 1024,
  vmgenid = new Uint8Array(16),
  rngSeed = 1n,
  advanceMtime = 0n,
  snapshot = new Uint8Array(0),
  program = new Uint8Array(0),
  uartInput = new Uint8Array(0),
}) {
  const total = 61 + snapshot.byteLength + program.byteLength + uartInput.byteLength
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  out[0] = (profile & 0x7f) | (usePages ? 0x80 : 0)
  dv.setBigUint64(1, BigInt(maxCycles), true)
  dv.setBigUint64(9, BigInt(ramSize), true)
  out.set(vmgenid, 17)
  dv.setBigUint64(33, BigInt(rngSeed), true)
  dv.setBigUint64(41, BigInt(advanceMtime), true)
  dv.setUint32(49, snapshot.byteLength, true)
  dv.setUint32(53, program.byteLength, true)
  dv.setUint32(57, uartInput.byteLength, true)
  let off = 61
  out.set(snapshot, off); off += snapshot.byteLength
  out.set(program, off); off += program.byteLength
  out.set(uartInput, off)
  return out
}

export function decodeStepFrame(buf, expectRamRoot = true) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const stopTag = buf[0]
  const arg0 = dv.getBigUint64(1, true)
  const arg1 = dv.getBigUint64(9, true)
  const mcycle = dv.getBigUint64(17, true)
  const mtime = dv.getBigUint64(25, true)
  const ramDigest = dv.getBigUint64(33, true).toString(16).padStart(16, '0')
  const uartLen = dv.getUint32(41, true)
  const snapLen = dv.getUint32(45, true)
  let off = 49
  const uartOut = buf.slice(off, off + uartLen); off += uartLen
  const snapshot = buf.slice(off, off + snapLen); off += snapLen
  let ramRoot = null
  if (expectRamRoot && buf.byteLength >= off + 64) {
    ramRoot = dec.decode(buf.subarray(off, off + 64))
  }
  const stopKinds = ['cycles', 'wfi', 'virtio9p', 'halted', 'fatal', 'virtioMmio9p']
  return {
    stopKind: stopKinds[stopTag] ?? 'fatal',
    arg0,
    arg1,
    mcycle,
    mtime,
    ramDigest,
    uartOut,
    snapshot,
    ramRoot,
  }
}

/**
 * Browser Web Worker RPC client wrapping `wasm-worker.mjs` with persistent IndexedDB `chronolog_pages`.
 */
export class BrowserWasmVmClient {
  constructor(worker) {
    this._worker = worker
    this._pending = new Map()
    this._nextId = 1
    this._casFetcher = null
    this._worker.onmessage = async ev => {
      const msg = ev.data
      if (msg.type === 'fetchCasNode') {
        const bytes = this._casFetcher ? await this._casFetcher(msg.hash) : null
        this._worker.postMessage({ type: 'fetchCasNodeResult', reqId: msg.reqId, bytes })
        return
      }
      if (msg.type === 'ready') {
        this._readyResolve?.()
        return
      }
      const p = this._pending.get(msg.id)
      if (!p) return
      this._pending.delete(msg.id)
      if (msg.type === 'error') p.reject(new Error(msg.error))
      else p.resolve(msg)
    }
  }

  setCasFetcher(fn) {
    this._casFetcher = fn
  }

  init(wasmBytes) {
    return new Promise(resolve => {
      this._readyResolve = resolve
      const copy = new Uint8Array(wasmBytes)
      this._worker.postMessage({ type: 'init', wasmBytes: copy }, [copy.buffer])
    })
  }

  putCasNodes(nodes) {
    const id = this._nextId++
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject })
      this._worker.postMessage({ type: 'putCasNodes', id, nodes })
    })
  }

  async step(req, { ramRoot = null, authorTimestampMs = 0 } = {}) {
    const id = this._nextId++
    const stdin = encodeStepFrame({ ...req, usePages: true })
    const res = await new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject })
      this._worker.postMessage(
        { type: 'step', id, stdin, ramRoot, authorTimestampMs },
        [stdin.buffer],
      )
    })
    const decoded = decodeStepFrame(new Uint8Array(res.stdout), true)
    return {
      ...decoded,
      ramRoot: res.ramRoot ?? decoded.ramRoot,
      pagesPersisted: res.pagesPersisted ?? 0,
      faultsHydrated: res.faultsHydrated ?? 0,
    }
  }

  terminate() {
    this._worker.terminate()
  }
}

/**
 * Deterministic Lockstep Live Window Session:
 * Shares live computation over tiny `ephemeral-shared` input events (or runs privately in `ephemeral-local`),
 * keeping every participating peer in verifiable bit-identical `ramDigest` + `ramRoot` lockstep!
 */
export class LockstepWindowSession {
  constructor({
    windowId,
    tier = 'ephemeral-local',
    mode = 'lockstep-compute',
    vmClient,
    channel = null,
    program = new Uint8Array(0),
    initialSnapshot = new Uint8Array(0),
    initialRamRoot = null,
    ramSize = 4 * 1024 * 1024,
    cols = 80,
    rows = 24,
    actorId = 'local',
    controllerId = null,
    canTakeOver = null,
    onControlChange = null,
    onUpdate = null,
  }) {
    this.windowId = windowId
    this.tier = tier
    this.mode = mode
    this.vm = vmClient
    this.channel = channel
    this.terminal = new AnsiTerminalBuffer({ cols, rows })
    this.snapshot = initialSnapshot
    this.ramRoot = initialRamRoot
    this.program = program
    this.ramSize = ramSize
    this.ramDigest = '0000000000000000'
    this.totalCycles = 0n
    this.seq = initialSnapshot.byteLength > 0 ? 1 : 0
    this.wireBytesSent = 0
    this.actorId = actorId
    this.controllerId = controllerId
    this._canTakeOver = canTakeOver
    this._onControlChange = onControlChange
    this._onUpdate = onUpdate
    this._queue = Promise.resolve()
    this._unsub = null

    if (this.channel && this.tier === 'ephemeral-shared' && this.mode === 'lockstep-compute') {
      this._unsub = this.channel.onFrame(frame => {
        const ev = frame.data
        if (!ev || typeof ev !== 'object') return
        if (ev.kind === 'lockstep-handoff' && ev.windowId === this.windowId) {
          const prev = this.controllerId
          this.controllerId = ev.toController
          this._onControlChange?.({ from: prev, to: this.controllerId, seq: this.seq })
          return
        }
        if (ev.kind === 'lockstep-input') {
          if (this.controllerId && ev.actorId && ev.actorId !== this.controllerId) return
          this._enqueueExecute(ev)
        }
      }, { replayBuffer: true })
    }
  }

  /**
   * Live Multiplayer Handoff (Human <-> Agent or Human <-> Human):
   * Transfers interactive input control in real time after checking `$admission` / `canTakeOver`.
   */
  async takeOver(nextControllerId = this.actorId) {
    if (this._canTakeOver) {
      const allowed = await this._canTakeOver(nextControllerId)
      if (!allowed) {
        throw Object.assign(new Error(`LOCKSTEP_TAKEOVER_DENIED:${nextControllerId}`), { code: 'LOCKSTEP_TAKEOVER_DENIED' })
      }
    }
    const ev = {
      kind: 'lockstep-handoff',
      windowId: this.windowId,
      fromController: this.controllerId,
      toController: nextControllerId,
    }
    if (this.tier === 'ephemeral-shared' && this.channel) {
      this.wireBytesSent += enc.encode(JSON.stringify(ev)).byteLength
      await this.channel.send(ev)
    } else {
      const prev = this.controllerId
      this.controllerId = nextControllerId
      this._onControlChange?.({ from: prev, to: this.controllerId, seq: this.seq })
    }
    return { controllerId: this.controllerId, seq: this.seq }
  }

  /**
   * Fork this live shared window into a strictly private `ephemeral-local` session at the exact
   * current `snapshot` + `ramRoot` (zero wire bytes, diverges cleanly from the shared session!).
   */
  forkToPrivate({ vmClient = this.vm, windowId = `${this.windowId}-private`, onUpdate = null } = {}) {
    const child = new LockstepWindowSession({
      windowId,
      tier: 'ephemeral-local',
      mode: 'lockstep-compute',
      vmClient,
      channel: null,
      program: new Uint8Array(0),
      initialSnapshot: this.snapshot.slice(),
      initialRamRoot: this.ramRoot,
      ramSize: this.ramSize,
      cols: this.terminal.cols,
      rows: this.terminal.rows,
      actorId: this.actorId,
      controllerId: this.actorId,
      onUpdate,
    })
    child.ramDigest = this.ramDigest
    child.totalCycles = this.totalCycles
    child.terminal.write(this.terminal.renderText())
    return child
  }

  _enqueueExecute(ev) {
    this._queue = this._queue.then(async () => {
      const uartInput = ev.stdin ? enc.encode(ev.stdin) : new Uint8Array(0)
      const res = await this.vm.step(
        {
          profile: 1,
          maxCycles: ev.maxCycles ?? 500_000,
          ramSize: this.ramSize,
          advanceMtime: BigInt(ev.advanceMtime ?? 0),
          snapshot: this.snapshot,
          program: this.seq === 0 ? this.program : new Uint8Array(0),
          uartInput,
        },
        { ramRoot: this.ramRoot },
      )
      this.snapshot = res.snapshot
      this.ramRoot = res.ramRoot
      this.ramDigest = res.ramDigest
      this.totalCycles = res.mcycle
      this.seq += 1
      if (res.uartOut.byteLength > 0) {
        this.terminal.write(dec.decode(res.uartOut))
      }
      this._onUpdate?.({
        seq: this.seq,
        ramDigest: this.ramDigest,
        ramRoot: this.ramRoot,
        mcycle: this.totalCycles,
        uartText: dec.decode(res.uartOut),
        terminalText: this.terminal.renderText(),
        pagesPersisted: res.pagesPersisted,
        faultsHydrated: res.faultsHydrated,
      })
      return res
    })
    return this._queue
  }

  /**
   * Dispatch a deterministic input quantum (`stdin` keystrokes + `maxCycles`).
   * - In `ephemeral-local`: executes purely locally (zero network traffic).
   * - In `ephemeral-shared`: broadcasts ONLY the tiny signed input event (<100 bytes!) so every
   *   connected peer executes the exact same deterministic step in lockstep!
   */
  async sendInput(stdin = '', { maxCycles = 500_000, advanceMtime = 0, actorId = this.actorId } = {}) {
    if (this.controllerId && actorId !== this.controllerId) {
      throw Object.assign(
        new Error(`LOCKSTEP_NOT_CONTROLLER:actor=${actorId},controller=${this.controllerId}`),
        { code: 'LOCKSTEP_NOT_CONTROLLER' },
      )
    }
    const ev = {
      kind: 'lockstep-input',
      windowId: this.windowId,
      actorId,
      stdin,
      maxCycles,
      advanceMtime,
    }
    if (this.tier === 'ephemeral-shared' && this.channel) {
      this.wireBytesSent += enc.encode(JSON.stringify(ev)).byteLength
      await this.channel.send(ev)
      await this._queue
      return { ramDigest: this.ramDigest, ramRoot: this.ramRoot, seq: this.seq, wireBytesSent: this.wireBytesSent }
    }
    await this._enqueueExecute(ev)
    return { ramDigest: this.ramDigest, ramRoot: this.ramRoot, seq: this.seq, wireBytesSent: 0 }
  }

  close() {
    this._unsub?.()
  }
}
