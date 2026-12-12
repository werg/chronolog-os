// wasi_ext returns non-negative results or negated Preview 1 errno values.
export const ERRNO = Object.freeze({ EACCES: 2, EADDRINUSE: 3, EAGAIN: 6, EWOULDBLOCK: 6, EBADF: 8,
  EBUSY: 10, ECHILD: 12, ECONNREFUSED: 14, EDEADLK: 16, EFAULT: 21, EINVAL: 28, EISCONN: 30,
  ELOOP: 32, EMFILE: 33, EMSGSIZE: 35, ENOENT: 44, ENOEXEC: 45, ENOMEM: 48, ENOTCONN: 53,
  ENOTSUP: 58, EPERM: 63, EPIPE: 64, ESRCH: 71 })

export function fail(code) {
  throw Object.assign(new Error(code), { code, errno: ERRNO[code] })
}

export function hostcall(fn) {
  return (...args) => {
    try { return fn(...args) }
    catch (error) {
      if (!error.errno) throw error
      return -error.errno
    }
  }
}

export function span(memory, address, length) {
  if (!Number.isInteger(address) || address < 0 || !Number.isInteger(length) || length < 0 ||
      address + length > memory.buffer.byteLength) fail('EFAULT')
  return new Uint8Array(memory.buffer, address, length)
}

export const PAGE_SIZE = 4096
