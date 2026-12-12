import { createHash } from 'node:crypto'
import { PAGE_SIZE, fail, span } from './common.mjs'

const digest = data => createHash('sha256').update(data).digest('hex')
const leaf = bytes => ({ bytes, hash: digest(bytes) })
const branch = (left, right) => ({ left, right, hash: digest(left.hash + right.hash) })
const zero = leaf(new Uint8Array(PAGE_SIZE))

// Persistent binary trie. A write only rebuilds the path of the changed
// leaf. Neither page bytes nor internal nodes escape to a writable caller.
export class MerkleMemory {
  #tree
  #capacity
  constructor(byteLength) {
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength % PAGE_SIZE || byteLength > 2 ** 32) fail('EINVAL')
    this.byteLength = byteLength
    this.#tree = zero
    this.#capacity = 1
    while (this.#capacity * PAGE_SIZE < byteLength) {
      this.#tree = branch(this.#tree, this.#tree)
      this.#capacity *= 2
    }
  }
  clone() {
    const copy = new MerkleMemory(PAGE_SIZE)
    copy.byteLength = this.byteLength
    copy.#capacity = this.#capacity
    copy.#tree = this.#tree
    return copy
  }
  get root() { return digest(`${this.byteLength}:${this.#tree.hash}`) }
  #page(index) {
    if (!Number.isInteger(index) || index < 0 || index * PAGE_SIZE >= this.byteLength) fail('EFAULT')
    let node = this.#tree
    for (let bit = this.#capacity >> 1; bit; bit >>= 1) node = index & bit ? node.right : node.left
    return node
  }
  pageDigest(index) { return this.#page(index).hash }
  #chunks(addr, length, fn) {
    if (!Number.isSafeInteger(addr) || addr < 0 || !Number.isSafeInteger(length) || length < 0 || addr + length > this.byteLength) fail('EFAULT')
    for (let i = 0; i < length;) {
      const at = (addr + i) % PAGE_SIZE
      const size = Math.min(length - i, PAGE_SIZE - at)
      fn(Math.floor((addr + i) / PAGE_SIZE), at, i, size)
      i += size
    }
  }
  read(addr, length) {
    const out = new Uint8Array(length)
    this.#chunks(addr, length, (page, at, i, size) => out.set(this.#page(page).bytes.subarray(at, at + size), i))
    return out
  }
  write(addr, data) {
    this.#chunks(addr, data.length, (page, at, i, size) => {
      const old = this.#page(page)
      const bytes = old.bytes.slice()
      bytes.set(data.subarray(i, i + size), at)
      const next = leaf(bytes)
      if (next.hash === old.hash) return
      const replace = (node, bit) => !bit ? next : page & bit
        ? branch(node.left, replace(node.right, bit >> 1))
        : branch(replace(node.left, bit >> 1), node.right)
      this.#tree = replace(this.#tree, this.#capacity >> 1)
    })
  }
  checkpoint() {
    const pages = []
    for (let i = 0; i < this.byteLength / PAGE_SIZE; i++) {
      const page = this.#page(i)
      if (page.hash !== zero.hash) pages.push([i, Buffer.from(page.bytes).toString('base64')])
    }
    return { byteLength: this.byteLength, pages, root: this.root }
  }
  static restore({ byteLength, pages, root }) {
    const memory = new MerkleMemory(byteLength)
    for (const [i, data] of pages) memory.write(i * PAGE_SIZE, Buffer.from(data, 'base64'))
    if (memory.root !== root) fail('EFAULT')
    return memory
  }
}

// Capture numeric globals (including the C stack pointer). Asyncify programs
// must export their mutable state; immutable exports are left alone.
export function saveGlobals(exports) {
  const saved = []
  for (const [name, g] of Object.entries(exports)) {
    if (!(g instanceof WebAssembly.Global)) continue
    try { g.value = g.value } catch { continue }
    if (typeof g.value === 'bigint') saved.push([name, g.value.toString()])
    else if (typeof g.value === 'number' && Number.isFinite(g.value)) saved.push([name, Object.is(g.value, -0) ? '-0' : g.value])
    else fail('ENOTSUP')
  }
  return saved
}
export function restoreGlobals(exports, saved) {
  for (const [name, value] of saved) {
    const g = exports[name]
    g.value = typeof g.value === 'bigint' ? BigInt(value) : Number(value)
  }
}

export function startUnwind(exports, memory, at, end) {
  if (at % 4 || end <= at + 8 || end > memory.buffer.byteLength) fail('EFAULT')
  const view = new DataView(memory.buffer)
  view.setUint32(at, at + 8, true)
  view.setUint32(at + 4, end, true)
  exports.asyncify_start_unwind(at)
}

/** A branch is suspended just after stop_unwind. Materializing a standard
 * WebAssembly.Memory is linear, but splitting the checkpoint is O(1). */
export function createAsyncifyFork({ bytes, entry = '_start', imports = () => ({}), stackStart, stackEnd, firstPid = 1 }) {
  const module = new WebAssembly.Module(bytes)
  const program = digest(bytes)
  let nextPid = firstPid
  function run(frame = null) {
    const pid = frame?.pid ?? nextPid++
    let exports, memory, unwinding = false, rewinding = frame !== null
    const host = imports(pid)
    const instance = new WebAssembly.Instance(module, { ...host, wasi_ext: { ...host.wasi_ext, fork() {
      if (rewinding) {
        exports.asyncify_stop_rewind()
        rewinding = false
        return frame.result
      }
      unwinding = true
      startUnwind(exports, memory, stackStart, stackEnd)
      return 0
    } } })
    exports = instance.exports
    memory = exports.memory ?? host.env?.memory
    if (frame) {
      const extra = (frame.memory.byteLength - memory.buffer.byteLength) / 65536
      if (extra) memory.grow(extra)
      span(memory, 0, frame.memory.byteLength).set(frame.memory.read(0, frame.memory.byteLength))
      restoreGlobals(exports, frame.globals)
      exports.asyncify_start_rewind(stackStart)
    }
    const value = exports[entry]()
    if (rewinding) fail('ENOEXEC')
    if (unwinding) exports.asyncify_stop_unwind()
    const image = frame?.memory.byteLength === memory.buffer.byteLength ? frame.memory.clone() : new MerkleMemory(memory.buffer.byteLength)
    image.write(0, new Uint8Array(memory.buffer))
    if (!unwinding) return { pid, value, memory: image }
    const globals = saveGlobals(exports)
    const childPid = nextPid++
    return { parent: { pid, globals, memory: image, result: childPid },
      child: { pid: childPid, globals, memory: image.clone(), result: 0 } }
  }
  function checkpoint({ pid, globals, result, memory }) {
    const state = { program, entry, stackStart, stackEnd, nextPid, pid, globals, result, memory: memory.checkpoint() }
    return { state, root: digest(JSON.stringify(state)) }
  }
  function restore({ state, root }) {
    if (digest(JSON.stringify(state)) !== root || program !== state.program || entry !== state.entry ||
        stackStart !== state.stackStart || stackEnd !== state.stackEnd) fail('EFAULT')
    const memory = MerkleMemory.restore(state.memory)
    nextPid = Math.max(nextPid, state.nextPid)
    return { pid: state.pid, result: state.result, globals: state.globals, memory }
  }
  return { run, checkpoint, restore }
}
