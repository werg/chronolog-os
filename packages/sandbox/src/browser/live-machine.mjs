//! A live Linux machine in a browser: a shared machine's image (`chronolog-machine/v1`, as a
//! `vm/<name>` topic keeps it) restored into the canonical emulator's WebAssembly reactor and run
//! for as long as the page holds it, by the person's own device. Nobody runs it for them.
//!
//! - RAM pages fault in from the log's content store as the guest touches them (`pageMissing`,
//!   fetched, then `resume`), so opening it reads only what Linux actually uses.
//! - `/mnt` is the drive, through the live 9P bridge over this device's own log session: every
//!   file the guest writes is a `vfs` write signed by this device, which the drive's rules check as
//!   any of its writes. `homes` (user name -> uid) tells Linux whose `/home/<user>` is whose.
//! - Logins and commands go to the guest's `chronolog-execd` over virtio-vsock (port 2000): `exec`
//!   runs one command, `openPty` a login shell as a Linux user.
//!
//! No Node imports: runs in a browser Worker (bundled with shims for `node:events` and
//! `node:crypto`, see `bundle.mjs`) as well as in Node.

import { MerklePageFile } from '@chronolog/records'
import { DevicePageMissing, ReactorMachine, preloadRamTree } from '../../../riscv-core/ts/reactor-machine.mjs'
import { Virtio9pVfsBridge } from '../../../virtio-9p/src/bridge.mjs'
import { USERS_SCRIPT } from '../../../vm/src/machine-host/run.mjs'
import { VsockHostMux } from '../vsock-mux.mjs'

export { USERS_SCRIPT }
// The screen a page shows a login on (enough for a shell; no colours)
export { AnsiTerminalBuffer } from '../../../web-desktop/src/ansi-terminal.mjs'

const EXECD_PORT = 2000
const GUEST_TIMEBASE_HZ = 10_000_000
const SLICE_CYCLES = 5_000_000
const PAGE_SIZE = 65536
const enc = new TextEncoder()
const dec = new TextDecoder()

/** A login's caches live in /tmp (each user's own), not in their home on the drive, as a machine command's do. */
export const CACHES_SCRIPT = `cat > /etc/profile.d/chronolog-caches.sh <<'EOF'
c=/tmp/.cache-$(id -un)
export XDG_CACHE_HOME=$c PIP_CACHE_DIR=$c/pip npm_config_cache=$c/npm YARN_CACHE_FOLDER=$c/yarn GOCACHE=$c/go GOMODCACHE=$c/gomod
EOF`

const bare = ref => (typeof ref === 'string' && ref.startsWith('cas:sha256-') ? ref.slice('cas:sha256-'.length) : ref)
const b64ToHex = b64 => {
  const bin = atob(b64)
  let out = ''
  for (let i = 0; i < bin.length; i++) out += bin.charCodeAt(i).toString(16).padStart(2, '0')
  return out
}
const b64Encode = bytes => {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}
const b64Decode = b64 => Uint8Array.from(atob(b64 || ''), c => c.charCodeAt(0))
const concat = chunks => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let o = 0
  for (const c of chunks) { out.set(c, o); o += c.byteLength }
  return out
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

/** A machine's 9P device state (`server.mjs` form) as the live bridge's (`chronolog-9p-bridge-state/v1`). */
export function toBridgeState(ninep) {
  if (!ninep) return null
  return {
    format: 'chronolog-9p-bridge-state/v1',
    fids: (ninep.fids ?? []).map(f => ({ fid: f.fid, path: f.path, open: Boolean(f.open), orphanId: f.orphanId ?? null })),
    readSet: [],
    orphans: (ninep.orphans ?? []).map(o => ({ id: o.id, bytesHex: b64ToHex(o.bytes), mode: o.mode, ino: String(o.ino), version: o.version, refCount: o.refCount })),
    overlayFiles: [],
    overlayDeleted: [],
    locks: ninep.locks ?? [],
    nextSynthIno: String(ninep.nextSynthIno ?? '1000000'),
    nextOrphanId: Number(ninep.nextOrphanId ?? 1),
  }
}

/** The content store with the nodes this machine fetched readable synchronously (the emulator cannot wait). */
function heldCas(cas, nodes) {
  return new Proxy(cas, {
    get(target, prop) {
      if (prop === 'getSync') return (hash, partition) => nodes.get(hash) ?? target.getSync?.(hash, partition) ?? null
      if (prop === 'hasSync') return (hash, partition) => nodes.has(hash) || Boolean(target.hasSync?.(hash, partition))
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
}

/** Bytes from a vsock stream, read a line at a time. */
function lineReader(stream) {
  let buf = new Uint8Array(0)
  const waiters = []
  let closed = false
  const pump = () => {
    while (waiters.length > 0) {
      const nl = buf.indexOf(10)
      if (nl < 0) {
        if (closed) waiters.shift().reject(new Error('EXECD_CLOSED'))
        break
      }
      const line = dec.decode(buf.subarray(0, nl))
      buf = buf.slice(nl + 1)
      waiters.shift().resolve(line)
    }
  }
  const onData = chunk => { buf = concat([buf, new Uint8Array(chunk)]); pump() }
  stream.on('data', onData)
  stream.on('close', () => { closed = true; pump() })
  return {
    next: (timeoutMs = 30_000) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('EXECD_TIMEOUT')), timeoutMs)
      waiters.push({ resolve: v => { clearTimeout(t); resolve(v) }, reject: e => { clearTimeout(t); reject(e) } })
      pump()
    }),
    /** Stop reading lines: the rest of the stream (and what is buffered) goes to `onBytes`. */
    detach(onBytes) {
      stream.off?.('data', onData) ?? stream.removeListener?.('data', onData)
      if (buf.byteLength > 0) onBytes(buf)
      buf = new Uint8Array(0)
      stream.on('data', chunk => onBytes(new Uint8Array(chunk)))
    },
  }
}

export class LiveMachine {
  /**
   * `app`: this device's log application session (content store, views, writes). `image`: the
   * machine (`chronolog-machine/v1`). `module`: the reactor's compiled `WebAssembly.Module`.
   * `homes()`: user name -> uid, the drive's homes as Linux should own them.
   */
  constructor({ app, image, module, vfsTopic = 'vfs', homes = null, fetchNode = null, onOutput = null, onState = null }) {
    if (!image || image.format !== 'chronolog-machine/v1') throw new Error('LIVE_MACHINE_IMAGE_INVALID')
    this.app = app
    this.image = image
    this.module = module
    this.vfsTopic = vfsTopic
    this.homes = homes
    this.fetchNode = fetchNode ?? (hash => app.cas.get(hash, 'any'))
    this.onOutput = onOutput
    this.onState = onState
    this.state = 'new'
    this.nodes = new Map()
    this.usage = { pagesFetched: 0, cycles: 0n }
    this._rx = []
    this._input = []
    this._kick = null
    this._pumping = false
  }

  _setState(state, detail = null) {
    this.state = state
    this.onState?.(state, detail)
  }

  async _fetch(hash) {
    if (this.nodes.has(hash)) return
    const node = await this.fetchNode(hash)
    if (!node) throw new Error(`LIVE_MACHINE_PAGE_UNAVAILABLE:${hash}`)
    this.nodes.set(hash, node)
    this.usage.pagesFetched += 1
  }

  /** Restore the image and start running it. */
  async start() {
    this._setState('restoring')
    const casBase = this.app.cas
    const snapRoot = bare(this.image.snapshot)
    // The device snapshot is small and needed whole; RAM faults in page by page
    for (const [h, n] of await preloadRamTree({ get: (h) => this.fetchNode(h) }, snapRoot)) this.nodes.set(h, n)
    this.cas = heldCas(casBase, this.nodes)
    const file = new MerklePageFile({ dbRoot: snapRoot, cas: this.cas, partition: 'public', pageSize: PAGE_SIZE, onMissingCas: h => { throw new Error(`LIVE_MACHINE_SNAPSHOT_MISSING:${h}`) } })
    const snapshot = file.readRange(0, file.byteLength)
    // Opening a page file reads its manifest synchronously, before a step can fault.
    const ramRoot = bare(this.image.ramRoot)
    if (this.state !== 'restoring') return
    if (ramRoot) await this._fetch(ramRoot)
    if (this.state !== 'restoring') return
    this.m = new ReactorMachine({
      cas: this.cas,
      ramRoot,
      snapshot,
      profile: this.image.profile ?? 1,
      ramSize: this.image.ramSize ?? 256 * 1024 * 1024,
      module: { module: this.module },
    })
    this.bridge = new Virtio9pVfsBridge({
      app: this.app,
      vfsTopic: this.vfsTopic,
      homes: this.homes,
      allowSecretSign: false,
      connectGuestPort: port => this.connectGuestPort(port),
    })
    const ninep = toBridgeState(this.image.device?.ninep)
    if (ninep) this.bridge.restoreState(ninep)
    this.vsock = new VsockHostMux({ sendToGuest: pkt => { this._rx.push(pkt); this._wake() } })
    this._setState('running')
    void this._pump()
  }

  _wake() {
    const k = this._kick
    this._kick = null
    k?.()
    if (!this._pumping && this.state === 'running') void this._pump()
  }

  async _idle(ms) {
    await new Promise(resolve => {
      const t = setTimeout(() => { this._kick = null; resolve() }, ms)
      this._kick = () => { clearTimeout(t); resolve() }
    })
  }

  _emitOutput() {
    const out = []
    const uart = this.m.drainUart()
    if (uart.byteLength > 0) out.push(uart)
    const con = this.m.drainConsole()
    if (con.byteLength > 0) out.push(con)
    if (out.length > 0) this.onOutput?.(concat(out))
  }

  /** Retry only delivery to guest memory. The bridge may already have signed a drive write. */
  async _deliver(send) {
    while (this.state === 'running') {
      try {
        send()
        return true
      } catch (error) {
        if (!(error instanceof DevicePageMissing) || this.nodes.has(error.hash)) throw error
        await this._fetch(error.hash)
      }
    }
    return false
  }

  /** One slice, resumed across page faults: the stop the slice ended on. */
  async _slice(advanceMtime) {
    const start = this.m.x.cm_cycles()
    let res = this.m.step({ maxCycles: SLICE_CYCLES, advanceMtime })
    while (res.stop.kind === 'pageMissing') {
      const used = res.mcycle - start
      if (used < 0n || used >= BigInt(SLICE_CYCLES)) throw new Error('LIVE_MACHINE_INVALID_CYCLE_COUNT')
      if (!res.stop.hash || this.nodes.has(res.stop.hash)) throw new Error('LIVE_MACHINE_STALLED_PAGE_FAULT')
      await this._fetch(res.stop.hash)
      if (this.state !== 'running') return null
      res = this.m.resume({ maxCycles: BigInt(SLICE_CYCLES) - used })
    }
    this.usage.cycles = res.mcycle
    return res
  }

  async _pump() {
    if (this._pumping) return
    this._pumping = true
    let last = null
    try {
      while (this.state === 'running') {
        while (this._rx.length > 0) {
          const packet = this._rx[0]
          if (!await this._deliver(() => this.m.vsockPushRx(packet))) return
          this._rx.shift()
        }
        if (this.state !== 'running') return
        if (this._input.length > 0) { this.m.pushConsole(concat(this._input)); this._input = [] }
        let advanceMtime = 0n
        if (last?.stop.kind === 'wfi') {
          const target = last.stop.wakeAtMtime
          advanceMtime = target && target > last.mtime ? target : last.mtime + 50_000n
        }
        const res = await this._slice(advanceMtime)
        if (this.state !== 'running') return
        last = res
        this._emitOutput()
        const kind = res.stop.kind
        if (kind === 'virtioMmio9p') {
          const resp = await this.bridge.handleFrame(this.m.read9pRequest())
          if (!await this._deliver(() => this.m.complete9p(resp))) return
          last = null
          continue
        }
        if (kind === 'virtioMmioVsock') {
          for (const p of this.m.vsockDrainTx()) this.vsock.handleGuestPacket(p)
          last = null
          await sleep(0)
          continue
        }
        if (kind === 'wfi') {
          if (this.bridge.dirtyCount > 0) await this.bridge.flush().catch(error => this.onState?.('flush-failed', String(error?.message ?? error)))
          if (this._rx.length > 0 || this._input.length > 0) continue
          // Guest time is virtual (10 MHz): idle at wall-clock pace up to the guest's next timer
          const streams = this.vsock._streams?.size > 0
          const wakeAt = res.stop.wakeAtMtime
          const ms = wakeAt && wakeAt > res.mtime
            ? Math.min(Number(wakeAt - res.mtime) / (GUEST_TIMEBASE_HZ / 1000), streams ? 50 : 1000)
            : (streams ? 5 : 1000)
          if (ms >= 1) await this._idle(ms)
          continue
        }
        if (kind === 'halted' || kind === 'fatal' || kind === 'pageLost') {
          this._setState('halted', res.stop)
          break
        }
        // Let the page's other work (the log session, the terminal) run between slices
        await sleep(0)
      }
    } catch (error) {
      if (this.state === 'closed') return
      this.fault = error
      this._setState('faulted', String(error?.message ?? error))
    } finally {
      this._pumping = false
    }
  }

  /** Type into the machine's console (the boot console, not a login). */
  consoleInput(bytes) {
    this._input.push(typeof bytes === 'string' ? enc.encode(bytes) : bytes)
    this._wake()
  }

  async _execd(req, timeoutMs) {
    const stream = await this.vsock.connect(EXECD_PORT, { timeoutMs })
    stream.write(`${JSON.stringify(req)}\n`)
    return { stream, lines: lineReader(stream) }
  }

  /** Run one command to its end: `{ exitCode, stdout, stderr }`. */
  async exec({ cmd = '', argv = null, env = {}, cwd = null, stdin = null, timeoutMs = 60_000, user = null } = {}) {
    const { stream, lines } = await this._execd({
      op: 'exec', ...(argv ? { argv } : { cmd }), env, ...(cwd !== null ? { cwd } : {}), ...(user !== null ? { user } : {}),
      ...(stdin !== null ? { stdinB64: b64Encode(typeof stdin === 'string' ? enc.encode(stdin) : stdin) } : {}), timeoutMs,
    }, timeoutMs)
    try {
      const answer = JSON.parse(await lines.next(timeoutMs + 5000))
      if (!answer.ok) return { exitCode: 1, stdout: '', stderr: answer.error ?? 'EXEC_FAILED' }
      if (this.bridge.dirtyCount > 0) await this.bridge.flush()
      return { exitCode: answer.exitCode, stdout: dec.decode(b64Decode(answer.stdoutB64)), stderr: dec.decode(b64Decode(answer.stderrB64)) }
    } finally {
      stream.close()
    }
  }

  /**
   * Make the machine's users exactly `entries` (`user:uid:principal`, the login's own first), as a
   * shared machine's command has them, and keep caches out of the drive.
   */
  async setUsers(entries) {
    const made = await this.exec({ argv: ['/bin/sh', '-c', USERS_SCRIPT, 'users', ...entries] })
    if (made.exitCode !== 0) throw new Error(`LIVE_MACHINE_USERS_FAILED:${made.stderr || made.exitCode}`)
    if (!this._caches) {
      const caches = await this.exec({ argv: ['/bin/sh', '-c', CACHES_SCRIPT] })
      if (caches.exitCode === 0) this._caches = true
    }
  }

  /**
   * A login shell as `user` on a pseudo-terminal: `{ write(bytes|string), resize(cols, rows),
   * close() }`; output goes to `onData(bytes)`, and `onExit(code)` when the shell ends.
   */
  async openPty({ user = null, cols = 96, rows = 28, argv = null, env = {}, cwd = null, from = null, onData, onExit = null }) {
    const { stream, lines } = await this._execd({ op: 'pty', argv, env, cols, rows, ...(cwd !== null ? { cwd } : {}), ...(user !== null ? { user } : {}), ...(from !== null ? { from } : {}) }, 30_000)
    const ack = JSON.parse(await lines.next())
    if (!ack.ok) { stream.close(); throw new Error(`PTY_OPEN_FAILED:${ack.error}`) }
    let rx = new Uint8Array(0)
    lines.detach(chunk => {
      rx = concat([rx, chunk])
      while (rx.byteLength >= 5) {
        const len = new DataView(rx.buffer, rx.byteOffset + 1, 4).getUint32(0, false)
        if (rx.byteLength < 5 + len) break
        const type = rx[0]
        const payload = rx.slice(5, 5 + len)
        rx = rx.slice(5 + len)
        if (type === 1) onData(payload)
        else if (type === 3 && payload.byteLength >= 4) onExit?.(new DataView(payload.buffer).getInt32(0, false))
      }
    })
    stream.on('close', () => onExit?.(null))
    const frame = (type, payload) => {
      const out = new Uint8Array(5 + payload.byteLength)
      out[0] = type
      new DataView(out.buffer).setUint32(1, payload.byteLength, false)
      out.set(payload, 5)
      stream.write(out)
    }
    return {
      write: data => frame(1, typeof data === 'string' ? enc.encode(data) : data),
      resize: (c, r) => {
        const p = new Uint8Array(4)
        new DataView(p.buffer).setUint16(0, c & 0xffff, false)
        new DataView(p.buffer).setUint16(2, r & 0xffff, false)
        frame(2, p)
      },
      close: () => stream.close(),
    }
  }

  /** A raw stream to a TCP port inside the guest (over vsock), for the bridge's port files. */
  async connectGuestPort(guestPort, { host = '127.0.0.1', timeoutMs = 10_000 } = {}) {
    const { stream, lines } = await this._execd({ op: 'tcp-connect', host, port: Number(guestPort) }, timeoutMs)
    const ack = JSON.parse(await lines.next(timeoutMs))
    if (!ack.ok) { stream.close(); throw new Error(`GUEST_TCP_CONNECT_FAILED:${guestPort}:${ack.error}`) }
    let initialBytes = new Uint8Array(0)
    lines.detach(chunk => { initialBytes = concat([initialBytes, chunk]) })
    return { stream, initialBytes }
  }

  /** Stop the machine; files it wrote are already on the drive (flushed now). */
  async close() {
    this.state = 'closed'
    this._wake()
    this.vsock?.closeAll?.()
    if (this.bridge?.dirtyCount > 0) await this.bridge.flush().catch(() => {})
    this.bridge?.stopServices?.()
    this.onState?.('closed')
  }
}
