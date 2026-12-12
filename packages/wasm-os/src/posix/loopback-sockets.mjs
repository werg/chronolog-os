import { fail } from './common.mjs'

export const AF_UNIX = 1, AF_INET = 2, SOCK_STREAM = 1, SOCK_DGRAM = 2
export const POLLIN = 1, POLLOUT = 4, POLLERR = 8, POLLHUP = 16
export const SHUT_RD = 0, SHUT_WR = 1, SHUT_RDWR = 2

/** Entirely local namespace. UNIX names are strings, INET addresses are
 * {host, port}; no DNS, host paths or host sockets are consulted. */
export function createLoopbackSockets({ capacity = 65536, firstPort = 49152, firstFd = 3 } = {}) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || !Number.isInteger(firstPort) || firstPort < 1 || firstPort > 65535) fail('EINVAL')
  const sockets = new Map(), bindings = new Map()
  let nextFd = firstFd, nextPort = firstPort, nextUnix = 1
  const get = fd => sockets.get(fd) ?? fail('EBADF')
  function register(s) {
    const fd = nextFd++
    sockets.set(fd, s)
    return fd
  }
  const endpoint = (domain, type) => ({ domain, type, queue: [], size: 0, pending: [], readClosed: false, writeClosed: false })
  function socket(domain, type) {
    if (![AF_INET, AF_UNIX].includes(domain) || ![SOCK_STREAM, SOCK_DGRAM].includes(type)) fail('ENOTSUP')
    return register(endpoint(domain, type))
  }
  function normalize(s, address) {
    if (s.domain === AF_UNIX) {
      if (typeof address !== 'string' || !address.length) fail('EINVAL')
      return address
    }
    if (address?.host !== '127.0.0.1' && address?.host !== 'localhost') fail('EACCES')
    if (!Number.isInteger(address.port) || address.port < 0 || address.port > 65535) fail('EINVAL')
    return Object.freeze({ host: '127.0.0.1', port: address.port })
  }
  const key = (s, address) => s.domain === AF_UNIX ? 'unix:' + address : `${s.type}:${address.port}`
  function bind(fd, address) {
    const s = get(fd)
    if (s.local) fail('EINVAL')
    let local = normalize(s, address)
    if (local.port === 0) {
      const start = nextPort
      do {
        local = normalize(s, { ...local, port: nextPort })
        nextPort = nextPort === 65535 ? firstPort : nextPort + 1
        if (!bindings.has(key(s, local))) break
      } while (nextPort !== start)
    }
    const name = key(s, local)
    if (bindings.has(name)) fail('EADDRINUSE')
    bindings.set(name, s)
    s.local = local
    return local
  }
  function autoBind(fd, s) {
    if (s.local) return
    if (s.domain === AF_INET) bind(fd, { host: '127.0.0.1', port: 0 })
    else {
      let name
      do { name = '\0' + nextUnix++ } while (bindings.has(key(s, name)))
      bind(fd, name)
    }
  }
  function listen(fd, backlog = 16) {
    const s = get(fd)
    if (!s.local || s.type !== SOCK_STREAM || s.peer || !Number.isSafeInteger(backlog) || backlog < 1) fail('EINVAL')
    s.backlog = backlog
    return 0
  }
  function connect(fd, address) {
    const s = get(fd)
    const target = normalize(s, address)
    if (s.backlog || s.peer) fail('EISCONN')
    if (s.type === SOCK_DGRAM) {
      autoBind(fd, s)
      s.remote = target
      return 0
    }
    const listener = bindings.get(key(s, target))
    if (!listener?.backlog) fail('ECONNREFUSED')
    if (listener.pending.length >= listener.backlog) fail('EAGAIN')
    autoBind(fd, s)
    const peer = endpoint(s.domain, SOCK_STREAM)
    peer.local = listener.local
    peer.peer = s
    s.peer = peer
    listener.pending.push(peer)
    return 0
  }
  function accept(fd) {
    const s = get(fd)
    if (!s.backlog) fail('EINVAL')
    return register(s.pending.shift() ?? fail('EAGAIN'))
  }
  function send(fd, data, address) {
    const s = get(fd)
    if (s.writeClosed) fail('EPIPE')
    let target = s.peer
    if (s.type === SOCK_DGRAM) {
      const dest = address === undefined ? s.remote : normalize(s, address)
      if (dest === undefined) fail('ENOTCONN')
      target = bindings.get(key(s, dest))
      if (target?.type !== SOCK_DGRAM) fail('ECONNREFUSED')
      if (data.length > capacity) fail('EMSGSIZE')
      autoBind(fd, s)
      if (target.remote && key(s, target.remote) !== key(s, s.local)) fail('ECONNREFUSED')
      if (target.size + data.length > capacity || target.queue.length >= capacity) fail('EAGAIN')
    } else if (address !== undefined) fail('EISCONN')
    if (!target) fail('ENOTCONN')
    if (target.readClosed) fail('EPIPE')
    const n = Math.min(data.length, capacity - target.size)
    if (!n && data.length) fail('EAGAIN')
    if (n || s.type === SOCK_DGRAM) target.queue.push({ data: Uint8Array.from(data.subarray(0, n)), from: s.local })
    target.size += n
    return n
  }
  function recvfrom(fd, length) {
    const s = get(fd)
    if (!Number.isSafeInteger(length) || length < 0) fail('EINVAL')
    if (s.type === SOCK_STREAM && !s.peer) fail('ENOTCONN')
    if (!s.queue.length && !s.readClosed && !s.peer?.writeClosed && length) fail('EAGAIN')
    const from = s.queue[0]?.from
    if (s.type === SOCK_DGRAM && s.queue.length) {
      const { data } = s.queue.shift()
      s.size -= data.length
      return { data: data.slice(0, length), from }
    }
    const data = new Uint8Array(Math.min(s.size, length))
    for (let i = 0; i < data.length;) {
      const first = s.queue[0]
      const take = first.data.subarray(0, data.length - i)
      data.set(take, i)
      i += take.length
      if (take.length === first.data.length) s.queue.shift()
      else first.data = first.data.subarray(take.length)
    }
    s.size -= data.length
    return { data, from }
  }
  function poll(fd, events = POLLIN | POLLOUT) {
    const s = get(fd)
    if (s.backlog) return s.pending.length ? events & POLLIN : 0
    let flags = 0
    if (s.queue.length || s.readClosed || s.peer?.writeClosed) flags |= events & POLLIN
    if (s.peer?.writeClosed) flags |= POLLHUP
    const peer = s.peer ?? (s.remote && bindings.get(key(s, s.remote)))
    if (peer?.readClosed || (s.remote && !peer)) flags |= POLLERR
    else if (!s.writeClosed && (peer ? peer.size < capacity && peer.queue.length < capacity : s.type === SOCK_DGRAM)) flags |= events & POLLOUT
    return flags
  }
  function shutdown(fd, how = SHUT_RDWR) {
    const s = get(fd)
    if (![SHUT_RD, SHUT_WR, SHUT_RDWR].includes(how)) fail('EINVAL')
    if (how !== SHUT_WR) {
      s.readClosed = true
      s.queue = []
      s.size = 0
    }
    if (how !== SHUT_RD) s.writeClosed = true
    return 0
  }
  function close(fd) {
    const s = get(fd)
    shutdown(fd)
    for (const peer of s.pending) peer.readClosed = peer.writeClosed = true
    if (s.local && bindings.get(key(s, s.local)) === s) bindings.delete(key(s, s.local))
    sockets.delete(fd)
    return 0
  }
  const recv = (fd, n) => recvfrom(fd, n).data
  return { socket, bind, listen, connect, accept, send, recv, recvfrom, shutdown, close, poll,
    getsockname: fd => get(fd).local, read: recv, write: send }
}
