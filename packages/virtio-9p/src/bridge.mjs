//! Coherent `9P2000.L` bridge over Chronolog's `chronolog/vfs` + `SnapshotHandle` + `MicroNixLayerRegistry`.
//!
//! Enforces:
//! - Strict `cache=none` / `qid.version` coherence (reads directly from VFS/CAS; never stale guest page cache!)
//! - Automatic `basedOnReads` capture for every `Tread`/`Tgetattr` so promoted writes detect concurrent drift (`vfs:stale_read`)
//! - Read-only enforcement (`EROFS`) for `/nix/store/...` declarative micro-Nix layers

import { decodeP9Message, encodeP9Message, P9_ERRNO, P9_QID_TYPE, P9_TYPE } from './protocol.mjs'

function joinPath(base, name) {
  if (name === '' || name === '.') return base
  if (name === '..') {
    if (base === '/') return '/'
    const idx = base.lastIndexOf('/')
    return idx <= 0 ? '/' : base.slice(0, idx)
  }
  return base === '/' ? `/${name}` : `${base}/${name}`
}

function qidOf(entry) {
  return {
    type: entry.kind === 'dir' ? P9_QID_TYPE.DIR : entry.kind === 'symlink' ? P9_QID_TYPE.SYMLINK : P9_QID_TYPE.FILE,
    version: Number(entry.version ?? 1) >>> 0,
    path: BigInt(entry.ino ?? 1),
  }
}

export class Virtio9pVfsBridge {
  #app
  #vfsTopic
  #layers
  #fids = new Map()
  #readSet = new Map()

  constructor({ app, vfsTopic = 'vfs', layers = null }) {
    this.#app = app
    this.#vfsTopic = vfsTopic
    this.#layers = layers
  }

  /** Recorded `{ [path]: pageRoot }` read-set from all 9P reads during this execution quantum. */
  get basedOnReads() {
    return Object.fromEntries(this.#readSet.entries())
  }

  clearReadSet() {
    this.#readSet.clear()
  }

  async #stat(path) {
    // 1. Writable VFS layer takes precedence outside `/nix/store`
    if (!path.startsWith('/nix/')) {
      const snap = await this.#app.readView()
      try {
        const entry = await snap.query(this.#vfsTopic, { query: 'stat', arguments: { path } })
        if (entry !== null && entry !== undefined) {
          if (entry.kind === 'file' && typeof entry.pageRoot === 'string') {
            this.#readSet.set(path, entry.pageRoot)
          }
          return entry
        }
      } finally {
        snap.release()
      }
    }
    // 2. Fallback to immutable micro-Nix CAS package layers
    return this.#layers?.stat(path) ?? null
  }

  /** Handle one raw binary `9P2000.L` request frame and return the binary reply frame. */
  async handleFrame(reqBytes) {
    const req = decodeP9Message(reqBytes)
    const err = ecode => encodeP9Message({ type: P9_TYPE.Rlerror, tag: req.tag, ecode })

    switch (req.type) {
      case P9_TYPE.Tversion:
        return encodeP9Message({ type: P9_TYPE.Rversion, tag: req.tag, msize: Math.min(req.msize, 65536), version: '9P2000.L' })

      case P9_TYPE.Tattach: {
        const root = (await this.#stat('/')) ?? { kind: 'dir', ino: 1, version: 1, mode: 0o755 }
        this.#fids.set(req.fid, { path: '/', open: false })
        return encodeP9Message({ type: P9_TYPE.Rattach, tag: req.tag, qid: qidOf(root) })
      }

      case P9_TYPE.Twalk: {
        const base = this.#fids.get(req.fid)
        if (!base) return err(P9_ERRNO.ENOENT)
        let cur = base.path
        const qids = []
        for (const name of req.wnames) {
          const next = joinPath(cur, name)
          const st = await this.#stat(next)
          if (!st) return err(P9_ERRNO.ENOENT)
          qids.push(qidOf(st))
          cur = next
        }
        this.#fids.set(req.newfid, { path: cur, open: false })
        return encodeP9Message({ type: P9_TYPE.Rwalk, tag: req.tag, qids })
      }

      case P9_TYPE.Tlopen: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const st = await this.#stat(f.path)
        if (!st) return err(P9_ERRNO.ENOENT)
        f.open = true
        return encodeP9Message({ type: P9_TYPE.Rlopen, tag: req.tag, qid: qidOf(st), iounit: 65536 })
      }

      case P9_TYPE.Tlcreate: {
        const dir = this.#fids.get(req.fid)
        if (!dir) return err(P9_ERRNO.ENOENT)
        const target = joinPath(dir.path, req.name)
        if (this.#layers?.isReadOnlyPath(target)) return err(P9_ERRNO.EROFS)
        const sub = await this.#app.submit({
          updates: [{ topic: this.#vfsTopic, input: { command: 'writeFile', arguments: { path: target, text: '', mode: req.mode } } }],
        })
        await this.#app.sync()
        const mat = await sub.finalized()
        if (mat.outcome !== 'accepted') return err(P9_ERRNO.EIO)
        const st = await this.#stat(target)
        this.#fids.set(req.fid, { path: target, open: true })
        return encodeP9Message({ type: P9_TYPE.Rlcreate, tag: req.tag, qid: qidOf(st), iounit: 65536 })
      }

      case P9_TYPE.Tread: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const st = await this.#stat(f.path)
        if (!st) return err(P9_ERRNO.ENOENT)
        if (st.kind === 'dir') return err(P9_ERRNO.EISDIR)
        if (st.readOnly === true && this.#layers) {
          const data = await this.#layers.read(this.#app.cas, f.path, Number(req.offset), req.count)
          return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data: data ?? new Uint8Array(0) })
        }
        const snap = await this.#app.readView()
        try {
          const offset = Number(req.offset)
          const avail = Math.max(0, Number(st.size ?? 0) - offset)
          const length = Math.min(req.count, avail)
          const res = await snap.query(this.#vfsTopic, {
            query: 'readRange',
            arguments: { path: f.path, offset, length },
          })
          if (res?.pageRoot) this.#readSet.set(f.path, res.pageRoot)
          return encodeP9Message({ type: P9_TYPE.Rread, tag: req.tag, data: Uint8Array.from(res?.bytes ?? []) })
        } finally {
          snap.release()
        }
      }

      case P9_TYPE.Twrite: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        if (this.#layers?.isReadOnlyPath(f.path)) return err(P9_ERRNO.EROFS)
        const sub = await this.#app.submit({
          updates: [{
            topic: this.#vfsTopic,
            input: {
              command: 'writeRange',
              arguments: {
                path: f.path,
                offset: Number(req.offset),
                bytes: Array.from(req.data),
                ...(this.#readSet.size > 0 ? { basedOnReads: this.basedOnReads } : {}),
              },
            },
          }],
        })
        await this.#app.sync()
        const mat = await sub.finalized()
        if (mat.outcome !== 'accepted') return err(P9_ERRNO.EIO)
        // Refresh readSet to new pageRoot after our own accepted write
        await this.#stat(f.path)
        return encodeP9Message({ type: P9_TYPE.Rwrite, tag: req.tag, count: req.data.byteLength })
      }

      case P9_TYPE.Tgetattr: {
        const f = this.#fids.get(req.fid)
        if (!f) return err(P9_ERRNO.ENOENT)
        const st = await this.#stat(f.path)
        if (!st) return err(P9_ERRNO.ENOENT)
        return encodeP9Message({
          type: P9_TYPE.Rgetattr,
          tag: req.tag,
          qid: qidOf(st),
          mode: (st.kind === 'dir' ? 0o040000 : 0o100000) | (st.mode ?? (st.kind === 'dir' ? 0o755 : 0o644)),
          size: BigInt(st.size ?? 0),
          mtimeSec: BigInt(Math.floor((st.updatedAtMs ?? 0) / 1000)),
        })
      }

      case P9_TYPE.Tmkdir: {
        const dir = this.#fids.get(req.dfid)
        if (!dir) return err(P9_ERRNO.ENOENT)
        const target = joinPath(dir.path, req.name)
        if (this.#layers?.isReadOnlyPath(target)) return err(P9_ERRNO.EROFS)
        const sub = await this.#app.submit({
          updates: [{ topic: this.#vfsTopic, input: { command: 'mkdir', arguments: { path: target, mode: req.mode } } }],
        })
        await this.#app.sync()
        if ((await sub.finalized()).outcome !== 'accepted') return err(P9_ERRNO.EIO)
        const st = await this.#stat(target)
        return encodeP9Message({ type: P9_TYPE.Rmkdir, tag: req.tag, qid: qidOf(st) })
      }

      case P9_TYPE.Tunlinkat: {
        const dir = this.#fids.get(req.dfid)
        if (!dir) return err(P9_ERRNO.ENOENT)
        const target = joinPath(dir.path, req.name)
        if (this.#layers?.isReadOnlyPath(target)) return err(P9_ERRNO.EROFS)
        const sub = await this.#app.submit({
          updates: [{ topic: this.#vfsTopic, input: { command: 'delete', arguments: { path: target } } }],
        })
        await this.#app.sync()
        if ((await sub.finalized()).outcome !== 'accepted') return err(P9_ERRNO.EIO)
        return encodeP9Message({ type: P9_TYPE.Runlinkat, tag: req.tag })
      }

      case P9_TYPE.Tclunk:
        this.#fids.delete(req.fid)
        return encodeP9Message({ type: P9_TYPE.Rclunk, tag: req.tag })

      default:
        return err(P9_ERRNO.EOPNOTSUPP)
    }
  }
}
