//! Live machines: a Linux machine one device runs for everyone present, streamed as its tape.
//!
//! A live machine has a **host**, the device that runs it with live devices (the shared drive,
//! accounts, exec), and any number of **followers**. Nothing about it is stored on the log:
//!
//! - The host streams the machine's tape (`tape.mjs`) as live signals on `vm-live/<session>`, in
//!   numbered segments, plus a checkpoint now and then (put in the log's content store). A follower
//!   restores the latest checkpoint and replays the segments after it, so it holds the same machine,
//!   bit for bit, as it runs: it can read its screen and console without the host sending pixels, and
//!   it checks the host's run as it goes (a segment that does not replay stops it).
//! - Members send the host requests (`exec`); the host runs each as the sender's own account and
//!   answers the sender.
//! - **Handoff**: the host checkpoints and names the next host, which continues from that checkpoint.
//!   **Takeover**: when a host is gone, any member continues from the last checkpoint it sent (work
//!   after it is lost). Each host has an epoch; everyone follows the highest (epoch, host).
//!
//! A shared machine (`shared.mjs`) is the durable kind: its head is on the log and it runs only when
//! asked. A local machine is a `TendrilMachine` nobody else sees. All three mount the same drive.

import { bytesToHex, decodeUtf8, sha256Sync, utf8 } from '../../os-runtime/src/bytes.mjs'
import {
  getCasBlob,
  PersistentNativeRiscvJet,
  putCasBlob,
  readMachineCheckpoint,
  restoreMachineCheckpoint,
} from '../../riscv-core/ts/index.mjs'
import { describeMemberFromApp, guestAccountName } from '../../sandbox/src/ssh-server.mjs'
import { TapedMachine } from './machine.mjs'
import { guestPrincipal } from './shared.mjs'
import { exportMachineState, replayTape } from './tape.mjs'

export const liveMachineTopic = session => {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(String(session))) throw new Error(`VM_LIVE_SESSION_INVALID:${session}`)
  return `vm-live/${session}`
}

const INLINE_SEGMENT_BYTES = 48 * 1024
const KEEP_SEGMENTS = 4096
const rootsOf = c => ({ checkpointRoot: c.checkpointRoot, ramRoot: c.ramRoot, deviceSnapRoot: c.deviceSnapRoot })
const newer = (a, b) => a.epoch > b.epoch || (a.epoch === b.epoch && a.host > b.host)

/** Read live signals on one topic until `close()`. */
function listen(app, topic, onSignal) {
  const ac = new AbortController()
  const done = (async () => {
    try {
      for await (const sig of app.signals.subscribe({ topics: [topic], signal: ac.signal })) {
        try { await onSignal(sig.payload ?? {}, sig.authorId) } catch {}
      }
    } catch {}
  })()
  return { close: async () => { ac.abort(); await done } }
}

/**
 * Run a live machine on this device. `start()` boots it (or continues from `checkpointRoot`) and
 * starts streaming; `exec` runs a command on it locally; `handoff(to)` passes it to another device.
 */
export class LiveMachineHost {
  constructor({ app, session, epoch = 1, machineOptions = {}, checkpointEveryMs = 30_000, segmentMs = 50, announceMs = 2_000 }) {
    this.app = app
    this.session = session
    this.topic = liveMachineTopic(session)
    this.epoch = epoch
    this.host = null
    this.machineOptions = machineOptions
    this.checkpointEveryMs = checkpointEveryMs
    this.segmentMs = segmentMs
    this.announceMs = announceMs
    this.machine = null
    this.position = 0 // entries streamed so far (the tape's global index)
    this.tapeBase = 0 // global index of the current tape's first entry
    this.segments = [] // [{ seq, at, payload }] since the last checkpoint
    this.nextSeq = 0
    this.checkpointAt = null // { at, roots }
    this._pendingEntries = []
    this._timers = []
    this._closed = false
    this._busy = Promise.resolve()
  }

  /** Boot (or restore `checkpointRoot`), take the starting checkpoint and start streaming. */
  async start({ checkpointRoot = null } = {}) {
    this.host = await this._deviceKey()
    // The drive as the log has it now (a previous host's writes included)
    await this.app.sync()
    const vm = new TapedMachine({
      id: `${this.topic}#${this.epoch}`,
      app: this.app,
      onTapeEntry: entry => { this._pendingEntries.push(entry) },
      ...this.machineOptions,
    })
    await vm.start(checkpointRoot ? { checkpointRoot } : {})
    this.machine = vm
    const start = await vm.checkpointAndStartTape({ label: `${this.topic}#${this.epoch}@0` })
    await this.app.session.publishContent([start.checkpointRoot])
    this.checkpointAt = { at: 0, seq: 0, roots: rootsOf(start) }
    this._listener = listen(this.app, this.topic, (msg, from) => this._onSignal(msg, from))
    const every = (ms, fn) => { const t = setInterval(() => { void fn() }, ms); t.unref?.(); this._timers.push(t) }
    every(this.segmentMs, () => this._flushSegment())
    every(this.announceMs, () => this._announce())
    if (this.checkpointEveryMs > 0) every(this.checkpointEveryMs, () => this.checkpoint())
    await this._announce()
    return this.checkpointAt
  }

  async _deviceKey() {
    return this.app.publicKeyHex ?? this.app.session?.publicKeyHex ?? this.app.identity?.publicKeyHex
  }

  _hello() {
    return { t: 'host', session: this.session, epoch: this.epoch, host: this.host, checkpoint: this.checkpointAt, position: this.position, nextSeq: this.nextSeq }
  }

  _send(payload, to = null) {
    return this.app.signals.send(this.topic, payload, to ? { to } : {}).catch(() => null)
  }

  async _announce() { if (!this._closed) await this._send(this._hello()) }

  /**
   * Send the entries recorded since the last segment (up to global index `upTo`) as one segment;
   * large ones go through the content store. Held while a checkpoint is taken, so the checkpoint's
   * announcement reaches followers before any entry after it.
   */
  async _flushSegment({ upTo = null, force = false } = {}) {
    if ((this._hold && !force) || this._flushing) return
    const count = upTo === null ? this._pendingEntries.length : Math.min(upTo - this.position, this._pendingEntries.length)
    if (count <= 0) return
    this._flushing = true
    try {
      const entries = this._pendingEntries.splice(0, count)
      const at = this.position
      this.position += entries.length
      const seq = this.nextSeq++
      const text = JSON.stringify(entries)
      let payload
      if (text.length <= INLINE_SEGMENT_BYTES) {
        payload = { t: 'seg', epoch: this.epoch, host: this.host, seq, at, entries }
      } else {
        const ref = await putCasBlob(this.app.cas, utf8(text))
        await this.app.session.publishContent([ref])
        payload = { t: 'seg', epoch: this.epoch, host: this.host, seq, at, count: entries.length, ref }
      }
      this.segments.push({ seq, at, payload })
      if (this.segments.length > KEEP_SEGMENTS) this.segments.shift()
      await this._send(payload)
    } finally {
      this._flushing = false
    }
  }

  /** Take a checkpoint followers (and a taking-over host) can start from. */
  checkpoint() {
    const run = this._busy.then(async () => {
      if (this._closed || !this.machine) return null
      this._hold = true
      try {
        while (this._flushing) await new Promise(r => setTimeout(r, 5))
        const { checkpoint, entries } = await this.machine.checkpointAndRotateTape({ label: `${this.topic}#${this.epoch}` })
        const at = this.tapeBase + entries.length
        this.tapeBase = at
        // The entries before the checkpoint end a segment exactly there
        await this._flushSegment({ upTo: at, force: true })
        await this.app.session.publishContent([checkpoint.checkpointRoot])
        this.checkpointAt = { at, seq: this.nextSeq, roots: rootsOf(checkpoint) }
        this.segments = this.segments.filter(sg => sg.at >= at)
        await this._send({ t: 'checkpoint', epoch: this.epoch, host: this.host, ...this.checkpointAt })
      } finally {
        this._hold = false
      }
      await this._flushSegment()
      return this.checkpointAt
    })
    this._busy = run.catch(() => null)
    return run
  }

  async _onSignal(msg, from) {
    if (msg.t === 'join') {
      await this._send(this._hello(), from)
      return
    }
    if (msg.t === 'resend' && Number.isSafeInteger(msg.seq)) {
      for (const sg of this.segments) if (sg.seq >= msg.seq) await this._send(sg.payload, from)
      return
    }
    if (msg.t === 'host' && msg.session === this.session && newer(msg, this) && this.machine) {
      await this.close({ quietly: true }) // another device runs this machine now
      return
    }
    if (msg.t === 'exec' && typeof msg.id === 'string') {
      // (not awaited: the host keeps answering joins and resends while a command runs)
      void this._run(msg, from)
        .catch(e => ({ exitCode: 125, stdout: '', stderr: `chronolog: ${e?.message ?? e}\n` }))
        .then(reply => this._send({ t: 'result', id: msg.id, epoch: this.epoch, ...reply }, from))
    }
  }

  async _run(msg, from) {
    const r = msg.request ?? {}
    const who = (await describeMemberFromApp(this.app)(from)) ?? {}
    const { user } = await this.machine.ensureGuestAccount({
      principal: who.accountId ?? guestPrincipal(from),
      name: guestAccountName(who.displayName, from),
      displayName: who.displayName ?? null,
    })
    const res = await this.machine.exec({
      ...(r.argv ? { argv: r.argv } : { cmd: String(r.cmd ?? '') }),
      ...(r.stdin ? { stdin: Buffer.from(r.stdin, 'base64') } : {}),
      ...(r.cwd ? { cwd: r.cwd } : {}),
      env: r.env ?? {},
      timeoutMs: Math.min(Number(r.timeoutMs) || 60_000, 600_000),
      user,
    })
    return { exitCode: res.exitCode ?? (res.ok ? 0 : 1), stdout: res.stdout ?? '', stderr: res.stderr ?? '', user }
  }

  /** Run a command on the machine as `user` (default root), from this device. */
  exec(request) { return this.machine.exec(request) }

  /** Pass the machine to device `to`: checkpoint, then name it host with the next epoch. */
  async handoff(to) {
    const at = await this.checkpoint()
    await this._send({ t: 'handoff', epoch: this.epoch, host: this.host, to, nextEpoch: this.epoch + 1, checkpoint: at })
    await this.close({ quietly: true })
    return at
  }

  async close({ quietly = false } = {}) {
    if (this._closed) return
    this._closed = true
    for (const t of this._timers) clearInterval(t)
    if (!quietly) await this._send({ t: 'end', epoch: this.epoch, host: this.host })
    await this._listener?.close()
    await this.machine?.close().catch(() => {})
    this.machine = null
  }
}

/**
 * Take part in a live machine: send requests to the host, and take over or accept a handoff. Only
 * the host runs the machine. With `replay: true` this device also holds a replica that replays the
 * host's tape (to watch or check it): `jet` is the replica core (read its screen with
 * `readGpuScanout`), `onConsole(bytes)` sees console output as the replica reaches it, and each
 * checkpoint is compared on arrival (`verified`, `diverged`).
 */
export class LiveMachineFollower {
  constructor({ app, session, replay = false, onConsole = null, onHost = null, machineOptions = {}, takeoverOptions = {} }) {
    this.app = app
    this.replay = replay
    this.session = session
    this.topic = liveMachineTopic(session)
    this.onConsole = onConsole
    this.onHost = onHost
    this.machineOptions = machineOptions
    this.takeoverOptions = takeoverOptions
    this.current = null // { epoch, host, checkpoint, position }
    this.position = 0 // entries replayed on the replica
    this.verified = 0 // checkpoints the replica reached with the same RAM and devices
    this.diverged = null
    this.lastCheckpoint = null
    this.jet = null
    this._ramRoot = null
    this._segs = new Map() // seq -> payload, for the current epoch
    this._nextSeq = 0
    this._waiting = new Map() // request id -> resolve
    this._checkpoints = [] // { at, roots } not yet reached
    this._applying = Promise.resolve()
    this._hostWaiters = []
    this.hosted = null // a LiveMachineHost when this device took over
  }

  async join({ timeoutMs = 30_000 } = {}) {
    this._listener = listen(this.app, this.topic, (msg, from) => this._onSignal(msg, from))
    const deadline = Date.now() + timeoutMs
    while (!this.current) {
      await this.app.signals.send(this.topic, { t: 'join' }).catch(() => {})
      if (Date.now() > deadline) throw new Error(`VM_LIVE_NO_HOST:${this.session}`)
      await this._waitForHost(1_000)
    }
    return this.current
  }

  _waitForHost(ms) {
    return new Promise(resolve => {
      const t = setTimeout(resolve, ms)
      this._hostWaiters.push(() => { clearTimeout(t); resolve() })
    })
  }

  async _onSignal(msg, from) {
    if (msg.session !== undefined && msg.session !== this.session) return
    if (msg.t === 'host') return this._onHost(msg)
    if (msg.t === 'seg' && this.replay && this.current && msg.epoch === this.current.epoch && msg.host === this.current.host) {
      if (msg.seq >= this._nextSeq) this._segs.set(msg.seq, msg)
      this._drain()
      return
    }
    if (msg.t === 'checkpoint' && this.current && msg.epoch === this.current.epoch) {
      this.lastCheckpoint = { at: msg.at, seq: msg.seq, roots: msg.roots }
      if (!this.replay) return
      this._checkpoints.push(this.lastCheckpoint)
      this._drain()
      return
    }
    if (msg.t === 'handoff' && this.current && msg.epoch === this.current.epoch) {
      this.lastCheckpoint = msg.checkpoint
      if (msg.to === (await this._self())) {
        await this.takeOver({ epoch: msg.nextEpoch, checkpoint: msg.checkpoint })
      }
      return
    }
    if (msg.t === 'result' && this._waiting.has(msg.id)) {
      const resolve = this._waiting.get(msg.id)
      this._waiting.delete(msg.id)
      resolve(msg)
    }
  }

  async _self() {
    return this.app.publicKeyHex ?? this.app.session?.publicKeyHex ?? this.app.identity?.publicKeyHex
  }

  async _onHost(msg) {
    if (this.current && !newer(msg, this.current)) {
      if (msg.epoch === this.current.epoch && msg.host === this.current.host) this.lastCheckpoint = msg.checkpoint ?? this.lastCheckpoint
      if (this.replay && msg.epoch === this.current.epoch && msg.host === this.current.host && msg.nextSeq > this._nextSeq && this._segs.size === 0) {
        // a segment went missing: ask for it again
        await this.app.signals.send(this.topic, { t: 'resend', seq: this._nextSeq }, { to: msg.host }).catch(() => {})
      }
      return
    }
    if (this.hosted && newer(msg, { epoch: this.hosted.epoch, host: this.hosted.host })) {
      await this.hosted.close({ quietly: true })
      this.hosted = null
    }
    this.current = { epoch: msg.epoch, host: msg.host }
    this.lastCheckpoint = msg.checkpoint
    this.onHost?.(this.current)
    for (const w of this._hostWaiters.splice(0)) w()
    if (!this.replay) return
    // Start (again) from the host's latest checkpoint, and ask for the segments after it
    this._applying = this._applying.then(() => this._restore(msg.checkpoint)).catch(e => { this.diverged = e })
    await this._applying
    await this.app.signals.send(this.topic, { t: 'resend', seq: msg.checkpoint.seq ?? 0 }, { to: msg.host }).catch(() => {})
  }

  async _restore(checkpoint) {
    this.jet?.close()
    this.jet = new PersistentNativeRiscvJet()
    await this.app.session.fetchContent([checkpoint.roots.checkpointRoot])
    const manifest = await readMachineCheckpoint({ cas: this.app.cas, checkpointRoot: checkpoint.roots.checkpointRoot })
    await restoreMachineCheckpoint({ cas: this.app.cas, checkpointRoot: checkpoint.roots.checkpointRoot, jet: this.jet })
    this._ramRoot = manifest.ramRoot
    this.position = checkpoint.at
    this._segs.clear()
    this._nextSeq = checkpoint.seq ?? 0
    this._checkpoints = this._checkpoints.filter(c => c.at > checkpoint.at)
    this.diverged = null
  }

  _drain() {
    this._applying = this._applying.then(async () => {
      for (;;) {
        if (this.diverged) return
        // a checkpoint the replica has reached: compare
        const due = this._checkpoints.findIndex(c => c.at === this.position)
        if (due >= 0) {
          const [c] = this._checkpoints.splice(due, 1)
          const state = await exportMachineState(this.jet, this.app.cas, this._ramRoot)
          this._ramRoot = state.ramRoot
          if (state.ramRoot !== c.roots.ramRoot || state.deviceSnapRoot !== c.roots.deviceSnapRoot) {
            this.diverged = new Error(`VM_LIVE_DIVERGED:checkpoint@${c.at}`)
            return
          }
          this.verified += 1
          continue
        }
        const seg = this._segs.get(this._nextSeq)
        if (!seg) return
        this._segs.delete(this._nextSeq)
        this._nextSeq += 1
        if (seg.at + (seg.entries?.length ?? seg.count) <= this.position) continue // before our checkpoint
        let entries = seg.entries
        if (!entries) {
          await this.app.session.fetchContent([seg.ref])
          entries = JSON.parse(decodeUtf8(await getCasBlob(this.app.cas, seg.ref)))
        }
        const skip = this.position - seg.at
        if (skip < 0) { this.diverged = new Error(`VM_LIVE_GAP:${this.position}<${seg.at}`); return }
        await replayTape(this.jet, entries, {
          from: skip,
          onEntry: (e, out) => { if (e.op === 'console-out' && out?.byteLength) this.onConsole?.(out) },
        })
        this.position = seg.at + entries.length
      }
    }).catch(e => { this.diverged = e })
    return this._applying
  }

  /** Wait until the replica has replayed at least `position` entries (or verified `checkpoints`). */
  async caughtUp({ position = null, checkpoints = null, timeoutMs = 60_000 } = {}) {
    if (!this.replay) throw new Error('VM_LIVE_NOT_REPLAYING: join with replay: true to hold a replica')
    const deadline = Date.now() + timeoutMs
    for (;;) {
      await this._applying
      if (this.diverged) throw this.diverged
      if ((position === null || this.position >= position) && (checkpoints === null || this.verified >= checkpoints)) return this.position
      if (Date.now() > deadline) throw new Error(`VM_LIVE_BEHIND:${this.position}/${position}`)
      await new Promise(r => setTimeout(r, 50))
    }
  }

  /** Run a command on the live machine (on its host) as this member's account. */
  async exec({ timeoutMs = 120_000, ...request }) {
    if (!this.current) throw new Error('VM_LIVE_NOT_JOINED')
    if (this.hosted) return this.hosted._run({ request: { ...request, ...(request.stdin != null ? { stdin: Buffer.from(request.stdin).toString('base64') } : {}) } }, await this._self())
    const id = bytesToHex(sha256Sync(utf8(`${Date.now()}:${Math.random()}`))).slice(0, 32)
    const reply = new Promise((resolve, reject) => {
      this._waiting.set(id, resolve)
      setTimeout(() => { if (this._waiting.delete(id)) reject(new Error(`VM_LIVE_TIMEOUT:${id}`)) }, timeoutMs).unref?.()
    })
    const body = { ...request, ...(request.stdin != null ? { stdin: Buffer.from(request.stdin).toString('base64') } : {}) }
    await this.app.signals.send(this.topic, { t: 'exec', id, request: body }, { to: this.current.host })
    return reply
  }

  /**
   * Run the machine on this device from now on: from `checkpoint` (default the host's latest), with
   * a newer epoch than any seen. Use when the host is gone; a handoff to this device calls it.
   */
  async takeOver({ epoch = null, checkpoint = null } = {}) {
    const from = checkpoint ?? this.lastCheckpoint
    if (!from) throw new Error('VM_LIVE_NO_CHECKPOINT')
    await this._applying
    this.jet?.close()
    this.jet = null
    const host = new LiveMachineHost({
      app: this.app,
      session: this.session,
      epoch: epoch ?? (this.current?.epoch ?? 0) + 1,
      machineOptions: this.machineOptions,
      ...this.takeoverOptions,
    })
    await this.app.session.fetchContent([from.roots.checkpointRoot])
    const at = await host.start({ checkpointRoot: from.roots.checkpointRoot })
    this.hosted = host
    this.current = { epoch: host.epoch, host: host.host }
    this.onHost?.(this.current)
    return at
  }

  async close() {
    await this._listener?.close()
    await this._applying.catch(() => {})
    this.jet?.close()
    this.jet = null
    await this.hosted?.close()
    for (const resolve of this._waiting.values()) resolve({ exitCode: 125, stdout: '', stderr: 'chronolog: left the machine\n' })
    this._waiting.clear()
  }
}

/** Start hosting a live machine on this device. */
export async function hostLiveMachine(app, { session, checkpointRoot = null, ...options }) {
  const host = new LiveMachineHost({ app, session, ...options })
  await host.start({ checkpointRoot })
  return host
}

/** Follow a live machine some device hosts. */
export async function joinLiveMachine(app, { session, ...options }) {
  const follower = new LiveMachineFollower({ app, session, ...options })
  await follower.join()
  return follower
}
