import { casRef, computeCasHash, parseCasRef } from '@chronolog/peer-session/kernel'
import { PAGE_SIZE, fail } from './common.mjs'

// Hydrate outside a Wasm turn. Inside, page reads and writes are synchronous,
// deterministic and independent of the underlying CAS cache's hit rate.
export function createPageVfs(files = {}) {
  const entries = new Map()
  const blobs = new Map()
  const reads = [], writes = []

  function stat(path) {
    return entries.get(path) ?? fail('ENOENT')
  }

  function store(bytes) {
    const hash = computeCasHash(bytes, [])
    blobs.set(hash, Uint8Array.from(bytes))
    return hash
  }

  function put(path, bytes) {
    const pages = []
    for (let i = 0; i < bytes.length; i += PAGE_SIZE) pages.push(store(bytes.subarray(i, i + PAGE_SIZE)))
    entries.set(path, { size: bytes.length, pages })
  }
  for (const [path, bytes] of Object.entries(files)) put(path, bytes)

  function read(path, offset = 0, length = stat(path).size) {
    const { size, pages } = stat(path)
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) fail('EINVAL')
    const bytes = new Uint8Array(Math.max(0, Math.min(size - offset, length)))
    for (let i = 0; i < bytes.length;) {
      const page = Math.floor((offset + i) / PAGE_SIZE)
      const at = (offset + i) % PAGE_SIZE
      const slice = blobs.get(pages[page]).subarray(at, at + bytes.length - i)
      reads.push({ path, page, hash: pages[page] })
      bytes.set(slice, i)
      i += slice.length
    }
    return bytes
  }

  function write(path, offset, bytes) {
    const file = stat(path)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size) fail('EINVAL')
    for (let i = 0; i < bytes.length;) {
      const page = Math.floor((offset + i) / PAGE_SIZE)
      const at = (offset + i) % PAGE_SIZE
      const slice = bytes.subarray(i, i + PAGE_SIZE - at)
      const old = blobs.get(file.pages[page])
      const data = new Uint8Array(Math.max(old?.length ?? 0, at + slice.length))
      if (old) data.set(old)
      data.set(slice, at)
      const hash = store(data)
      file.pages[page] = hash
      writes.push({ path, page, hash })
      i += slice.length
    }
    file.size = Math.max(file.size, offset + bytes.length)
    return bytes.length
  }

  function manifest() {
    const tree = [...entries.keys()].sort().map(path => [path, stat(path)])
    const links = [...new Set(tree.flatMap(([, file]) => file.pages))].sort()
    return { bytes: Buffer.from(JSON.stringify(tree)), links }
  }

  async function flush(cas) {
    const { bytes, links } = manifest()
    for (const hash of links) await cas.put(blobs.get(hash), [], 'public')
    return casRef(await cas.put(bytes, links, 'public'))
  }

  async function hydrate(cas, ref) {
    const node = await cas.get(parseCasRef(ref))
    if (!node || casRef(computeCasHash(node.bytes, node.links)) !== ref) fail('ENOENT')
    for (const hash of node.links) {
      const page = await cas.get(hash)
      if (!page || store(page.bytes) !== hash) fail('EFAULT')
    }
    const tree = JSON.parse(new TextDecoder().decode(node.bytes))
    for (const [path, file] of tree) {
      if (!Number.isSafeInteger(file.size) || file.size < 0 || !Array.isArray(file.pages) ||
          file.pages.length !== Math.ceil(file.size / PAGE_SIZE) || file.pages.some((hash, i) =>
            blobs.get(hash)?.length !== Math.min(PAGE_SIZE, file.size - i * PAGE_SIZE))) fail('EINVAL')
      entries.set(path, file)
    }
  }

  return { read, write, put, flush, hydrate, reads, writes, has: path => entries.has(path),
    size: path => stat(path).size, root() {
      const { bytes, links } = manifest()
      return casRef(computeCasHash(bytes, links))
    } }
}
