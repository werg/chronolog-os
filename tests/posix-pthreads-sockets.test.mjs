import test from 'node:test'
import assert from 'node:assert/strict'
import binaryen from 'binaryen'
import { createPthreads, createPosixRuntime, createLoopbackSockets, ERRNO,
  AF_UNIX, AF_INET, SOCK_STREAM, SOCK_DGRAM, POLLIN, POLLOUT, POLLHUP, POLLERR, SHUT_WR,
} from '../packages/wasm-os/src/posix.mjs'

function program(body) {
  const calls = { fuel: 0, sched_yield: 0, pthread_create: 4, pthread_join: 2, pthread_exit: 1,
    pthread_mutex_init: 1, pthread_mutex_trylock: 1, pthread_mutex_lock: 1, pthread_mutex_unlock: 1,
    pthread_cond_init: 1, pthread_cond_signal: 1, pthread_cond_wait: 2, pthread_cond_broadcast: 1,
    blocking_read: 3, blocking_write: 3 }
  const mod = binaryen.parseText(`(module
    ${Object.entries(calls).map(([name, count]) => `(import "wasi_ext" "${name}" (func $${name} (param ${'i32 '.repeat(count)}) (result i32)))`).join('\n')}
    (memory (export "memory") 4)
    (global $sp (export "__stack_pointer") (mut i32) (i32.const 0))
    (func (export "thread_start") (param $id i32) (param $arg i32) (result i32) (local $i i32) ${body}))`)
  const prior = binaryen.getPassArgument('asyncify-imports')
  try {
    mod.setFeatures(binaryen.Features.All)
    binaryen.setPassArgument('asyncify-imports', Object.keys(calls).map(k => 'wasi_ext.' + k).join(','))
    mod.runPasses(['asyncify'])
    return mod.emitBinary()
  } finally {
    binaryen.setPassArgument('asyncify-imports', prior)
    mod.dispose()
  }
}
function finish(runtime) {
  let turns = 0
  while (runtime.step()) assert.ok(++turns < 100)
  return runtime.checkpoint()
}

test('fuel quanta replay identical Asyncify stacks, memory and exact charge after a cold cut', () => {
  const bytes = program(`
    (i32.store (i32.mul (local.get $id) (i32.const 4)) (global.get $sp))
    (loop $next
      (i32.store (i32.const 0) (i32.add (i32.mul (i32.load (i32.const 0)) (i32.const 10)) (local.get $id)))
      (drop (call $fuel))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $next (i32.lt_u (local.get $i) (i32.const 4))))
    (local.get $i)`)
  function start() {
    const r = createPthreads({ bytes, fuelQuantum: 2 })
    r.pthread_create(1)
    r.pthread_create(2)
    return r
  }
  const r = start()
  r.step()
  r.step()
  const checkpoint = JSON.parse(JSON.stringify(r.checkpoint()))
  const retained = finish(r)
  assert.equal(retained.state.fuel, 8, 'one charge per actual poll')
  assert.deepEqual(retained.state.trace.map(t => [t.id, t.fuel]), [[1, 2], [2, 2], [1, 2], [2, 2], [1, 0], [2, 0]])
  assert.deepEqual([...new Int32Array(r.memory.buffer, 0, 3)], [11221122, 98304, 139264])
  assert.deepEqual(finish(start()), retained)
  assert.deepEqual(finish(createPthreads({ bytes, fuelQuantum: 2, checkpoint })), retained)
  assert.throws(() => createPthreads({ bytes, fuelQuantum: 3, checkpoint }), /ENOEXEC/)
  assert.throws(() => createPthreads({ bytes, fuelQuantum: 0 }), /EINVAL/)
})

test('guest pthread_create, condition reacquisition, trylock, join, yield and exit are FIFO', () => {
  const bytes = program(`
    (if (i32.eqz (local.get $id)) (then
      (drop (call $pthread_mutex_init (i32.const 1)))
      (drop (call $pthread_cond_init (i32.const 2)))
      (drop (call $pthread_mutex_lock (i32.const 1)))
      (drop (call $pthread_create (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 42)))
      (drop (call $sched_yield))
      (drop (call $pthread_cond_wait (i32.const 2) (i32.const 1)))
      (i32.store (i32.const 4) (call $pthread_mutex_unlock (i32.const 1)))
      (drop (call $pthread_join (i32.load (i32.const 0)) (i32.const 8)))
      (return (i32.load (i32.const 8)))))
    (i32.store (i32.const 12) (call $pthread_mutex_trylock (i32.const 1)))
    (drop (call $pthread_mutex_lock (i32.const 1)))
    (drop (call $pthread_cond_signal (i32.const 2)))
    (drop (call $pthread_mutex_unlock (i32.const 1)))
    (drop (call $sched_yield))
    (drop (call $pthread_exit (local.get $arg)))
    (i32.const 99)`)
  const r = createPthreads({ bytes })
  r.pthread_create(0)
  r.step(); r.step(); r.step()
  const cold = createPthreads({ bytes, checkpoint: r.checkpoint() })
  const retained = finish(r)
  assert.deepEqual(finish(cold), retained)
  assert.deepEqual(retained.state.threads.map(t => t.value), [42, 42])
  assert.deepEqual(retained.state.trace.map(t => t.reason), ['yield', 'mutex', 'condition', 'yield', 'join', 'exit', 'exit'])
  assert.deepEqual([...new Int32Array(r.memory.buffer, 0, 4)], [2, 0, 42, -ERRNO.EBUSY])
})

test('broadcast reacquires the lock in wait order and a stranded condition deadlocks', () => {
  const bytes = program(`
    (if (i32.eqz (local.get $id)) (then
      (drop (call $pthread_cond_init (i32.const 1)))
      (drop (call $pthread_mutex_init (i32.const 2)))))
    (drop (call $pthread_mutex_lock (i32.const 2)))
    (if (i32.eq (local.get $id) (i32.const 2))
      (then (drop (call $pthread_cond_broadcast (i32.const 1))))
      (else (drop (call $pthread_cond_wait (i32.const 1) (i32.const 2)))))
    (call $pthread_mutex_unlock (i32.const 2))`)
  const r = createPthreads({ bytes })
  r.pthread_create(0)
  r.step()
  assert.throws(() => r.step(), /EDEADLK/)
  r.pthread_create(1)
  r.pthread_create(2)
  const result = finish(r)
  assert.deepEqual(result.state.trace.map(t => t.id), [1, 2, 3, 1, 2])
  assert.deepEqual(result.state.threads.map(t => t.value), [0, 0, 0])
})

test('blocking pipe and socket I/O release the CPU and resume without double charging', () => {
  const bytes = program(`
    (if (i32.eqz (local.get $id)) (then
      (drop (call $blocking_read (local.get $arg) (i32.const 4) (i32.const 1)))
      (return (i32.load8_u (i32.const 4)))))
    (i32.store8 (i32.const 0) (i32.const 91))
    (call $blocking_write (local.get $arg) (i32.const 0) (i32.const 1))`)
  const runtime = createPosixRuntime()
  function run(read, write, options = {}) {
    const r = runtime.pthreads({ bytes, ...options })
    r.pthread_create(0, read)
    r.step()
    assert.throws(() => r.step(), /EAGAIN/)
    r.pthread_create(1, write)
    const { state } = finish(r)
    assert.deepEqual(state.threads.map(t => t.value), [91, 1])
    assert.equal(state.fuel, 2)
  }
  run(...runtime.process.pipe())
  const s = runtime.sockets
  const server = s.socket(AF_UNIX, SOCK_STREAM), client = s.socket(AF_UNIX, SOCK_STREAM)
  s.bind(server, '/io')
  s.listen(server)
  s.connect(client, '/io')
  run(s.accept(server), client, { io: s })
})

test('UNIX and IPv4 streams honor backlog, poll, half-close, EOF and EPIPE', () => {
  function run(domain) {
    const s = createLoopbackSockets({ capacity: 4 })
    const sock = () => s.socket(domain, SOCK_STREAM)
    const server = sock(), client = sock(), other = sock()
    const addr = s.bind(server, domain === AF_INET ? { host: 'localhost', port: 0 } : '/run/lsp')
    s.listen(server, 1)
    assert.throws(() => s.accept(server), /EAGAIN/)
    s.connect(client, addr)
    assert.throws(() => s.connect(other, addr), /EAGAIN/)
    assert.equal(s.poll(server), POLLIN)
    const peer = s.accept(server)
    assert.equal(s.poll(server), 0)
    assert.equal(s.poll(peer), POLLOUT)
    assert.throws(() => s.recv(peer, 1), /EAGAIN/)
    assert.equal(s.send(client, Buffer.from('hello')), 4)
    assert.equal(s.poll(client), 0)
    assert.equal(s.poll(peer), POLLIN | POLLOUT)
    assert.equal(Buffer.from(s.recv(peer, 2)).toString(), 'he')
    s.shutdown(client, SHUT_WR)
    assert.equal(s.poll(peer), POLLIN | POLLOUT | POLLHUP)
    assert.equal(Buffer.from(s.recv(peer, 4)).toString(), 'll')
    assert.equal(s.recv(peer, 4).length, 0)
    s.send(peer, Buffer.from('ok'))
    assert.equal(Buffer.from(s.recv(client, 4)).toString(), 'ok')
    s.close(client)
    assert.ok(s.poll(peer) & POLLERR)
    assert.throws(() => s.send(peer, Buffer.of(1)), /EPIPE/)
    s.close(peer)
    s.close(server)
    assert.throws(() => s.connect(other, addr), /ECONNREFUSED/)
    return { addr, server, client, peer }
  }
  for (const domain of [AF_UNIX, AF_INET]) assert.deepEqual(run(domain), run(domain))
})

test('loopback datagrams preserve packet boundaries and deny external addresses', () => {
  const s = createLoopbackSockets({ capacity: 5 })
  const server = s.socket(AF_INET, SOCK_DGRAM), client = s.socket(AF_INET, SOCK_DGRAM)
  const external = { host: '192.0.2.1', port: 1234 }
  assert.throws(() => s.bind(server, external), /EACCES/, 'external bind denied')
  assert.throws(() => s.connect(client, external), /EACCES/)
  assert.throws(() => s.send(client, Buffer.of(1), external), /EACCES/)
  const addr = s.bind(server, { host: '127.0.0.1', port: 0 })
  assert.equal(addr.port, 49152)
  s.connect(client, addr)
  assert.equal(s.getsockname(client).port, 49153)
  s.send(client, Buffer.from('abc'))
  s.send(client, Buffer.from('de'))
  assert.throws(() => s.send(client, Buffer.of(1)), /EAGAIN/)
  const { from, data } = s.recvfrom(server, 1)
  assert.equal(Buffer.from(data).toString(), 'a')
  assert.equal(Buffer.from(s.recv(server, 5)).toString(), 'de')
  assert.throws(() => s.recv(server, 1), /EAGAIN/)
  s.send(server, Buffer.of(9), from)
  assert.equal(s.recv(client, 1)[0], 9)
  s.close(server)
  assert.equal(s.poll(client), POLLERR)
})
