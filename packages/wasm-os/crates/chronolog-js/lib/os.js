// SPDX-License-Identifier: MIT
// node:os, for the one machine a guest sees.
const env = globalThis.process.env
const user = () => ({ uid: process.getuid(), gid: process.getgid(), username: env.USER || 'user', homedir: env.HOME || '/mnt', shell: env.SHELL || '/pkg/sh' })
Object.assign(exports, {
  EOL: '\n',
  platform: () => 'linux', type: () => 'Linux', release: () => '6.0.0', version: () => 'Chronolog OS', machine: () => 'wasm32',
  arch: () => 'wasm32', endianness: () => 'LE',
  tmpdir: () => env.TMPDIR || '/tmp', homedir: () => env.HOME || '/mnt', hostname: () => env.HOSTNAME || 'chronolog',
  cpus: () => [{ model: 'wasm32', speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }],
  availableParallelism: () => 1, totalmem: () => 512 * 1024 * 1024, freemem: () => 256 * 1024 * 1024,
  uptime: () => Math.floor(process.uptime()), loadavg: () => [0, 0, 0], networkInterfaces: () => ({}),
  userInfo: user,
  devNull: '/dev/null', getPriority: () => 0, setPriority() {},
  constants: {
    UV_UDP_REUSEADDR: 4,
    signals: Object.fromEntries('HUP INT QUIT ILL TRAP ABRT BUS FPE KILL USR1 SEGV USR2 PIPE ALRM TERM STKFLT CHLD CONT STOP TSTP TTIN TTOU URG XCPU XFSZ VTALRM PROF WINCH IO PWR SYS'.split(' ').flatMap((name, i) =>
      name === 'ABRT' ? [['SIGABRT', 6], ['SIGIOT', 6]] : name === 'IO' ? [['SIGIO', 29], ['SIGPOLL', 29]] : [['SIG' + name, i + 1]])),
    errno: { E2BIG: 7, EACCES: 13, EADDRINUSE: 98, EADDRNOTAVAIL: 99, EAFNOSUPPORT: 97, EAGAIN: 11, EALREADY: 114, EBADF: 9, EBUSY: 16, ECANCELED: 125, ECHILD: 10, ECONNABORTED: 103, ECONNREFUSED: 111, ECONNRESET: 104, EDEADLK: 35, EDOM: 33,
      EEXIST: 17, EFAULT: 14, EFBIG: 27, EHOSTUNREACH: 113, EINPROGRESS: 115, EINTR: 4, EINVAL: 22, EIO: 5, EISCONN: 106, EISDIR: 21, ELOOP: 40, EMFILE: 24, EMLINK: 31, EMSGSIZE: 90, ENAMETOOLONG: 36, ENETDOWN: 100, ENETUNREACH: 101,
      ENFILE: 23, ENOBUFS: 105, ENODEV: 19, ENOENT: 2, ENOEXEC: 8, ENOMEM: 12, ENOSPC: 28, ENOSYS: 38, ENOTCONN: 107, ENOTDIR: 20, ENOTEMPTY: 39, ENOTSOCK: 88, ENOTSUP: 95, ENOTTY: 25, ENXIO: 6, EOPNOTSUPP: 95, EPERM: 1, EPIPE: 32,
      EPROTO: 71, ERANGE: 34, EROFS: 30, ESPIPE: 29, ESRCH: 3, ETIMEDOUT: 110, ETXTBSY: 26, EWOULDBLOCK: 11, EXDEV: 18 },
    priority: { PRIORITY_LOW: 19, PRIORITY_BELOW_NORMAL: 10, PRIORITY_NORMAL: 0, PRIORITY_ABOVE_NORMAL: -7, PRIORITY_HIGH: -14, PRIORITY_HIGHEST: -20 },
    dlopen: { RTLD_LAZY: 1, RTLD_NOW: 2, RTLD_GLOBAL: 256, RTLD_LOCAL: 0 },
  },
})
