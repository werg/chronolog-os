import { createHash } from 'node:crypto'
import { ERRNO, fail, hostcall, span } from './common.mjs'
import { restoreGlobals, saveGlobals, startUnwind } from './fork-asyncify.mjs'

/** One instrumented module, one ordinary linear memory. Compile every
 * wasi_ext import below as an Asyncify suspension point. The guest dispatches
 * thread_start(routine, arg), calling fuel() once per metered unit. */
export function createPthreads({ bytes, imports = {}, entry = 'thread_start', fuelQuantum = 100,
  stackBase = 65536, stackSize = 32768, unwindSize = 8192, io, checkpoint }) {
  if (![fuelQuantum, stackBase, stackSize, unwindSize].every(Number.isSafeInteger) || fuelQuantum < 1 ||
      stackBase < 0 || stackSize < 16 || unwindSize < 16 || [stackBase, stackSize, unwindSize].some(n => n % 16)) fail('EINVAL')
  const program = createHash('sha256').update(bytes).update(JSON.stringify([entry, fuelQuantum, stackBase, stackSize, unwindSize])).digest('hex')
  const state = checkpoint ? structuredClone(checkpoint.state)
    : { threads: [], ready: [], mutexes: {}, conditions: {}, fuel: 0, trace: [] }
  let current, rewinding, suspended, debit
  const thread = tid => state.threads[tid - 1]
  function ready(t, result = 0) {
    t.pending = null
    t.result = result
    state.ready.push(t.id)
  }
  function pthread_create(routine, arg = 0) {
    const id = state.threads.length + 1
    const stack = stackBase + (id - 1) * (stackSize + unwindSize)
    const unwind = stack + stackSize
    if (unwind + unwindSize > memory.buffer.byteLength) fail('EAGAIN')
    const t = { id, routine, arg, sp: unwind, unwind, started: false, exited: false, joined: false, joiner: null }
    state.threads.push(t)
    ready(t)
    return id
  }
  function joinResult(target, ptr) {
    if (ptr) new DataView(memory.buffer).setInt32(ptr, target.value, true)
    target.joined = true
    return 0
  }
  function exit(t, value) {
    t.exited = true
    t.value = value
    if (t.joiner) {
      const waiter = thread(t.joiner)
      ready(waiter, joinResult(t, waiter.pending.ptr))
    }
  }
  function mutex(id) { return state.mutexes[id] ?? fail('EINVAL') }
  function condition(id) { return state.conditions[id] ?? fail('EINVAL') }
  function acquire(t, id) {
    const m = mutex(id)
    if (m.owner === t.id) fail('EDEADLK')
    if (m.owner) {
      m.queue.push(t.id)
      t.pending = { kind: 'mutex', id }
    } else m.owner = t.id
    return 0
  }
  function release(id) {
    const m = mutex(id)
    if (m.owner !== current.id) fail('EPERM')
    m.owner = m.queue.shift() ?? 0
    if (m.owner) ready(thread(m.owner))
    return 0
  }
  function notify(id, all) {
    const queue = condition(id)
    while (queue.length) {
      const t = thread(queue.shift())
      const lock = t.pending.lock
      t.pending = null
      acquire(t, lock)
      if (!t.pending) ready(t)
      if (!all) break
    }
    return 0
  }
  function transfer(t, op) {
    const { fd, ptr, length, write } = op
    const data = span(memory, ptr, length)
    try {
      if (write) return io.write(fd, data)
      const bytes = io.read(fd, length)
      data.set(bytes)
      return bytes.length
    } catch (error) {
      if (error.code !== 'EAGAIN') throw error
      t.pending = op
      return 0
    }
  }
  const operations = {
    fuel: () => 0, sched_yield: () => 0,
    pthread_create(ptr, attr, routine, arg) {
      if (attr) fail('ENOTSUP')
      span(memory, ptr, 4)
      new DataView(memory.buffer).setUint32(ptr, pthread_create(routine, arg), true)
      return 0
    },
    pthread_exit(value) { exit(current, value); return 0 },
    pthread_join(id, ptr) {
      const t = thread(id) ?? fail('ESRCH')
      if (t === current) fail('EDEADLK')
      if (t.joiner || t.joined) fail('EINVAL')
      if (ptr) span(memory, ptr, 4)
      if (t.exited) return joinResult(t, ptr)
      t.joiner = current.id
      current.pending = { kind: 'join', id, ptr }
      return 0
    },
    pthread_mutex_init(id) {
      if (state.mutexes[id]?.owner) fail('EBUSY')
      state.mutexes[id] = { owner: 0, queue: [] }
      return 0
    },
    pthread_mutex_lock: id => acquire(current, id),
    pthread_mutex_trylock(id) {
      if (mutex(id).owner) fail('EBUSY')
      return acquire(current, id)
    },
    pthread_mutex_unlock: release,
    pthread_cond_init(id) {
      if (state.conditions[id]?.length) fail('EBUSY')
      state.conditions[id] = []
      return 0
    },
    pthread_cond_wait(id, lock) {
      const queue = condition(id)
      release(lock)
      current.pending = { kind: 'condition', id, lock }
      queue.push(current.id)
      return 0
    },
    pthread_cond_signal: id => notify(id, false),
    pthread_cond_broadcast: id => notify(id, true),
    blocking_read: (fd, ptr, length) => transfer(current, { kind: 'io', fd, ptr, length, write: false }),
    blocking_write: (fd, ptr, length) => transfer(current, { kind: 'io', fd, ptr, length, write: true }),
  }
  function wrap(name, op) {
    const invoke = hostcall(op)
    return (...args) => {
      if (rewinding) {
        exports.asyncify_stop_rewind()
        rewinding = false
        return current.result
      }
      const result = invoke(...args)
      state.fuel++
      debit++
      if (current.pending || current.exited || debit === fuelQuantum || name === 'sched_yield') {
        suspended = true
        current.result = result
        startUnwind(exports, memory, current.unwind, current.unwind + unwindSize)
      }
      return result
    }
  }
  const wasi_ext = Object.fromEntries(Object.entries(operations).map(([name, fn]) => [name, wrap(name, fn)]))
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    ...imports, wasi_ext: { ...imports.wasi_ext, ...wasi_ext },
  })
  const memory = exports.memory ?? imports.env?.memory
  const sp = exports.__stack_pointer ?? imports.env?.__stack_pointer
  if (checkpoint) {
    if (checkpoint.program !== program) fail('ENOEXEC')
    const data = Buffer.from(checkpoint.memory, 'base64')
    if (data.length !== memory.buffer.byteLength) memory.grow((data.length - memory.buffer.byteLength) / 65536)
    new Uint8Array(memory.buffer).set(data)
    restoreGlobals(exports, checkpoint.globals)
  }
  function step() {
    let waiting = false
    for (const t of state.threads) {
      if (t.pending?.kind !== 'io') continue
      const op = t.pending
      t.pending = null
      const result = hostcall(transfer)(t, op)
      if (!t.pending) ready(t, result)
      else waiting = true
    }
    if (!state.ready.length) {
      if (waiting) fail('EAGAIN')
      if (state.threads.some(t => !t.exited)) fail('EDEADLK')
      return false
    }
    current = thread(state.ready.shift())
    debit = 0
    suspended = false
    rewinding = current.started
    if (sp) sp.value = current.sp
    if (rewinding) exports.asyncify_start_rewind(current.unwind)
    current.started = true
    const value = exports[entry](current.routine, current.arg)
    if (rewinding) fail('ENOEXEC')
    if (suspended) {
      exports.asyncify_stop_unwind()
      if (sp) current.sp = sp.value
      if (!current.pending && !current.exited) ready(current, current.result)
    } else exit(current, value ?? 0)
    state.trace.push({ id: current.id, fuel: debit, reason: current.exited ? 'exit' : current.pending?.kind ?? 'yield' })
    current = null
    return true
  }
  return { memory, pthread_create, step,
    checkpoint() {
      if (current) fail('EBUSY')
      return { program, state: structuredClone(state), memory: Buffer.from(memory.buffer).toString('base64'), globals: saveGlobals(exports) }
    },
  }
}
