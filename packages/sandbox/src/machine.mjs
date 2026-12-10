//! Event-Driven Live RV64GC Linux Controller (`TendrilMachine`):
//! - Sub-millisecond WFI wakeup (0% CPU at idle)
//! - Structured `exec()` & interactive `openPty()` (real `TIOCSWINSZ` `SIGWINCH`) over `AF_VSOCK` (`chronolog-execd`)
//! - Port Exposure (`exposePort`) forwarding host `127.0.0.1:<hostPort>` -> guest `127.0.0.1:<guestPort>` over `AF_VSOCK`
//! - Filtered `SSH_AUTH_SOCK` (`FilteredSshAgentProxy` on Host CID 2 port 2022)
//! - MCP & LSP stdio bridges (`openStdioBridge`) over `AF_VSOCK`
//! - Instant live `fork()` (sub-second clone with rotated `vmgenid`!) & time-travel `rewind()`
//! - Scale-to-Zero Hibernation (`hibernate()` -> CAS checkpoint -> 0 RAM/CPU -> transparent auto-`wake()`!)

import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, statSync } from 'node:fs'
import net from 'node:net'
import { join, resolve } from 'node:path'
import { bytesToHex, decodeUtf8, sha256Sync, utf8 } from '../../os-runtime/src/bytes.mjs'
import { deriveForkActivation } from '../../os-runtime/src/policy.mjs'
import {
  NATIVE_JET_BIN_PATH,
  PersistentNativeRiscvJet,
  restoreMachineCheckpoint,
  saveMachineCheckpoint,
  defaultBootargs,
} from '../../riscv-core/ts/index.mjs'
import { Virtio9pVfsBridge } from '../../virtio-9p/src/bridge.mjs'
import { GoldenCache } from './golden-cache.mjs'
import { bgraToRgba, encodePng, keysForText } from './screen.mjs'
import { FilteredSshAgentProxy } from './ssh-agent-proxy.mjs'
import { VsockHostMux } from './vsock-mux.mjs'

const DEFAULT_LINUX_DIR = resolve(import.meta.dirname, '../../../artifacts/linux')
const VSOCK_EXECD_PORT = 2000
/** Guest timebase (RISC-V `timebase-frequency` / AArch64 `CNTFRQ_EL0`): one tick per retired instruction. */
const GUEST_TIMEBASE_HZ = 10_000_000
const VSOCK_SSH_AGENT_PORT = 2022
/** Host CID 2 port 2023: the guest's way to a service of the log (`chronolog connect`, `services.mjs`). */
const VSOCK_SERVICE_PORT = 2023

/** Normalize a guest architecture name: `riscv64` (default) or `aarch64` (`arm64`). */
export function normalizeArch(arch = 'riscv64') {
  const a = String(arch).toLowerCase()
  if (a === 'arm64' || a === 'aarch64') return 'aarch64'
  if (a === 'riscv64' || a === 'rv64' || a === 'riscv') return 'riscv64'
  throw new Error(`UNSUPPORTED_ARCH:${arch}`)
}

/** Boot artifacts for an architecture inside `linuxDir` (AArch64 boots at EL1 with no firmware). */
export function linuxArtifactsFor(arch, linuxDir, initrdFile = null) {
  const a = normalizeArch(arch)
  return a === 'aarch64'
    ? { arch: a, profile: 'aarch64', fwPath: null, imgPath: resolve(linuxDir, 'Image-arm64'), initrdPath: resolve(linuxDir, initrdFile ?? 'alpine-aarch64-initramfs.cpio') }
    : { arch: a, profile: 'rv64gc-lp64d', fwPath: resolve(linuxDir, 'fw_jump.bin'), imgPath: resolve(linuxDir, 'Image'), initrdPath: resolve(linuxDir, initrdFile ?? 'alpine-riscv64-initramfs.cpio') }
}

/**
 * Golden boot images are keyed by every input of the boot: firmware, kernel, initrd, RAM size and
 * the emulator itself (a device fix changes what the same kernel does at boot).
 */
function computeGoldenCacheKey({ arch = 'riscv64', fwPath, imgPath, initrdPath, ramSize, display = true }) {
  const parts = [fwPath, imgPath, initrdPath, NATIVE_JET_BIN_PATH].filter(Boolean).map(p => {
    const st = statSync(p)
    return `${p}:${st.size}:${Math.trunc(st.mtimeMs)}`
  })
  const fmt = arch === 'aarch64' ? 'ca64snp1' : 'crvsnp06'
  // A headless boot is another boot (no framebuffer in its devices): its golden never mixes with a display one
  return bytesToHex(sha256Sync(utf8(`${fmt}:${ramSize}:${parts.join('|')}${display ? '' : ':headless'}`))).slice(0, 24)
}

function readLineFromStream(stream, timeoutMs = 15_000) {
  return new Promise((resolveLine, rejectLine) => {
    let buf = Buffer.alloc(0)
    const timer = setTimeout(() => {
      cleanup()
      rejectLine(new Error('VSOCK_LINE_TIMEOUT'))
    }, timeoutMs)
    timer.unref?.()
    const onData = chunk => {
      buf = Buffer.concat([buf, Buffer.from(chunk)])
      const idx = buf.indexOf(0x0a)
      if (idx !== -1) {
        const line = buf.subarray(0, idx).toString('utf8')
        const rest = buf.subarray(idx + 1)
        cleanup()
        resolveLine({ line, rest })
      }
    }
    const onClose = () => {
      cleanup()
      rejectLine(new Error('VSOCK_STREAM_CLOSED_BEFORE_LINE'))
    }
    const cleanup = () => {
      clearTimeout(timer)
      stream.off('data', onData)
      stream.off('close', onClose)
    }
    stream.on('data', onData)
    stream.on('close', onClose)
  })
}

export class TendrilMachine extends EventEmitter {
  constructor({
    id = 'tendril-vm',
    app,
    vfsTopic = 'vfs',
    layers = null,
    linuxDir = DEFAULT_LINUX_DIR,
    arch = 'riscv64',
    timeWarp = false,
    goldenCacheDir = null,
    initrdFile = null,
    ramSize = 256 * 1024 * 1024,
    sshAgent = null,
    now = () => Date.now(),
    intentId = null,
    onSpawnChild = null,
    onEffectSubmit = null,
    db = {},
    display = true,
    driveHomes = null,
  }) {
    super()
    this.id = id
    this.app = app
    this.vfsTopic = vfsTopic
    /** The guest's SQL database: `{ topic = 'db', access = 'readwrite' | 'readonly' | 'off' }`. */
    this.db = db
    this.layers = layers
    this.linuxDir = linuxDir
    this.arch = normalizeArch(arch)
    /** Skip idle guest time while the host awaits the guest (exec/PTY streams open): `sleep 5` returns instantly. */
    this.timeWarp = Boolean(timeWarp)
    this.initrdFile = initrdFile
    this.ramSize = ramSize
    /**
     * Whether the guest gets a display. Headless (`false`) boots with `virtio_gpu.modeset=0`: the
     * virtio-gpu probe bails, fbcon never allocates a scanout, and checkpoints carry no framebuffer
     * pixels (about 6 MiB of device state otherwise). Desktops over RFB (Xvnc) need no scanout.
     */
    this.display = display !== false
    this.bridge = new Virtio9pVfsBridge({
      app,
      vfsTopic,
      layers,
      batchWrites: true,
      now,
      intentId: intentId ?? id,
      onSpawnChild,
      onEffectSubmit,
      db,
      // The services it offers (`chronolog serve`) are its own guest ports
      connectGuestPort: port => this.connectGuestPort(port),
      /**
       * The users whose `/home/<user>` on the drive is theirs (`driveHomes()`: user name -> uid, or
       * null), asked on every stat: the guest sees those homes as their users' under their stored
       * modes, so Linux refuses a write into someone else's home, as on a shared machine's runs.
       */
      homes: driveHomes,
    })
    // a 9P request that failed host-side is the guest's EIO; report it to whoever listens
    this.bridge.onError = (error, req) => { if (this.listenerCount('bridgeError') > 0) this.emit('bridgeError', error, req) }
    this.sshAgent = sshAgent instanceof FilteredSshAgentProxy ? sshAgent : new FilteredSshAgentProxy(sshAgent ?? {})
    this.jet = null
    this.vsock = null
    this.state = 'stopped' // stopped | booting | running | hibernated | closed
    this.hibernatedCheckpointRoot = null
    this.goldenCheckpointRoot = null
    this.checkpoints = []
    this._exposedPorts = new Map() // guestPort -> { guestPort, hostPort, host, server, connections }
    this._pumping = false
    this._wakePending = false
    this._pendingUartInput = []
    this._pendingVsockRx = []
    this._wakeTimer = null
    this._lastStep = null
    this._lastRamRoot = null
    /**
     * RAM lineage. Invariant: daemon RAM == content(`_lastRamRoot`) + pages dirtied since; every
     * `_lastRamRoot` is a COMPLETE image root. Right after a golden load, the base is the golden's
     * root, resolved lazily (`_pendingBaseRoot`, ingested into CAS in the background).
     */
    this._pendingBaseRoot = null
    /** Golden RAM root this machine descends from (restore acceleration hint only). */
    this._baseRamRoot = null
    this.goldenCache = new GoldenCache(goldenCacheDir ?? join(linuxDir, '.golden-cache'))
    this._bootOutput = ''
    this._execdReady = false
    this._idleHibernateTimer = null
    this._idleHibernateMs = 0
  }

  /** Enable automatic Scale-to-Zero hibernation after `idleMs` milliseconds of inactivity. */
  setIdleHibernate(idleMs) {
    this._idleHibernateMs = Math.max(0, Number(idleMs || 0))
    this._touchActivity()
  }

  _touchActivity() {
    if (this._idleHibernateTimer) {
      clearTimeout(this._idleHibernateTimer)
      this._idleHibernateTimer = null
    }
    if (this._idleHibernateMs > 0 && this.state === 'running') {
      this._idleHibernateTimer = setTimeout(() => {
        if (this.state === 'running') {
          void this.hibernate().catch(() => {})
        }
      }, this._idleHibernateMs)
      this._idleHibernateTimer.unref?.()
    }
  }

  _initJetAndVsock() {
    this.jet = new PersistentNativeRiscvJet()
    this.vsock = new VsockHostMux({
      sendToGuest: pkt => {
        this._pendingVsockRx.push(pkt)
        this._triggerPump()
      },
    })
    // Host CID 2 port 2022 -> Policy-filtered SSH_AUTH_SOCK agent proxy
    this.vsock.listen(VSOCK_SSH_AGENT_PORT, stream => {
      this.sshAgent.handleStream(stream)
    })
    // Host CID 2 port 2023 -> a service of the log: `{"service":NAME}\n`, answered `{"ok":true}\n`, then bytes
    this.vsock.listen(VSOCK_SERVICE_PORT, stream => {
      void this._connectService(stream)
    })
  }

  async _connectService(guest) {
    let remote = null
    try {
      const { line, rest } = await readLineFromStream(guest)
      const name = String(JSON.parse(line).service ?? '')
      const { openServiceStream } = await import('../../vm/src/services.mjs')
      remote = await openServiceStream(this.app, name)
      guest.write(`${JSON.stringify({ ok: true })}\n`)
      if (rest.length > 0) await remote.write(rest)
      remote.on('data', b => guest.write(Buffer.from(b)))
      remote.on('end', () => guest.end())
      remote.on('close', () => guest.close())
      guest.on('data', b => { void remote.write(b) })
      guest.on('end', () => remote.end())
      guest.on('close', () => remote.close())
    } catch (e) {
      remote?.close()
      guest.write(`${JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) })}\n`)
      guest.close()
    }
  }

  /** Boot Linux 6.6.75 + Alpine 3.21 (or restore instantly from CAS checkpoint or shared Golden cache!). */
  async start({ checkpointRoot = null, captureGolden = false, useGoldenCache = true } = {}) {
    if (this.state === 'running') return { state: 'running', restored: false }
    if (this.state === 'hibernated' && this.hibernatedCheckpointRoot) {
      return this.wake()
    }
    this.state = 'booting'
    this._initJetAndVsock()

    if (checkpointRoot) {
      const t0 = performance.now()
      const manifest = await this._restoreCheckpoint(checkpointRoot)
      this.state = 'running'
      this._execdReady = true
      this._triggerPump()
      this._touchActivity()
      return { state: 'running', restored: true, restoredVia: manifest.restore.via, elapsedMs: Math.round(performance.now() - t0) }
    }

    const { profile, fwPath, imgPath, initrdPath } = linuxArtifactsFor(this.arch, this.linuxDir, this.initrdFile)
    const missing = [fwPath, imgPath, initrdPath].filter(p => p && !existsSync(p))
    if (missing.length > 0) {
      const hint = this.arch === 'aarch64' ? ' (npm run build:linux:arm64 && npm run build:alpine:arm64)' : ''
      throw new Error(`LINUX_ARTIFACTS_MISSING:${missing.join(',')}${hint}`)
    }

    const goldenKey = computeGoldenCacheKey({ arch: this.arch, fwPath, imgPath, initrdPath, ramSize: this.ramSize, display: this.display })
    const goldenCachePath = this.goldenCache.pathFor(goldenKey)

    if (useGoldenCache && this.goldenCache.has(goldenKey)) {
      try {
        const t0 = performance.now()
        // Direct Rust-native load (~40-80 ms, zero 131 MiB Node pipe copy, zero dirty pages!)
        const { bridgeState } = await this.jet.loadGoldenFile(goldenCachePath, { clearDirty: true })
        if (this.bridge && bridgeState) {
          this.bridge.restoreState(bridgeState)
        }
        this._adoptGoldenBase(goldenKey)
        this.state = 'running'
        this._execdReady = true
        this._triggerPump()
        this._touchActivity()
        const elapsedMs = Math.round(performance.now() - t0)
        return {
          state: 'running',
          restored: true,
          goldenCacheHit: true,
          elapsedMs,
          goldenCheckpointRoot: this.goldenCheckpointRoot,
        }
      } catch {
        // Cache corrupt or incompatible — fall through cleanly to cold boot
        this.jet?.close()
        this._initJetAndVsock()
      }
    }

    const t0 = performance.now()
    await this.jet.init({ profile, ramSize: this.ramSize })
    await this.jet.bootLinux({
      fwJump: fwPath ? new Uint8Array(readFileSync(fwPath)) : new Uint8Array(0),
      kernelImage: new Uint8Array(readFileSync(imgPath)),
      initrd: new Uint8Array(readFileSync(initrdPath)),
      bootargs: this.display ? defaultBootargs(profile) : `${defaultBootargs(profile)} virtio_gpu.modeset=0`,
    })

    // Pump synchronously until Alpine reaches ready prompt and `chronolog-execd` starts
    let out = ''
    let lastRes = null
    for (let i = 0; i < 1200; ) {
      let advanceMtime = 0n
      if (lastRes && lastRes.stop.kind === 'wfi') {
        advanceMtime = lastRes.stop.wakeAtMtime && lastRes.stop.wakeAtMtime > lastRes.mtime
          ? lastRes.stop.wakeAtMtime
          : lastRes.mtime + 50_000n
      }
      const res = await this.jet.step({ maxCycles: 10_000_000, advanceMtime, fastStep: true })
      lastRes = res
      if (res.uartOut.byteLength > 0) {
        const text = decodeUtf8(res.uartOut)
        out += text
        this._bootOutput += text
        this.emit('uart', text)
      }
      if (res.stop.kind === 'virtioMmio9p') {
        const req = await this.jet.readMmio9pRequest()
        const resp = await this.bridge.handleFrame(req)
        await this.jet.complete9p(resp)
        lastRes = null
        continue
      }
      if (res.stop.kind === 'virtioMmioVsock') {
        const pkts = await this.jet.vsockDrainTx()
        for (const p of pkts) this.vsock.handleGuestPacket(p)
        lastRes = null
        continue
      }
      i += 1
      if (out.includes('CHRONOLOG_ALPINE_READY') && res.stop.kind === 'wfi') {
        // Give background chronolog-execd a couple of timer ticks to finish bind(AF_VSOCK:2000)
        for (let k = 0; k < 20; k++) {
          const tickMtime = res.stop.wakeAtMtime && res.stop.wakeAtMtime > res.mtime
            ? res.stop.wakeAtMtime
            : (lastRes?.mtime ?? 0n) + 100_000n
          const r2 = await this.jet.step({ maxCycles: 5_000_000, advanceMtime: tickMtime, fastStep: true })
          lastRes = r2
          if (r2.stop.kind === 'virtioMmio9p') {
            const req = await this.jet.readMmio9pRequest()
            const resp = await this.bridge.handleFrame(req)
            await this.jet.complete9p(resp)
          }
          if (r2.stop.kind === 'wfi' && k >= 6) break
        }
        break
      }
    }

    if (!out.includes('CHRONOLOG_ALPINE_READY')) {
      throw new Error(`ALPINE_BOOT_FAILED:${out.slice(-400)}`)
    }

    this._lastStep = lastRes
    this.state = 'running'
    this._triggerPump()

    // Wait for background `chronolog-execd` (AF_VSOCK port 2000) to finish binding
    const execdDeadline = Date.now() + 15_000
    while (Date.now() < execdDeadline) {
      try {
        const s = await this.vsock.connect(VSOCK_EXECD_PORT, { timeoutMs: 2000 })
        s.write('{"op":"ping"}\n')
        const { line } = await readLineFromStream(s, 3000)
        s.close()
        const ack = JSON.parse(line)
        if (ack.ok && ack.pong) {
          this._execdReady = true
          break
        }
      } catch {
        await new Promise(r => setTimeout(r, 80))
      }
    }
    this._touchActivity()

    if (useGoldenCache && !existsSync(goldenCachePath)) {
      const prev = await this._quiesce()
      try {
        await this.bridge.flush()
        // Save CGOLD01 directly from Rust to disk (~30 ms, zero 131 MiB stdout copy!)
        await this.jet.saveGoldenFile(goldenCachePath, this.bridge.exportState())
        await this.jet.markClean()
        this._adoptGoldenBase(goldenKey)
      } finally {
        this.state = prev
        this._triggerPump()
      }
    }
    if (captureGolden) {
      const snap = await this.checkpoint({ label: 'golden-boot' })
      this.goldenCheckpointRoot = snap.checkpointRoot
    }

    return {
      state: 'running',
      restored: false,
      bootMs: Math.round(performance.now() - t0),
      goldenCheckpointRoot: this.goldenCheckpointRoot,
    }
  }

  /** Daemon RAM now equals golden `key` (dirty bits clear): its complete root becomes the lineage base. */
  _adoptGoldenBase(key) {
    const cas = this.app.cas
    this._lastRamRoot = null
    this._pendingBaseRoot = this.goldenCache.ensureRamRoot({ cas, key, ramSize: this.ramSize, arch: this.arch })
    this._pendingBaseRoot.catch(() => {}) // surfaced by the next checkpoint
  }

  async _settleBaseRoot() {
    if (this._pendingBaseRoot) {
      const root = await this._pendingBaseRoot
      this._pendingBaseRoot = null
      this._lastRamRoot = root
      this._baseRamRoot = root
    }
  }

  /** Restore a checkpoint (golden-accelerated when a matching local golden is in this CAS). */
  async _restoreCheckpoint(checkpointRoot) {
    const cas = this.app.cas
    const manifest = await restoreMachineCheckpoint({
      cas,
      checkpointRoot,
      jet: this.jet,
      bridge: this.bridge,
      resolveGolden: async m => {
        const g = this.goldenCache.findByRamRoot(m.baseRamRoot, { arch: m.metadata?.arch ?? this.arch, ramSize: m.ramSize })
        return g && (await cas.get(g.ramRoot)) ? g : null
      },
    })
    this._pendingBaseRoot = null
    this._lastRamRoot = manifest.ramRoot
    this._baseRamRoot = manifest.baseRamRoot ?? null
    return manifest
  }

  _triggerPump() {
    if (this.state !== 'running' || !this.jet) return
    if (this._wakeTimer) {
      clearTimeout(this._wakeTimer)
      this._wakeTimer = null
    }
    this._wakePending = true
    if (!this._pumping) {
      void this._pumpLoop()
    }
  }

  async _pumpLoop() {
    if (this._pumping) return
    this._pumping = true
    try {
      while (this.state === 'running' && this.jet) {
        this._wakePending = false

        // Deliver any queued host -> guest vsock RX packets before stepping!
        while (this._pendingVsockRx.length > 0) {
          const pkt = this._pendingVsockRx.shift()
          await this.jet.vsockPushRx(pkt)
        }

        // Gather any queued UART bytes
        let uartInput = new Uint8Array(0)
        if (this._pendingUartInput.length > 0) {
          const total = this._pendingUartInput.reduce((s, c) => s + c.byteLength, 0)
          uartInput = new Uint8Array(total)
          let off = 0
          for (const c of this._pendingUartInput) { uartInput.set(c, off); off += c.byteLength }
          this._pendingUartInput = []
        }

        // Advance logical mtime cleanly if we are waking from WFI with no explicit IRQ
        let advanceMtime = 0n
        if (this._lastStep?.stop.kind === 'wfi' && uartInput.byteLength === 0) {
          const target = this._lastStep.stop.wakeAtMtime
          advanceMtime = target && target > this._lastStep.mtime
            ? target
            : this._lastStep.mtime + 50_000n
        }

        const res = await this.jet.step({ maxCycles: 10_000_000, advanceMtime, uartInput, fastStep: true })
        this._lastStep = res

        if (res.uartOut.byteLength > 0) {
          this.emit('uart', decodeUtf8(res.uartOut))
        }
        if (this.listenerCount('console') > 0) {
          const conOut = await this.jet.consoleDrain()
          if (conOut.byteLength > 0) {
            this.emit('console', conOut)
          }
        }

        if (res.stop.kind === 'virtioMmio9p') {
          const req = await this.jet.readMmio9pRequest()
          const resp = await this.bridge.handleFrame(req)
          await this.jet.complete9p(resp)
          this._lastStep = null
          continue
        }

        if (res.stop.kind === 'virtioMmioVsock') {
          const pkts = await this.jet.vsockDrainTx()
          for (const p of pkts) this.vsock.handleGuestPacket(p)
          this._lastStep = null
          // Yield microtask so JS handlers (SSH agent, TCP proxy, exec) can push RX replies
          await new Promise(r => setImmediate(r))
          continue
        }

        if (res.stop.kind === 'wfi') {
          if (this.bridge.dirtyCount > 0) {
            await this.bridge.flush()
          }
          if (this._pendingVsockRx.length > 0 || this._pendingUartInput.length > 0 || this._wakePending) {
            await new Promise(r => setImmediate(r))
            continue
          }
          // Park at 0% CPU until an external event arrives or the guest's next timer deadline.
          // Guest time is virtual (10 MHz = 1 tick/instruction): pace idle time at wall-clock speed
          // (sleep exactly to the deadline, not a fixed slice per WFI), or with `timeWarp` skip it
          // entirely while the host is waiting on the guest (open vsock streams).
          const hasActiveStreams = this.vsock && this.vsock._streams.size > 0
          if (this.timeWarp && hasActiveStreams) {
            await new Promise(r => setImmediate(r))
            continue
          }
          const wakeAt = res.stop.wakeAtMtime
          const sleepMs = wakeAt && wakeAt > res.mtime
            ? Math.min(Number(wakeAt - res.mtime) / (GUEST_TIMEBASE_HZ / 1000), hasActiveStreams ? 250 : 1000)
            : (hasActiveStreams ? 5 : 1000)
          if (sleepMs < 1) {
            await new Promise(r => setImmediate(r))
            continue
          }
          this._wakeTimer = setTimeout(() => {
            this._wakeTimer = null
            if (this.state === 'running') this._triggerPump()
          }, sleepMs)
          this._wakeTimer.unref?.()
          break
        }

        if (res.stop.kind === 'halted' || res.stop.kind === 'fatal') {
          this.emit('halt', res.stop)
          break
        }

        // Yield to Node event loop between 2.5M-cycle slices so SSH/HTTP/TCP stay responsive!
        await new Promise(r => setImmediate(r))
      }
    } catch (error) {
      // The pump runs detached: a host failure (the core process died, a device threw) halts the
      // machine visibly instead of freezing it with an unhandled rejection
      this.lastFault = error
      this.emit('halt', { kind: 'hostFault', message: String(error?.message ?? error) })
    } finally {
      this._pumping = false
    }
  }

  /** Pause the pump loop cleanly so snapshots/hibernation run atomically without interleaving. */
  async _quiesce() {
    if (this._wakeTimer) {
      clearTimeout(this._wakeTimer)
      this._wakeTimer = null
    }
    const prev = this.state
    this.state = 'quiescing'
    while (this._pumping) {
      await new Promise(r => setTimeout(r, 2))
    }
    return prev
  }

  /** Save an atomic, self-contained `chronolog-machine-checkpoint/v2` (device snapshot + complete 64 KiB `MerklePageFile` RAM + 9P state). */
  async checkpoint({ label = null } = {}) {
    await this.ensureAwake()
    const prev = await this._quiesce()
    try {
      await this.bridge.flush()
      await this._settleBaseRoot()
      // maxCycles 0: export device state + dirty pages without advancing the guest.
      const snapStep = await this.jet.step({ maxCycles: 0, cas: this.app.cas, ramRoot: this._lastRamRoot })
      if (snapStep.ramRoot) this._lastRamRoot = snapStep.ramRoot
      if (!this._lastRamRoot) throw new Error('CHECKPOINT_RAM_ROOT_UNRESOLVED')
      const saved = await saveMachineCheckpoint({
        cas: this.app.cas,
        deviceSnapBytes: snapStep.snapshot,
        ramRoot: this._lastRamRoot,
        ramSize: this.ramSize,
        bridge: this.bridge,
        baseRamRoot: this._baseRamRoot,
        metadata: { id: this.id, arch: this.arch, label, createdAtMs: Date.now() },
      })
      this.checkpoints.push({ checkpointRoot: saved.checkpointRoot, label, createdAtMs: Date.now() })
      return saved
    } finally {
      this.state = prev
      this._triggerPump()
    }
  }

  /** Scale-to-Zero Hibernation: save verified CAS checkpoint and terminate daemon (0 RAM / 0 CPU). */
  async hibernate() {
    if (this.state === 'hibernated') {
      return { hibernated: true, checkpointRoot: this.hibernatedCheckpointRoot }
    }
    const saved = await this.checkpoint({ label: 'hibernated' })
    await this._quiesce()
    this.vsock?.closeAll()
    this.jet?.close()
    this.jet = null
    this.vsock = null
    this.state = 'hibernated'
    this.hibernatedCheckpointRoot = saved.checkpointRoot
    this.emit('hibernated', { checkpointRoot: saved.checkpointRoot })
    return { hibernated: true, checkpointRoot: saved.checkpointRoot }
  }

  /** Instant Wake from Scale-to-Zero Hibernation (~600 ms from CAS checkpoint!). */
  async wake() {
    if (this.state === 'running') return { woke: false, state: 'running' }
    if (!this.hibernatedCheckpointRoot) {
      return this.start()
    }
    const t0 = performance.now()
    const root = this.hibernatedCheckpointRoot
    this.state = 'booting'
    this._lastStep = null
    this._pendingVsockRx = []
    this._pendingUartInput = []
    this._initJetAndVsock()
    await this._restoreCheckpoint(root)
    this.state = 'running'
    this._execdReady = true
    this._triggerPump()
    this._touchActivity()
    const elapsedMs = Math.round(performance.now() - t0)
    this.emit('woke', { checkpointRoot: root, elapsedMs })
    return { woke: true, checkpointRoot: root, elapsedMs }
  }

  async ensureAwake() {
    if (this.state === 'hibernated') await this.wake()
    else if (this.state === 'stopped') await this.start()
    this._touchActivity()
  }

  /**
   * Instant Live Fork ("Git for Running Machines"):
   * Clones live RAM (`MerklePageFile`) + device state (`CRVSNP05`) + open 9P FDs into a sibling
   * `TendrilMachine` with freshly rotated `vmgenid` + deterministic RNG so TLS/entropy diverge cleanly!
   */
  async fork({ id = `${this.id}-fork`, app = this.app, branchId = `fork-${Date.now()}` } = {}) {
    const saved = await this.checkpoint({ label: `fork-source:${branchId}` })
    const child = new TendrilMachine({
      id,
      app,
      vfsTopic: this.vfsTopic,
      layers: this.layers,
      linuxDir: this.linuxDir,
      arch: this.arch,
      timeWarp: this.timeWarp,
      goldenCacheDir: this.goldenCache.dir,
      initrdFile: this.initrdFile,
      ramSize: this.ramSize,
      sshAgent: this.sshAgent,
      db: this.db,
      display: this.display,
    })
    const t0 = performance.now()
    await child.start({ checkpointRoot: saved.checkpointRoot })
    const seedId = bytesToHex(sha256Sync(utf8(`${this.id}:${saved.checkpointRoot}:${branchId}`)))
    const { vmgenid, rngSeed } = deriveForkActivation(seedId, branchId)
    await child.jet.activateFork(vmgenid, rngSeed)
    return {
      machine: child,
      checkpointRoot: saved.checkpointRoot,
      vmgenidHex: bytesToHex(vmgenid),
      forkMs: Math.round(performance.now() - t0),
    }
  }

  /** Time-Travel Rewind: atomically restore BOTH guest RAM + device state + 9P VFS bridge state! */
  async rewind(checkpointRoot) {
    await this._quiesce()
    this.vsock?.closeAll()
    this.jet?.close()
    this._lastStep = null
    this._pendingVsockRx = []
    this._pendingUartInput = []
    this._initJetAndVsock()
    const t0 = performance.now()
    await this._restoreCheckpoint(checkpointRoot)
    this.state = 'running'
    this._execdReady = true
    this._triggerPump()
    this._touchActivity()
    return { rewound: true, checkpointRoot, elapsedMs: Math.round(performance.now() - t0) }
  }

  /**
   * Structured agent/CLI command execution over `AF_VSOCK` port 2000 (`chronolog-execd`).
   * `user` names the guest Linux account to run as (created on first use; `null`/`'root'` is root).
   * Non-root users start in their home directory unless `cwd` is given and they may enter it.
   */
  async exec({ cmd = '', argv = null, env = {}, cwd = null, stdin = null, timeoutMs = 30_000, user = null } = {}) {
    await this.ensureAwake()
    const stream = await this.vsock.connect(VSOCK_EXECD_PORT, { timeoutMs })
    const req = {
      op: 'exec',
      ...(argv ? { argv } : { cmd }),
      env,
      ...(cwd !== null ? { cwd } : {}),
      ...(user !== null ? { user } : {}),
      ...(stdin !== null ? { stdinB64: Buffer.from(stdin).toString('base64') } : {}),
      timeoutMs,
    }
    stream.write(`${JSON.stringify(req)}\n`)
    try {
      const { line } = await readLineFromStream(stream, timeoutMs + 5000)
      const parsed = JSON.parse(line)
      if (!parsed.ok) {
        return { ok: false, exitCode: 1, stdout: '', stderr: parsed.error ?? 'EXEC_FAILED' }
      }
      if (this.bridge.dirtyCount > 0) await this.bridge.flush()
      return {
        ok: true,
        exitCode: parsed.exitCode,
        stdout: Buffer.from(parsed.stdoutB64 || '', 'base64').toString('utf8'),
        stderr: Buffer.from(parsed.stderrB64 || '', 'base64').toString('utf8'),
      }
    } finally {
      stream.close()
    }
  }

  /**
   * Open an interactive Linux PTY (`pty.openpty()` + `TIOCSWINSZ` `SIGWINCH`) over `AF_VSOCK`.
   * `user` picks the guest account (a login shell in its home); `from` labels the session in `chronolog who`.
   */
  async openPty({ argv = null, env = {}, cwd = null, cols = 96, rows = 28, user = null, from = null } = {}) {
    await this.ensureAwake()
    const stream = await this.vsock.connect(VSOCK_EXECD_PORT)
    const req = { op: 'pty', argv, env, cols, rows, ...(cwd !== null ? { cwd } : {}), ...(user !== null ? { user } : {}), ...(from !== null ? { from } : {}) }
    stream.write(`${JSON.stringify(req)}\n`)
    const { line, rest } = await readLineFromStream(stream)
    const ack = JSON.parse(line)
    if (!ack.ok) {
      stream.close()
      throw new Error(`PTY_OPEN_FAILED:${ack.error}`)
    }

    const pty = new EventEmitter()
    let rx = Buffer.from(rest)
    const parseFrames = () => {
      while (rx.length >= 5) {
        const ftype = rx[0]
        const flen = rx.readUInt32BE(1)
        if (rx.length < 5 + flen) break
        const payload = rx.subarray(5, 5 + flen)
        rx = rx.subarray(5 + flen)
        if (ftype === 1) pty.emit('data', payload)
        else if (ftype === 3 && payload.length >= 4) pty.emit('exit', payload.readInt32BE(0))
      }
    }
    parseFrames()
    stream.on('data', chunk => {
      rx = Buffer.concat([rx, Buffer.from(chunk)])
      parseFrames()
    })
    stream.on('close', () => pty.emit('close'))

    pty.write = data => {
      const b = Buffer.isBuffer(data) ? data : Buffer.from(data)
      const hdr = Buffer.allocUnsafe(5)
      hdr[0] = 1
      hdr.writeUInt32BE(b.length, 1)
      stream.write(Buffer.concat([hdr, b]))
    }
    pty.resize = (c, r) => {
      const frame = Buffer.allocUnsafe(9)
      frame[0] = 2
      frame.writeUInt32BE(4, 1)
      frame.writeUInt16BE(c & 0xffff, 5)
      frame.writeUInt16BE(r & 0xffff, 7)
      stream.write(frame)
    }
    pty.close = () => stream.close()
    return pty
  }

  /** Open a raw TCP tunnel into guest Linux `127.0.0.1:<guestPort>` over `AF_VSOCK`. */
  async connectGuestPort(guestPort, { host = '127.0.0.1', timeoutMs = 10_000 } = {}) {
    await this.ensureAwake()
    const stream = await this.vsock.connect(VSOCK_EXECD_PORT, { timeoutMs })
    stream.write(`${JSON.stringify({ op: 'tcp-connect', host, port: Number(guestPort) })}\n`)
    const { line, rest } = await readLineFromStream(stream, timeoutMs)
    const ack = JSON.parse(line)
    if (!ack.ok) {
      stream.close()
      throw new Error(`GUEST_TCP_CONNECT_FAILED:${guestPort}:${ack.error}`)
    }
    return { stream, initialBytes: rest }
  }

  /**
   * Expose a guest Linux port (`127.0.0.1:<guestPort>`) on the host (`127.0.0.1:<hostPort>`).
   * Auto-wakes hibernated tendrils on the first incoming TCP/HTTP connection!
   */
  async exposePort(guestPort, { hostPort = 0, host = '127.0.0.1' } = {}) {
    const gPort = Number(guestPort)
    if (this._exposedPorts.has(gPort)) {
      const existing = this._exposedPorts.get(gPort)
      return { guestPort: gPort, hostPort: existing.hostPort, host: existing.host, url: `http://${existing.host}:${existing.hostPort}` }
    }
    const connections = new Set()
    const server = net.createServer(async clientSock => {
      connections.add(clientSock)
      clientSock.on('close', () => connections.delete(clientSock))
      try {
        const { stream, initialBytes } = await this.connectGuestPort(gPort)
        if (initialBytes?.length) clientSock.write(initialBytes)
        stream.on('data', chunk => { if (!clientSock.destroyed) clientSock.write(chunk) })
        stream.on('end', () => { if (!clientSock.destroyed) clientSock.end() })
        stream.on('close', () => { if (!clientSock.destroyed) clientSock.destroy() })
        clientSock.on('data', chunk => stream.write(chunk))
        clientSock.on('end', () => stream.end())
        clientSock.on('close', () => stream.close())
        clientSock.on('error', () => stream.close())
      } catch {
        clientSock.destroy()
      }
    })
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(hostPort, host, () => resolveListen())
    })
    const boundPort = server.address().port
    const rec = { guestPort: gPort, hostPort: boundPort, host, server, connections }
    this._exposedPorts.set(gPort, rec)
    return { guestPort: gPort, hostPort: boundPort, host, url: `http://${host}:${boundPort}` }
  }

  listExposedPorts() {
    return [...this._exposedPorts.values()].map(p => ({
      guestPort: p.guestPort,
      hostPort: p.hostPort,
      host: p.host,
      url: `http://${p.host}:${p.hostPort}`,
    }))
  }

  /**
   * Open a raw stdio bridge to an MCP server or LSP (`pyright`, `python3`, etc.) running inside Linux
   * over `AF_VSOCK` — directly consumable by host IDEs and coding agents!
   */
  async openStdioBridge({ argv, env = {}, cwd = null, timeoutMs = 15_000, user = null }) {
    await this.ensureAwake()
    const stream = await this.vsock.connect(VSOCK_EXECD_PORT, { timeoutMs })
    const req = { op: 'stdio-bridge', argv, env, ...(cwd !== null ? { cwd } : {}), ...(user !== null ? { user } : {}) }
    stream.write(`${JSON.stringify(req)}\n`)
    const { line, rest } = await readLineFromStream(stream, timeoutMs)
    const ack = JSON.parse(line)
    if (!ack.ok) {
      stream.close()
      throw new Error(`STDIO_BRIDGE_FAILED:${ack.error}`)
    }
    return { stream, initialBytes: rest }
  }

  /**
   * The guest display (VirtIO-GPU scanout): `{ width, height, frameSeq, rgba }`. `frameSeq` counts
   * the guest's flushes, so `0` means nothing has drawn yet (the guest has no GPU driver, or no
   * client opened `/dev/fb0` / `/dev/dri/card0`).
   */
  async readScreen() {
    await this.ensureAwake()
    const { width, height, frameSeq, bgra } = await this.jet.readGpuScanout()
    return { width, height, frameSeq, rgba: bgraToRgba(bgra) }
  }

  /**
   * Inject keyboard/pointer input into the guest (uinput devices `chronolog-keyboard` = event0 and
   * `chronolog-pointer` = event1, absolute over the display): `{ kind: 'key', code, down }` (Linux
   * keycodes), `{ kind: 'move', x, y }`, `{ kind: 'button', button: 'left'|'right'|'middle', down }`,
   * `{ kind: 'wheel', dy, dx }` (wheel clicks, positive dy scrolls up).
   */
  async sendInput(events, { timeoutMs = 15_000 } = {}) {
    await this._execdRequest({ op: 'input', events }, { timeoutMs, failure: 'INPUT_FAILED' })
  }

  /** One request/answer exchange with `chronolog-execd`; throws `<failure>:<error>` on `ok: false`. */
  async _execdRequest(req, { timeoutMs = 15_000, failure = 'EXECD_FAILED' } = {}) {
    await this.ensureAwake()
    const stream = await this.vsock.connect(VSOCK_EXECD_PORT, { timeoutMs })
    try {
      stream.write(`${JSON.stringify(req)}\n`)
      const { line } = await readLineFromStream(stream, timeoutMs)
      const ack = JSON.parse(line)
      if (!ack.ok) throw new Error(`${failure}:${ack.error}`)
      return ack
    } finally {
      stream.close()
    }
  }

  /**
   * The guest account of a Chronolog `principal` (an account id or device key), created on its first
   * visit under `name` (`name2`, `name3`... when another principal holds `name`). The principal is
   * kept with the account inside the machine (passwd GECOS), so it forks and rewinds with it.
   * Returns `{ user, uid, created }`.
   */
  async ensureGuestAccount({ principal, name = null, displayName = null }) {
    const { user, uid, created } = await this._execdRequest(
      { op: 'account', principal, ...(name ? { name } : {}), ...(displayName ? { displayName } : {}) },
      { failure: 'ACCOUNT_FAILED' },
    )
    return { user, uid, created }
  }

  /** Guest accounts (uid >= 1001): `[{ user, uid, principal, displayName }]`, principal null for named logins. */
  async listGuestAccounts() {
    return (await this._execdRequest({ op: 'accounts' }, { failure: 'ACCOUNTS_FAILED' })).accounts
  }

  /**
   * Open `user`'s own desktop (desktop image): their X display, started with a twm + xterm session
   * on first use and kept until the machine stops, served as RFB (VNC) only to them and root. The
   * returned stream carries RFB 3.8 bytes (`initialBytes` first); several connections to one user's
   * display share it. Root has no per-user desktop: it has the shared display :0.
   * Returns `{ stream, initialBytes, user, display }`.
   */
  async openDesktop({ user, width = 1024, height = 768, timeoutMs = 120_000 } = {}) {
    await this.ensureAwake()
    const stream = await this.vsock.connect(VSOCK_EXECD_PORT, { timeoutMs })
    stream.write(`${JSON.stringify({ op: 'desktop', user, width, height })}\n`)
    const { line, rest } = await readLineFromStream(stream, timeoutMs)
    const ack = JSON.parse(line)
    if (!ack.ok) {
      stream.close()
      throw new Error(`DESKTOP_FAILED:${ack.error}`)
    }
    return { stream, initialBytes: rest, user: ack.user, display: ack.display }
  }

  /** Put `text` on the shared desktop's clipboard (needs the desktop image's X display). */
  async setClipboard(text) {
    const res = await this.exec({ cmd: 'DISPLAY=:0 xsel --clipboard --input >/dev/null 2>&1', stdin: Buffer.from(String(text)) })
    if (res.exitCode !== 0) throw new Error(`CLIPBOARD_FAILED:${res.stderr || res.exitCode}`)
  }

  /** The shared desktop's clipboard text ('' when empty). */
  async getClipboard() {
    const res = await this.exec({ cmd: 'DISPLAY=:0 xsel --clipboard --output' })
    if (res.exitCode !== 0) throw new Error(`CLIPBOARD_FAILED:${res.stderr || res.exitCode}`)
    return res.stdout
  }

  /** Type `text` on the guest keyboard (US layout). */
  async typeText(text) {
    await this.sendInput(keysForText(text))
  }

  /** Move the pointer to (`x`, `y`) and click `button`. */
  async click(x, y, button = 'left') {
    await this.sendInput([{ kind: 'move', x, y }, { kind: 'button', button, down: true }, { kind: 'button', button, down: false }])
  }

  /** The guest display as PNG bytes. */
  async screenshotPng() {
    return encodePng(await this.readScreen())
  }

  async close() {
    if (this._idleHibernateTimer) {
      clearTimeout(this._idleHibernateTimer)
      this._idleHibernateTimer = null
    }
    await this._quiesce()
    await this.bridge?.stopServices?.()
    for (const p of this._exposedPorts.values()) {
      for (const c of p.connections) c.destroy()
      await new Promise(r => p.server.close(r))
    }
    this._exposedPorts.clear()
    this.vsock?.closeAll()
    this.jet?.close()
    this.jet = null
    this.vsock = null
    this.state = 'closed'
  }
}
