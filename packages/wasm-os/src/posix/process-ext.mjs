import { spawnProc, stepProc } from '../proc-tree.mjs'
import { fail, hostcall, span } from './common.mjs'

export const POSIX_SPAWN_ADDCLOSE = 1, POSIX_SPAWN_ADDDUP2 = 2, POSIX_SPAWN_ADDOPEN = 3
export const WNOHANG = 1
export const WIFEXITED = status => (status & 127) === 0
export const WEXITSTATUS = status => (status >>> 8) & 255
export const WIFSIGNALED = status => (status & 127) !== 0 && (status & 127) !== 127
const exitStatus = code => (code & 255) << 8

function pipeEnds(capacity) {
  const ring = new Uint8Array(capacity)
  let head = 0, size = 0
  const reader = { read(length) {
    if (!size && writer.refs && length) fail('EAGAIN')
    const bytes = new Uint8Array(Math.min(length, size))
    for (let i = 0; i < bytes.length; i++) bytes[i] = ring[(head + i) % capacity]
    head = (head + bytes.length) % capacity
    size -= bytes.length
    return bytes
  } }
  const writer = { write(bytes) {
    if (!reader.refs) fail('EPIPE')
    if (size === capacity && bytes.length) fail('EAGAIN')
    const count = Math.min(bytes.length, capacity - size)
    for (let i = 0; i < count; i++) ring[(head + size + i) % capacity] = bytes[i]
    size += count
    return count
  } }
  return [reader, writer]
}

function descriptors(initial, vfs) {
  const table = new Map()
  function get(fd) { return table.get(fd) ?? fail('EBADF') }
  function close_fd(fd) {
    get(fd).refs--
    table.delete(fd)
    return 0
  }
  function attach(file, fd) {
    if (fd === undefined) {
      fd = 0
      while (table.has(fd)) fd++
    }
    if (!Number.isInteger(fd) || fd < 0 || fd >= 65536) fail('EBADF')
    if (table.has(fd)) close_fd(fd)
    file.refs = (file.refs ?? 0) + 1
    table.set(fd, file)
    return fd
  }
  for (const [fd, file] of initial) attach(file, fd)
  function dup2(src, dst) { return attach(get(src), dst) }
  function open(path, fd) {
    if (!vfs.has(path)) fail('ENOENT')
    let offset = 0
    return attach({ path,
      read(length) {
        const data = vfs.read(path, offset, length)
        offset += data.length
        return data
      },
      write(data) {
        const size = vfs.write(path, offset, data)
        offset += size
        return size
      },
    }, fd)
  }
  return { close_fd, dup2, open,
    filePath: fd => get(fd).path ?? fail('EBADF'),
    read: (fd, length) => get(fd).read?.(length) ?? fail('EBADF'),
    write: (fd, data) => get(fd).write?.(data) ?? fail('EBADF'),
    closeAll() { for (const fd of table.keys()) close_fd(fd) },
    pipe(capacity) {
      if (table.size > 65534) fail('EMFILE')
      return pipeEnds(capacity).map(end => attach(end))
    },
    inherit(actions) {
      const copy = descriptors(table, vfs)
      try {
        for (const { op, fd, to, path } of actions) {
          if (op === POSIX_SPAWN_ADDCLOSE) copy.close_fd(fd)
          else if (op === POSIX_SPAWN_ADDDUP2) copy.dup2(fd, to)
          else if (op === POSIX_SPAWN_ADDOPEN) copy.open(path, fd)
          else fail('EINVAL')
        }
        return copy
      } catch (error) {
        copy.closeAll()
        throw error
      }
    },
  }
}

// A process tree owns the PID counter; descriptors are shared open-file
// descriptions. No guest call performs host filesystem or network I/O.
export function createProcessExt({ vfs, memory, pipeCapacity = 65536, firstPid = 1, procTree = null, stdin = new Uint8Array() }) {
  if (!Number.isSafeInteger(pipeCapacity) || pipeCapacity <= 0) fail('EINVAL')
  let nextPid = firstPid, input = 0
  const stdout = [], stderr = []
  const sink = chunks => ({ write(data) { chunks.push(Buffer.from(data)); return data.length } })
  const initial = descriptors([[0, { read(n) {
    const bytes = stdin.slice(input, input + n)
    input += bytes.length
    return bytes
  } }], [1, sink(stdout)], [2, sink(stderr)]], vfs)

  function process(fd, memory, argv) {
    const pid = nextPid++
    const children = new Map()
    const pipe = () => fd.pipe(pipeCapacity)
    const args = argv.map(arg => Buffer.from(arg + '\0'))
    const view = (p, n) => {
      span(memory, p, n)
      return new DataView(memory.buffer, p, n)
    }
    const string = (p, n) => new TextDecoder().decode(span(memory, p, n))
    function posix_spawn(path, actions = [], argv = [path]) {
      const remote = procTree && Object.hasOwn(procTree.programs, path) ? procTree.programs[path] : null
      let module
      if (!remote) {
        const bytes = vfs.read(path)
        if (!WebAssembly.validate(bytes)) fail('ENOEXEC')
        module = new WebAssembly.Module(bytes)
      }
      const inherited = fd.inherit(actions)
      const child = process(inherited, null, argv)
      children.set(child.pid, { child, module, remote, argv, status: null, proc: null })
      return child.pid
    }
    function finish(record, status) {
      record.child.closeAll()
      record.status = status
    }
    function step(childPid) {
      const record = children.get(childPid) ?? fail('ECHILD')
      if (record.status !== null) return
      if (record.remote) fail('EAGAIN')
      try {
        const value = record.child.execute(record.module)
        finish(record, exitStatus(value))
      } catch (error) {
        if (!(error instanceof WebAssembly.RuntimeError || error instanceof WebAssembly.LinkError)) throw error
        finish(record, 6) // SIGABRT
      }
    }
    // Submit signed transitions only at explicit host boundaries. A synchronous
    // guest can observe progress with WNOHANG, never an unresolved Promise.
    async function stepProcTree(childPid) {
      const record = children.get(childPid) ?? fail('ECHILD')
      if (!record.remote || record.status !== null) fail('EINVAL')
      const { app, options, prefix = 'posix-' } = procTree
      const params = { ...options, pid: prefix + childPid }
      if (!record.pending) {
        const proc = record.proc ? await stepProc(app, { ...params, proc: record.proc })
          : await spawnProc(app, { ...params, ...record.remote, argv: record.argv })
        record.pending = []
        for (const [fd, stream] of [[1, 'stdout'], [2, 'stderr']]) {
          const delta = proc[stream + 'Delta'] ?? (!record.proc ? proc[stream] : '')
          if (delta) record.pending.push({ fd, data: Buffer.from(delta) })
        }
        record.proc = proc
      }
      // A pipe can hold less than one quantum's output. Drain the same cut
      // after EAGAIN instead of submitting another transition or losing bytes.
      while (record.pending.length) {
        const item = record.pending[0]
        const n = record.child.write(item.fd, item.data)
        item.data = item.data.subarray(n)
        if (item.data.length) fail('EAGAIN')
        record.pending.shift()
      }
      record.pending = null
      if (record.proc.status === 'exited') finish(record, exitStatus(record.proc.exitCode))
      if (record.proc.status === 'killed') finish(record, 9)
      return record.proc
    }
    function waitpid(wanted, options = 0) {
      if (options !== 0 && options !== WNOHANG) fail('EINVAL')
      const ids = wanted === -1 ? [...children.keys()] : [wanted]
      if (!ids.length || !children.has(ids[0])) fail('ECHILD')
      let id = ids.find(i => children.get(i).status !== null)
      if (!id && options === WNOHANG) return { pid: 0, status: null }
      if (!id) {
        id = ids.find(i => !children.get(i).remote) ?? fail('EAGAIN')
        step(id)
      }
      const { status } = children.get(id)
      children.delete(id)
      return { pid: id, status }
    }
    const wasi_ext = {
      pipe: hostcall(p => {
        const out = view(p, 8)
        pipe().forEach((fd, i) => out.setUint32(4 * i, fd, true))
        return 0
      }),
      dup2: hostcall(fd.dup2), close_fd: hostcall(fd.close_fd),
      posix_spawn: hostcall((path, length, actions, count) => {
        const bytes = view(actions, count * 16)
        const arg = i => bytes.getUint32(i, true)
        const list = []
        for (let i = 0; i < bytes.byteLength; i += 16) {
          const op = arg(i), fd = arg(i + 4), to = arg(i + 8)
          list.push({ op, fd, to, path: op === POSIX_SPAWN_ADDOPEN ? string(to, arg(i + 12)) : null })
        }
        return posix_spawn(string(path, length), list)
      }),
      waitpid: hostcall((id, ptr, flags) => {
        const out = ptr ? view(ptr, 4) : null
        const result = waitpid(id, flags)
        if (result.pid) out?.setUint32(0, result.status, true)
        return result.pid
      }),
    }
    const wasi = fn => (...args) => -hostcall(fn)(...args)
    function io(write) {
      return wasi((file, ptr, count, result) => {
        const iov = view(ptr, count * 8), out = view(result, 4)
        let total = 0
        for (let i = 0; i < count; i++) {
          const buf = span(memory, iov.getUint32(i * 8, true), iov.getUint32(i * 8 + 4, true))
          let n
          try {
            if (write) n = fd.write(file, buf)
            else {
              const data = fd.read(file, buf.length)
              buf.set(data)
              n = data.length
            }
          } catch (error) {
            if (total && error.code === 'EAGAIN') break
            throw error
          }
          total += n
          if (n < buf.length) break
        }
        out.setUint32(0, total, true)
        return 0
      })
    }
    const exit = Symbol('proc_exit')
    const wasi_snapshot_preview1 = { fd_read: io(false), fd_write: io(true), fd_close: wasi(fd.close_fd),
      proc_exit(code) { throw { exit, code } },
      args_sizes_get: wasi((argc, bytes) => {
        view(argc, 4).setUint32(0, args.length, true)
        view(bytes, 4).setUint32(0, args.reduce((n, arg) => n + arg.length, 0), true)
        return 0
      }),
      args_get: wasi((argv, data) => {
        for (const arg of args) {
          view(argv, 4).setUint32(0, data, true)
          span(memory, data, arg.length).set(arg)
          argv += 4
          data += arg.length
        }
        return 0
      }),
    }
    function execute(module) {
      if (!(module instanceof WebAssembly.Module)) module = new WebAssembly.Module(module)
      const instance = new WebAssembly.Instance(module, { wasi_ext, wasi_snapshot_preview1 })
      memory = instance.exports.memory
      if (!instance.exports._start) throw new WebAssembly.LinkError('missing _start')
      try { return instance.exports._start() ?? 0 }
      catch (error) {
        if (error.exit === exit) return error.code
        throw error
      }
    }
    return { ...fd, pipe, pid, posix_spawn, step, stepProcTree, waitpid, wasi_ext, wasi_snapshot_preview1, execute }
  }
  return { ...process(initial, memory, []), get stdout() { return Buffer.concat(stdout) }, get stderr() { return Buffer.concat(stderr) } }
}
