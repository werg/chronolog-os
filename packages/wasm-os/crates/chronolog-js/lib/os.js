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
  constants: { signals: { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGPIPE: 13, SIGTERM: 15 }, errno: { ENOENT: 2, EEXIST: 17, ENOTDIR: 20, EISDIR: 21 } },
})
