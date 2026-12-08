//! Declarative "micro-Nix" read-only CAS package layer overlay.
//!
//! Packages are built externally (e.g. via `nixpkgs.pkgsCross.riscv64-musl` or Alpine `apk`),
//! stored as immutable content-addressed blobs in Chronolog CAS, and mounted read-only at
//! `/nix/store/<hash>-<name>` and `/usr/...` underneath writable `chronolog/vfs` directories.

import { bytesToHex, sha256Sync, utf8 } from '../../os-runtime/src/bytes.mjs'

export class MicroNixLayerRegistry {
  #layers = new Map()
  #mountIndex = new Map()

  /** Build and store an immutable declarative package layer in Chronolog CAS. */
  async addLayer(cas, { name, version = '1.0.0', files, partition = 'public' }) {
    const manifestEntries = {}
    for (const [rawPath, content] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
      const norm = rawPath.startsWith('/') ? rawPath : '/' + rawPath
      const bytes = typeof content === 'string' ? utf8(content) : content
      const hash = await cas.put(bytes, [], partition)
      manifestEntries[norm] = { hash, size: bytes.byteLength, mode: norm.includes('/bin/') ? 0o755 : 0o644 }
    }
    const manifest = { format: 'chronolog-micronix-layer/v1', name, version, entries: manifestEntries }
    const manifestBytes = utf8(JSON.stringify(manifest))
    const layerHash = await cas.put(manifestBytes, Object.values(manifestEntries).map(e => e.hash), partition)
    const storePrefix = `/nix/store/${layerHash.slice(0, 16)}-${name}-${version}`

    const record = { layerHash, name, version, storePrefix, entries: manifestEntries }
    this.#layers.set(layerHash, record)
    for (const [relPath, meta] of Object.entries(manifestEntries)) {
      const storePath = `${storePrefix}${relPath}`
      this.#mountIndex.set(storePath, { ...meta, path: storePath, layerHash, readOnly: true })
      // Also project standard FHS binaries/libraries into read-only `/usr/...`
      if (relPath.startsWith('/bin/') || relPath.startsWith('/lib/') || relPath.startsWith('/usr/')) {
        const fhsPath = relPath.startsWith('/usr/') ? relPath : `/usr${relPath}`
        this.#mountIndex.set(fhsPath, { ...meta, path: fhsPath, layerHash, readOnly: true })
      }
    }
    return record
  }

  stat(path) {
    const hit = this.#mountIndex.get(path)
    if (hit !== undefined) {
      return {
        kind: 'file',
        path: hit.path,
        ino: parseInt(bytesToHex(sha256Sync(utf8(hit.path))).slice(0, 8), 16) + 1_000_000,
        size: hit.size,
        mode: hit.mode,
        version: 1,
        casHash: hit.hash,
        readOnly: true,
      }
    }
    // Virtual directory check for any prefix of a mounted read-only file
    const prefix = path === '/' ? '/' : path + '/'
    for (const mounted of this.#mountIndex.keys()) {
      if (mounted.startsWith(prefix)) {
        return {
          kind: 'dir',
          path,
          ino: parseInt(bytesToHex(sha256Sync(utf8(path))).slice(0, 8), 16) + 1_000_000,
          size: 0,
          mode: 0o555,
          version: 1,
          readOnly: true,
        }
      }
    }
    return null
  }

  async read(cas, path, offset, count, partition = 'public') {
    const hit = this.#mountIndex.get(path)
    if (hit === undefined) return null
    const node = await cas.get(hit.hash, partition)
    if (node === null) throw new Error(`MICRONIX_CAS_MISSING:${hit.hash}`)
    return node.bytes.slice(offset, offset + count)
  }

  isReadOnlyPath(path) {
    return path === '/nix' || path.startsWith('/nix/') || this.#mountIndex.has(path)
  }

  listLayers() {
    return [...this.#layers.values()]
  }
}
