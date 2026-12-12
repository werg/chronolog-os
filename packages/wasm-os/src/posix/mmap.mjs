import { PAGE_SIZE, fail, hostcall, span } from './common.mjs'

export const PROT_NONE = 0, PROT_READ = 1, PROT_WRITE = 2
export const MAP_SHARED = 1, MAP_PRIVATE = 2, MAP_FIXED = 16, MAP_ANONYMOUS = 32
const aligned = n => Number.isSafeInteger(n) && n >= 0 && n % PAGE_SIZE === 0
const round = n => Math.ceil(n / PAGE_SIZE) * PAGE_SIZE

/** Reserve [base, limit) exclusively for mappings. Raw Wasm loads cannot
 * fault into JS; the ABI eagerly populates those mappings. Instrumented
 * guests call mmap_probe before access, or use the checked read/write API. */
export function createMmap({ memory, vfs, filePath, base = PAGE_SIZE, limit = memory.buffer.byteLength }) {
  const pages = new Map()
  if (!aligned(base) || !aligned(limit) || base >= limit || limit > memory.buffer.byteLength) fail('EINVAL')

  function range(addr, length, required = true) {
    if (!aligned(addr) || !Number.isSafeInteger(length) || length <= 0) fail('EINVAL')
    if (addr < base || addr + round(length) > limit) fail('ENOMEM')
    const result = []
    for (let a = addr; a < addr + length; a += PAGE_SIZE) {
      const page = pages.get(a)
      if (!page && required) fail('ENOMEM')
      if (page) result.push(page)
    }
    return result
  }
  function checkProt(prot) {
    if (!Number.isInteger(prot) || prot < 0 || prot > (PROT_READ | PROT_WRITE)) fail('EINVAL')
  }
  function* aliases(p) {
    for (const other of pages.values()) {
      if (other !== p && other.shared && other.loaded && other.path === p.path && other.offset === p.offset) yield other
    }
  }
  function populate(p) {
    if (p.loaded) return
    const data = span(memory, p.addr, PAGE_SIZE)
    data.fill(0)
    if (p.path !== null) {
      const source = p.shared && aliases(p).next().value
      if (source) {
        data.set(span(memory, source.addr, PAGE_SIZE))
        p.original = source.original
      } else {
        const bytes = vfs.read(p.path, p.offset, PAGE_SIZE)
        data.set(bytes)
        if (p.shared) p.original = bytes
      }
    }
    p.loaded = true
  }
  function sync(p) {
    if (!p.original) return
    const data = span(memory, p.addr, p.original.length)
    if (data.some((b, i) => b !== p.original[i])) {
      vfs.write(p.path, p.offset, data)
      p.original = data.slice()
      for (const other of aliases(p)) {
        const copy = span(memory, other.addr, data.length)
        // Preserve independent raw stores until the alias is itself synced.
        for (let i = 0; i < copy.length; i++) if (copy[i] === other.original[i]) copy[i] = data[i]
        other.original = p.original
      }
    }
  }
  function msync(addr, length) {
    range(addr, length).forEach(sync)
    return 0
  }
  function munmap(addr, length) {
    for (const p of range(addr, length, false)) {
      sync(p)
      span(memory, p.addr, PAGE_SIZE).fill(0)
      pages.delete(p.addr)
    }
    return 0
  }
  function mprotect(addr, length, prot) {
    checkProt(prot)
    for (const p of range(addr, length)) p.prot = prot
    return 0
  }
  function mmap({ addr = 0, length, prot, flags, path = null, offset = 0, eager = false }) {
    checkProt(prot)
    const mode = flags & (MAP_SHARED | MAP_PRIVATE)
    if (!aligned(offset) || !aligned(addr) || !Number.isSafeInteger(length) || length <= 0 ||
        flags & ~(MAP_PRIVATE | MAP_SHARED | MAP_ANONYMOUS | MAP_FIXED) || ![MAP_SHARED, MAP_PRIVATE].includes(mode)) fail('EINVAL')
    if (flags & MAP_ANONYMOUS) {
      if (mode !== MAP_PRIVATE || offset) fail('EINVAL')
      path = null
    } else if (!path || !vfs?.has(path)) fail('EBADF')
    if (flags & MAP_FIXED) munmap(addr, length)
    else if (!addr || addr < base || addr + round(length) > limit || range(addr, length, false).length) {
      let start = base
      for (let a = base; a < start + length; a += PAGE_SIZE) {
        if (a >= limit) fail('ENOMEM')
        if (pages.has(a)) start = a + PAGE_SIZE
      }
      addr = start
    }
    for (let i = 0; i < length; i += PAGE_SIZE) {
      const p = { addr: addr + i, prot, path, offset: offset + i, shared: mode === MAP_SHARED, loaded: false }
      pages.set(p.addr, p)
      if (eager) populate(p)
    }
    return addr
  }
  function probe(addr, length, write = false) {
    if (!Number.isSafeInteger(length) || length <= 0 || !Number.isSafeInteger(addr) || addr < base || addr + length > limit) fail('EFAULT')
    const start = addr - addr % PAGE_SIZE
    const touched = range(start, addr + length - start)
    if (touched.some(p => !(p.prot & (write ? PROT_WRITE : PROT_READ)))) fail('EACCES')
    touched.forEach(populate)
    return 0
  }
  return { mmap, msync, munmap, mprotect,
    read(addr, length) {
      probe(addr, length)
      return span(memory, addr, length).slice()
    },
    write(addr, bytes) {
      probe(addr, bytes.length, true)
      span(memory, addr, bytes.length).set(bytes)
      for (let at = addr; at < addr + bytes.length;) {
        const offset = at % PAGE_SIZE
        const p = pages.get(at - offset)
        const size = Math.min(PAGE_SIZE - offset, addr + bytes.length - at)
        if (p.shared) {
          for (const other of aliases(p)) span(memory, other.addr + offset, size).set(span(memory, at, size))
        }
        at += size
      }
    },
    wasi_ext: { mmap: hostcall((addr, length, prot, flags, fd, offset) => mmap({ addr, length, prot, flags,
      path: flags & MAP_ANONYMOUS ? null : filePath(fd), offset: Number(offset), eager: true })),
    mmap_probe: hostcall(probe), munmap: hostcall(munmap), mprotect: hostcall(mprotect), msync: hostcall(msync) },
  }
}
