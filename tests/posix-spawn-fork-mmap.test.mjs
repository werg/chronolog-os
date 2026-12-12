import test from 'node:test'
import assert from 'node:assert/strict'
import binaryen from 'binaryen'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/records'
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { bindProcTree } from '../packages/wasm-os/src/proc-tree.mjs'
import {
  createPageVfs, createProcessExt, createAsyncifyFork, createPosixRuntime, MerkleMemory, createMmap, ERRNO,
  POSIX_SPAWN_ADDCLOSE, POSIX_SPAWN_ADDOPEN, POSIX_SPAWN_ADDDUP2, WNOHANG, WIFEXITED, WEXITSTATUS, WIFSIGNALED,
  MAP_PRIVATE, MAP_SHARED, MAP_FIXED, MAP_ANONYMOUS, PROT_READ, PROT_WRITE, PROT_NONE,
} from '../packages/wasm-os/src/posix.mjs'

function compile(wat, asyncify = false) {
  const mod = binaryen.parseText(wat)
  const prior = binaryen.getPassArgument('asyncify-imports')
  try {
    if (asyncify) {
      mod.setFeatures(binaryen.Features.All)
      binaryen.setPassArgument('asyncify-imports', 'wasi_ext.fork')
      mod.runPasses(['asyncify'])
    }
    return mod.emitBinary()
  } finally {
    binaryen.setPassArgument('asyncify-imports', prior)
    mod.dispose()
  }
}
const write = '(import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))'
const child = compile(`(module ${write}
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1) (data (i32.const 16) "child!")
  (func (export "_start")
    (i32.store (i32.const 0) (i32.const 16)) (i32.store (i32.const 4) (i32.const 6))
    (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))
    (call $exit (i32.const 7))))`)

test('real wasi_ext parent redirects a WASI child through a pipe and reaps once', () => {
  const parent = compile(`(module ${write}
    (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
    (import "wasi_ext" "pipe" (func $pipe (param i32) (result i32)))
    (import "wasi_ext" "dup2" (func $dup (param i32 i32) (result i32)))
    (import "wasi_ext" "close_fd" (func $close (param i32) (result i32)))
    (import "wasi_ext" "posix_spawn" (func $spawn (param i32 i32 i32 i32) (result i32)))
    (import "wasi_ext" "waitpid" (func $wait (param i32 i32 i32) (result i32)))
    (memory (export "memory") 1) (data (i32.const 64) "/child")
    (func (export "_start") (result i32) (local $pid i32)
      (drop (call $pipe (i32.const 0)))
      (drop (call $dup (i32.load (i32.const 0)) (i32.const 0)))
      (i32.store (i32.const 16) (i32.const ${POSIX_SPAWN_ADDDUP2}))
      (i32.store (i32.const 20) (i32.load (i32.const 4))) (i32.store (i32.const 24) (i32.const 1))
      (local.set $pid (call $spawn (i32.const 64) (i32.const 6) (i32.const 16) (i32.const 1)))
      (drop (call $close (i32.load (i32.const 4))))
      (drop (call $wait (local.get $pid) (i32.const 32) (i32.const 0)))
      (i32.store (i32.const 40) (i32.const 80)) (i32.store (i32.const 44) (i32.const 6))
      (drop (call $read (i32.const 0) (i32.const 40) (i32.const 1) (i32.const 48)))
      (drop (call $write (i32.const 1) (i32.const 40) (i32.const 1) (i32.const 48)))
      (i32.load (i32.const 32))))`)
  function run() {
    const vfs = createPageVfs({ '/child': child })
    const proc = createProcessExt({ vfs })
    const status = proc.execute(parent)
    assert.ok(WIFEXITED(status))
    assert.equal(WEXITSTATUS(status), 7)
    assert.equal(proc.stdout.toString(), 'child!')
    assert.equal(proc.read(0, 1).length, 0)
    assert.throws(() => proc.waitpid(2), /ECHILD/)
    return { status, stdout: proc.stdout, reads: vfs.reads, writes: vfs.writes, root: vfs.root() }
  }
  assert.deepEqual(run(), run())
})

test('spawn actions, signal status, nonblocking wait and pipe endpoint lifetimes', () => {
  const trap = compile('(module (func (export "_start") unreachable))')
  const vfs = createPageVfs({ child, trap, out: Buffer.alloc(0) })
  const p = createProcessExt({ vfs, pipeCapacity: 3, memory: new WebAssembly.Memory({ initial: 1 }) })
  assert.equal(p.wasi_ext.pipe(65534), -ERRNO.EFAULT)
  const [r, w] = p.pipe()
  assert.deepEqual([r, w], [3, 4])
  assert.throws(() => p.read(r, 1), /EAGAIN/)
  assert.throws(() => p.posix_spawn('child', [{ op: POSIX_SPAWN_ADDCLOSE, fd: 90 }]), /EBADF/)
  const pid = p.posix_spawn('child', [{ op: POSIX_SPAWN_ADDCLOSE, fd: r }, { op: POSIX_SPAWN_ADDOPEN, fd: 1, path: 'out' }])
  assert.equal(pid, 2)
  assert.deepEqual(p.waitpid(pid, WNOHANG), { pid: 0, status: null })
  p.step(pid)
  assert.equal(p.waitpid(-1, WNOHANG).status, 7 << 8)
  assert.equal(Buffer.from(vfs.read('out')).toString(), 'child!')
  assert.ok(WIFSIGNALED(p.waitpid(p.posix_spawn('trap')).status))
  assert.equal(p.write(w, Buffer.from('abcd')), 3)
  assert.throws(() => p.write(w, Buffer.of(1)), /EAGAIN/)
  assert.deepEqual([...p.read(r, 2)], [97, 98])
  p.write(w, Buffer.from('de'))
  assert.deepEqual([...p.read(r, 3)], [99, 100, 101])
  p.dup2(r, 8)
  p.close_fd(r)
  p.write(w, Buffer.of(1))
  p.close_fd(8)
  assert.throws(() => p.write(w, Buffer.of(1)), /EPIPE/, 'last reader must close')
})

test('signed proc-tree child advances only at an explicit scheduler boundary', async t => {
  const identity = createLogIdentity({ accountId: 'posix' })
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const genesis = await createLog(host, { creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['procs'], order: 'arrival' }] })
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(),
    syncIntervalMs: 0, derive: { policy: { mode: 'execute' }, attest: true } })
  t.after(() => app.close())
  await app.sync()
  const { programs } = await bindProcTree(app, { programs: [{ name: 'child', wasmBytes: child }] })
  const p = createProcessExt({ procTree: { app, programs }, pipeCapacity: 3 })
  const [r, w] = p.pipe()
  const pid = p.posix_spawn('child', [{ op: POSIX_SPAWN_ADDDUP2, fd: w, to: 1 }])
  p.close_fd(w)
  assert.throws(() => p.waitpid(pid), /EAGAIN/)
  await assert.rejects(p.stepProcTree(pid), /EAGAIN/)
  assert.equal(Buffer.from(p.read(r, 3)).toString(), 'chi')
  const proc = await p.stepProcTree(pid)
  assert.equal(proc.status, 'exited')
  assert.equal(Buffer.from(p.read(r, 3)).toString(), 'ld!')
  assert.equal(p.read(r, 1).length, 0)
  assert.equal(WEXITSTATUS(p.waitpid(pid).status), 7)
})

test('Asyncify rewinds both branches from the same fork, including locals, globals and CoW pages', () => {
  const bytes = compile(`(module
    (import "wasi_ext" "fork" (func $fork (result i32)))
    (memory (export "memory") 1)
    (global $n (export "n") (mut i32) (i32.const 0))
    (func $inner (result i32) (local $x i32) (local $pid i32)
      (global.set $n (i32.add (global.get $n) (i32.const 1)))
      (local.set $x (i32.const 11)) (local.set $pid (call $fork))
      (i32.store (i32.const 128) (i32.add (global.get $n) (local.get $x)))
      (local.get $pid))
    (func (export "_start") (result i32) (call $inner)))`, true)
  const options = { bytes, stackStart: 32768, stackEnd: 65536 }
  const runtime = createPosixRuntime().fork(options)
  const { parent, child } = runtime.run()
  assert.equal(child.memory.root, parent.memory.root)
  child.memory.write(4095, Uint8Array.of(42, 43))
  assert.deepEqual([...parent.memory.read(4095, 2)], [0, 0], 'parent page isolation')
  assert.equal(parent.memory.pageDigest(2), child.memory.pageDigest(2))
  assert.notEqual(parent.memory.pageDigest(1), child.memory.pageDigest(1))
  const cut = JSON.parse(JSON.stringify(runtime.checkpoint(child)))
  const cold = createAsyncifyFork(options)
  const restored = cold.restore(cut)
  assert.equal(cold.checkpoint(restored).root, cut.root)
  const a = runtime.run(parent), b = runtime.run(child), c = cold.run(restored)
  assert.equal(a.value, child.pid)
  assert.equal(b.value, 0, 'child return from fork')
  assert.equal(b.memory.read(128, 1)[0], 12)
  assert.deepEqual([c.value, c.memory.root], [b.value, b.memory.root])
  assert.deepEqual([...a.memory.read(4095, 2)], [0, 0])
  cut.state.result++
  assert.throws(() => cold.restore(cut), /EFAULT/)
  assert.throws(() => MerkleMemory.restore({ ...a.memory.checkpoint(), root: 'wrong' }), /EFAULT/)
})

test('mmap faults before mutation, lazily pages private data and commits only dirty shared pages to CAS', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const vfs = createPageVfs({ file: Buffer.alloc(8192, 1) })
  const original = await vfs.flush(cas)
  const memory = new WebAssembly.Memory({ initial: 1 })
  const map = createMmap({ memory, vfs, filePath: () => 'file' })
  const prot = PROT_READ | PROT_WRITE
  const priv = map.mmap({ length: 8192, path: 'file', flags: MAP_PRIVATE, prot })
  assert.equal(vfs.reads.length, 0)
  map.write(priv + 4096, Buffer.of(9))
  assert.deepEqual(vfs.reads.map(r => r.page), [1])
  map.msync(priv, 8192)
  assert.equal(vfs.root(), original)
  map.mprotect(priv + 4096, 4096, PROT_READ)
  assert.throws(() => map.write(priv + 4095, Buffer.of(2, 3)), /EACCES/, 'cross-page protection')
  assert.deepEqual([...map.read(priv + 4095, 2)], [1, 9])
  map.mprotect(priv, 1, PROT_NONE)
  assert.throws(() => map.read(priv, 1), /EACCES/)
  const anon = map.mmap({ addr: priv, length: 10, flags: MAP_PRIVATE | MAP_ANONYMOUS, prot })
  assert.equal(anon, priv + 8192)
  assert.equal(map.read(anon, 1)[0], 0)
  assert.equal(map.wasi_ext.mmap(priv, 8192, prot, MAP_FIXED | MAP_SHARED, 5, 0), priv)
  assert.equal(new Uint8Array(memory.buffer)[priv + 4096], 1)
  new Uint8Array(memory.buffer)[priv + 4096] = 3
  assert.equal(vfs.root(), original)
  map.msync(priv, 8192)
  map.msync(priv, 8192)
  assert.deepEqual(vfs.writes.map(w => w.page), [1])
  const ref = await vfs.flush(cas)
  assert.equal(vfs.root(), ref)
  const cold = createPageVfs()
  await cold.hydrate(cas, ref)
  assert.equal(cold.root(), ref)
  assert.deepEqual(cold.read('file'), vfs.read('file'))
  assert.equal(cold.read('file', 4096, 1)[0], 3)
  assert.equal(map.wasi_ext.munmap(priv + 1, 1), -ERRNO.EINVAL)
  assert.equal(map.wasi_ext.mmap(0, 4096, prot, MAP_PRIVATE, 5, 1), -ERRNO.EINVAL)
  map.munmap(priv, 8192)
  assert.throws(() => map.read(priv, 1), /ENOMEM/)
})


test('shared aliases see managed writes before sync, while private pages stay isolated', () => {
  const vfs = createPageVfs({ f: Buffer.of(1, 2, 3) })
  const memory = new WebAssembly.Memory({ initial: 1 })
  const map = createMmap({ memory, vfs })
  const shared = { length: 3, path: 'f', flags: MAP_SHARED, prot: PROT_READ | PROT_WRITE }
  const a = map.mmap(shared), b = map.mmap(shared), priv = map.mmap({ ...shared, flags: MAP_PRIVATE })
  map.write(a, Buffer.of(8))
  assert.equal(map.read(b, 1)[0], 8)
  map.write(b + 1, Buffer.of(9))
  assert.deepEqual([...map.read(a, 3)], [8, 9, 3])
  assert.deepEqual([...map.read(priv, 3)], [1, 2, 3])
  assert.deepEqual([...vfs.read('f')], [1, 2, 3])
  map.msync(b, 3)
  map.msync(a, 3)
  assert.equal(vfs.writes.length, 1)
  assert.deepEqual([...vfs.read('f')], [8, 9, 3])
  assert.deepEqual([...map.read(priv, 3)], [1, 2, 3])
})
