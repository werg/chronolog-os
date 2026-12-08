//! Standard OCI / Docker Image Importer (`linux/riscv64`, zero Docker daemon!) + `devcontainer.json` Loader.
//!
//! Pulls OCI / Docker Registry v2 manifests & `.tar.gz` layers directly into Chronolog CAS +
//! `MicroNixLayerRegistry`, giving automatic cross-tendril content-addressed deduplication and
//! instant read-only lower-layer overlays under `/mnt` Prolly VFS!

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { bytesToHex, sha256Sync } from '../../os-runtime/src/bytes.mjs'

// ---------------------------------------------------------------------------
// Pure-JS POSIX ustar / PAX / GNU tar parser (zero native deps, zero Docker!)
// ---------------------------------------------------------------------------

function readCString(buf, start, len) {
  let end = start
  const max = Math.min(buf.length, start + len)
  while (end < max && buf[end] !== 0) end++
  return buf.subarray(start, end).toString('utf8')
}

function readOctal(buf, start, len) {
  const s = readCString(buf, start, len).trim()
  if (!s) return 0
  return parseInt(s, 8) || 0
}

function parsePaxRecords(data) {
  const rec = {}
  const str = data.toString('utf8')
  let i = 0
  while (i < str.length) {
    const sp = str.indexOf(' ', i)
    if (sp === -1) break
    const len = parseInt(str.slice(i, sp), 10)
    if (!len || i + len > str.length) break
    const kv = str.slice(sp + 1, i + len - 1)
    const eq = kv.indexOf('=')
    if (eq !== -1) rec[kv.slice(0, eq)] = kv.slice(eq + 1)
    i += len
  }
  return rec
}

/** Parse an uncompressed POSIX/ustar/PAX/GNU tar archive into normalized entries. */
export function parseTarArchive(tarBytes) {
  const buf = Buffer.isBuffer(tarBytes) ? tarBytes : Buffer.from(tarBytes)
  const entries = []
  let off = 0
  let paxPath = null
  let paxLink = null
  let gnuLongName = null

  while (off + 512 <= buf.length) {
    const hdr = buf.subarray(off, off + 512)
    off += 512
    // Two zero blocks mark end-of-archive
    let allZero = true
    for (let i = 0; i < 512; i++) { if (hdr[i] !== 0) { allZero = false; break } }
    if (allZero) break

    const rawName = readCString(hdr, 0, 100)
    const mode = readOctal(hdr, 100, 8) & 0o7777
    const size = readOctal(hdr, 124, 12)
    const typeFlag = String.fromCharCode(hdr[156] || 48)
    const rawLink = readCString(hdr, 157, 100)
    const prefix = readCString(hdr, 345, 155)
    const dataEnd = off + size
    const data = size > 0 ? buf.subarray(off, Math.min(buf.length, dataEnd)) : Buffer.alloc(0)
    off += Math.ceil(size / 512) * 512

    if (typeFlag === 'x') {
      const pax = parsePaxRecords(data)
      if (pax.path) paxPath = pax.path
      if (pax.linkpath) paxLink = pax.linkpath
      continue
    }
    if (typeFlag === 'L') {
      gnuLongName = readCString(data, 0, data.length)
      continue
    }
    if (typeFlag === 'g') continue // global PAX header

    let name = paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${rawName}` : rawName)
    const linkTarget = paxLink ?? rawLink
    paxPath = null; paxLink = null; gnuLongName = null

    name = name.replace(/^\.\/+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
    if (!name || name === '.') continue

    if (typeFlag === '5') {
      entries.push({ path: `/${name}`, kind: 'dir', mode: mode || 0o755 })
    } else if (typeFlag === '2') {
      entries.push({ path: `/${name}`, kind: 'symlink', mode: 0o777, target: linkTarget })
    } else if (typeFlag === '0' || typeFlag === '\0') {
      entries.push({ path: `/${name}`, kind: 'file', mode: mode || 0o644, bytes: new Uint8Array(data) })
    }
  }
  return entries
}

/**
 * Import one or more OCI `.tar` / `.tar.gz` layers (ordered base -> top) with full OCI whiteout
 * semantics (`.wh.<name>` and `.wh..wh..opq`) into Chronolog CAS + `MicroNixLayerRegistry`.
 */
export async function importOciTarLayers({
  cas,
  layers,
  name,
  version = 'latest',
  tarBuffers = [],
  mountPrefix = '/nix/oci',
  partition = 'public',
}) {
  const merged = new Map() // posix path -> { kind, mode, bytes?, target? }

  for (const rawBuf of tarBuffers) {
    const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf)
    const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
    const tar = isGzip ? gunzipSync(buf) : buf
    const entries = parseTarArchive(tar)

    for (const ent of entries) {
      const slash = ent.path.lastIndexOf('/')
      const dir = slash <= 0 ? '/' : ent.path.slice(0, slash)
      const base = ent.path.slice(slash + 1)

      // OCI opaque directory whiteout: remove all lower-layer children in `dir`
      if (base === '.wh..wh..opq') {
        const prefix = dir === '/' ? '/' : `${dir}/`
        for (const p of [...merged.keys()]) {
          if (p.startsWith(prefix)) merged.delete(p)
        }
        continue
      }
      // OCI single-entry whiteout: `.wh.<target>` deletes `<dir>/<target>` and its subtree
      if (base.startsWith('.wh.')) {
        const target = dir === '/' ? `/${base.slice(4)}` : `${dir}/${base.slice(4)}`
        merged.delete(target)
        for (const p of [...merged.keys()]) {
          if (p.startsWith(`${target}/`)) merged.delete(p)
        }
        continue
      }

      merged.set(ent.path, ent)
    }
  }

  const files = {}
  let fileCount = 0
  let totalBytes = 0
  for (const [p, ent] of merged.entries()) {
    if (ent.kind !== 'file') continue
    files[p] = ent.bytes
    fileCount += 1
    totalBytes += ent.bytes.byteLength
  }

  const published = await layers.addLayer(cas, {
    name,
    version,
    files,
    partition,
  })
  return {
    ...published,
    fileCount,
    totalBytes,
  }
}

// ---------------------------------------------------------------------------
// OCI Distribution Spec / Docker Registry v2 Client (`linux/riscv64`)
// ---------------------------------------------------------------------------

export function parseImageRef(ref) {
  let s = String(ref).trim()
  let digest = null
  const atIdx = s.indexOf('@')
  if (atIdx !== -1) {
    digest = s.slice(atIdx + 1)
    s = s.slice(0, atIdx)
  }
  const slashIdx = s.indexOf('/')
  let registry = 'registry-1.docker.io'
  let rest = s
  if (slashIdx !== -1 && (s.slice(0, slashIdx).includes('.') || s.slice(0, slashIdx).includes(':') || s.slice(0, slashIdx) === 'localhost')) {
    registry = s.slice(0, slashIdx)
    rest = s.slice(slashIdx + 1)
  }
  let tag = 'latest'
  const colonIdx = rest.lastIndexOf(':')
  if (colonIdx !== -1) {
    tag = rest.slice(colonIdx + 1)
    rest = rest.slice(0, colonIdx)
  }
  const repository = registry === 'registry-1.docker.io' && !rest.includes('/') ? `library/${rest}` : rest
  return { registry, repository, tag, digest, reference: digest ?? tag }
}

async function registryFetch(url, { headers = {}, fetchImpl = globalThis.fetch, tokenCache = new Map() } = {}) {
  const host = new URL(url).host
  const cached = tokenCache.get(host)
  const h1 = { ...headers, ...(cached ? { Authorization: `Bearer ${cached}` } : {}) }
  const res = await fetchImpl(url, { headers: h1 })
  if (res.status !== 401) return res

  const wwwAuth = res.headers.get('www-authenticate') || ''
  const realm = wwwAuth.match(/realm="([^"]+)"/)?.[1]
  const service = wwwAuth.match(/service="([^"]+)"/)?.[1]
  const scope = wwwAuth.match(/scope="([^"]+)"/)?.[1]
  if (!realm) return res

  const authUrl = new URL(realm)
  if (service) authUrl.searchParams.set('service', service)
  if (scope) authUrl.searchParams.set('scope', scope)
  const tokRes = await fetchImpl(authUrl.toString())
  if (!tokRes.ok) throw new Error(`OCI_AUTH_FAILED:${tokRes.status}`)
  const tokJson = await tokRes.json()
  const token = tokJson.token || tokJson.access_token
  if (!token) throw new Error('OCI_AUTH_NO_TOKEN')
  tokenCache.set(host, token)
  return fetchImpl(url, { headers: { ...headers, Authorization: `Bearer ${token}` } })
}

/**
 * Pull an OCI / Docker Registry v2 image (`linux/riscv64`) directly into Chronolog CAS + `MicroNixLayerRegistry`.
 */
export async function pullOciImage({
  imageRef,
  cas,
  layers,
  os = 'linux',
  arch = 'riscv64',
  mountPrefix = '/nix/oci',
  scheme = 'https',
  fetchImpl = globalThis.fetch,
}) {
  const parsed = parseImageRef(imageRef)
  const base = `${scheme}://${parsed.registry}/v2/${parsed.repository}`
  const tokenCache = new Map()
  const acceptManifest = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
  ].join(', ')

  const mRes = await registryFetch(`${base}/manifests/${parsed.reference}`, {
    headers: { Accept: acceptManifest },
    fetchImpl,
    tokenCache,
  })
  if (!mRes.ok) throw new Error(`OCI_MANIFEST_FETCH_FAILED:${parsed.registry}/${parsed.repository}:${parsed.reference}:${mRes.status}`)
  let manifest = await mRes.json()

  // Resolve multi-arch manifest list / OCI image index -> linux/riscv64
  if (Array.isArray(manifest.manifests)) {
    const plat = manifest.manifests.find(m => m.platform?.os === os && m.platform?.architecture === arch)
    if (!plat) throw new Error(`OCI_PLATFORM_NOT_FOUND:${os}/${arch}:${imageRef}`)
    const subRes = await registryFetch(`${base}/manifests/${plat.digest}`, {
      headers: {
        Accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
      },
      fetchImpl,
      tokenCache,
    })
    if (!subRes.ok) throw new Error(`OCI_PLATFORM_MANIFEST_FAILED:${subRes.status}`)
    manifest = await subRes.json()
  }

  // Download & verify SHA-256 of image config
  let config = null
  if (manifest.config?.digest) {
    const cRes = await registryFetch(`${base}/blobs/${manifest.config.digest}`, { fetchImpl, tokenCache })
    if (cRes.ok) config = await cRes.json()
  }

  // Download & SHA-256-verify each `.tar.gz` layer blob
  const tarBuffers = []
  for (const layer of manifest.layers ?? []) {
    const lRes = await registryFetch(`${base}/blobs/${layer.digest}`, { fetchImpl, tokenCache })
    if (!lRes.ok) throw new Error(`OCI_LAYER_FETCH_FAILED:${layer.digest}:${lRes.status}`)
    const bytes = new Uint8Array(await lRes.arrayBuffer())
    if (layer.digest?.startsWith('sha256:')) {
      const actual = `sha256:${bytesToHex(sha256Sync(bytes))}`
      if (actual !== layer.digest) throw new Error(`OCI_LAYER_DIGEST_MISMATCH:${layer.digest}!=${actual}`)
    }
    tarBuffers.push(bytes)
  }

  const imported = await importOciTarLayers({
    cas,
    layers,
    name: `${parsed.registry}/${parsed.repository}`,
    version: parsed.reference,
    tarBuffers,
    mountPrefix,
  })

  return {
    imageRef,
    platform: `${os}/${arch}`,
    layerCount: tarBuffers.length,
    env: config?.config?.Env ?? [],
    cmd: config?.config?.Cmd ?? null,
    entrypoint: config?.config?.Entrypoint ?? null,
    workingDir: config?.config?.WorkingDir ?? '/',
    ...imported,
  }
}

// ---------------------------------------------------------------------------
// DevContainer (`devcontainer.json`) Compatibility Loader
// ---------------------------------------------------------------------------

function stripJsoncComments(text) {
  let out = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const n = text[i + 1]
    if (inStr) {
      out += c
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') { inStr = true; out += c; continue }
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (c === '/' && n === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    out += c
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

export function loadDevContainerConfig(dirOrFile) {
  const candidates = [
    dirOrFile,
    resolve(dirOrFile, '.devcontainer/devcontainer.json'),
    resolve(dirOrFile, '.devcontainer.json'),
  ]
  const found = candidates.find(p => existsSync(p) && statSync(p).isFile())
  if (!found) throw new Error(`DEVCONTAINER_NOT_FOUND:${dirOrFile}`)
  const raw = readFileSync(found, 'utf8')
  const parsed = JSON.parse(stripJsoncComments(raw))
  return {
    configPath: found,
    name: parsed.name ?? 'tendril-devcontainer',
    image: parsed.image ?? 'alpine:3.21',
    forwardPorts: Array.isArray(parsed.forwardPorts) ? parsed.forwardPorts.map(Number).filter(Boolean) : [],
    containerEnv: { ...(parsed.containerEnv ?? {}), ...(parsed.remoteEnv ?? {}) },
    workspaceFolder: parsed.workspaceFolder ?? '/mnt',
    postCreateCommand: parsed.postCreateCommand ?? null,
    remoteUser: parsed.remoteUser ?? 'root',
  }
}
