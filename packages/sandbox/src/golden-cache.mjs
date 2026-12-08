//! Local golden-boot cache: `CGOLD01` RAM+device images written natively by the daemon, plus a
//! `<key>.meta.json` sidecar recording the image's complete RAM `ramRoot`.
//!
//! The cache is an accelerator only (see `riscv-core/ts/ram-merkle.mjs`): checkpoints always carry a
//! complete `ramRoot`, and a golden is used to restore one only when its tree is present in the
//! caller's CAS, so a stale, missing or foreign golden can cost speed but never correctness.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ingestGoldenFile } from '../../riscv-core/ts/index.mjs'

const META_FORMAT = 'chronolog-golden-meta/v1'

function fingerprint(path) {
  const st = statSync(path)
  return `${st.size}:${Math.trunc(st.mtimeMs)}`
}

export class GoldenCache {
  constructor(dir) {
    this.dir = dir
    /** cas -> (`${key}\0${partition}` -> Promise<ramRoot>): dedupes concurrent ingestion per CAS. */
    this._ingesting = new WeakMap()
  }

  pathFor(key) {
    return join(this.dir, `${key}.bin`)
  }

  metaPathFor(key) {
    return join(this.dir, `${key}.meta.json`)
  }

  has(key) {
    return existsSync(this.pathFor(key))
  }

  /** Sidecar metadata if it still describes the golden file on disk (same size + mtime). */
  readMeta(key) {
    const path = this.pathFor(key)
    const metaPath = this.metaPathFor(key)
    if (!existsSync(path) || !existsSync(metaPath)) return null
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
      if (meta.format !== META_FORMAT || meta.fingerprint !== fingerprint(path)) return null
      return { ...meta, key, path }
    } catch {
      return null
    }
  }

  _writeMeta(key, meta) {
    mkdirSync(this.dir, { recursive: true })
    const metaPath = this.metaPathFor(key)
    const tmp = `${metaPath}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify({ format: META_FORMAT, ...meta, fingerprint: fingerprint(this.pathFor(key)) }))
    renameSync(tmp, metaPath)
  }

  /**
   * Complete RAM root of golden `key`, with its Merkle tree present in `cas` (ingested at most once
   * per CAS: ~1 GB/s native SHA-256 over the golden pages).
   */
  ensureRamRoot({ cas, key, ramSize, arch, partition = 'public' }) {
    const id = `${key}\0${partition}`
    const perCas = this._ingesting.get(cas) ?? new Map()
    this._ingesting.set(cas, perCas)
    let p = perCas.get(id)
    if (!p) {
      p = (async () => {
        const meta = this.readMeta(key)
        if (meta?.ramRoot && (await cas.get(meta.ramRoot, partition))) return meta.ramRoot
        const ramRoot = await ingestGoldenFile({ cas, path: this.pathFor(key), ramSize, partition })
        this._writeMeta(key, { ramRoot, ramSize, arch })
        return ramRoot
      })()
      perCas.set(id, p)
      p.catch(() => perCas.delete(id))
    }
    return p
  }

  /** A local golden whose complete RAM root is `ramRoot` (same arch + RAM size), or null. */
  findByRamRoot(ramRoot, { arch = null, ramSize = null } = {}) {
    if (!ramRoot || !existsSync(this.dir)) return null
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.meta.json')) continue
      const meta = this.readMeta(f.slice(0, -'.meta.json'.length))
      if (!meta || meta.ramRoot !== ramRoot) continue
      if (arch && meta.arch !== arch) continue
      if (ramSize && meta.ramSize !== ramSize) continue
      return meta
    }
    return null
  }
}
