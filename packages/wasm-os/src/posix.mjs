import { createPageVfs } from './posix/page-vfs.mjs'
import { createProcessExt as createPosixProcessHost } from './posix/process-ext.mjs'
import { createAsyncifyFork } from './posix/fork-asyncify.mjs'
import { createMmap as createMmapManager } from './posix/mmap.mjs'
import { createPthreads as createCooperativePthreads } from './posix/pthreads.mjs'
import { createLoopbackSockets } from './posix/loopback-sockets.mjs'
import { createDynamicLinker } from './posix/dlopen.mjs'
import { createUnifiedLauncher } from './posix/runtime-router.mjs'

export { ERRNO, PAGE_SIZE } from './posix/common.mjs'
export * from './posix/page-vfs.mjs'
export * from './posix/process-ext.mjs'
export { MerkleMemory, createAsyncifyFork } from './posix/fork-asyncify.mjs'
export * from './posix/mmap.mjs'
export * from './posix/pthreads.mjs'
export * from './posix/loopback-sockets.mjs'
export * from './posix/dlopen.mjs'
export * from './posix/runtime-router.mjs'
export { createPosixProcessHost, createMmapManager, createCooperativePthreads }

/** One staged namespace. Bind Asyncify guests separately: each has its own
 * program, stack layout and checkpoints, and fork needs fresh imports per PID. */
export function createPosixRuntime({
  files, vfs = createPageVfs(files), memory = new WebAssembly.Memory({ initial: 4 }),
  table = new WebAssembly.Table({ initial: 1, element: 'anyfunc' }), imports = {},
  process: processOptions, mmap: mmapOptions, sockets: socketOptions, linker: linkerOptions,
  ...launcher
} = {}) {
  const process = createPosixProcessHost({ ...processOptions, vfs, memory })
  // Leave the upper pages for the default pthread stack and unwind slices.
  const mmap = createMmapManager({ limit: 65536, ...mmapOptions, memory, vfs, filePath: process.filePath })
  const sockets = createLoopbackSockets(socketOptions)
  const linker = createDynamicLinker({ imports, ...linkerOptions, memory, table, vfs })
  const launch = createUnifiedLauncher({ ...launcher, vfs })
  function fork({ imports: perPid, ...options }) {
    return createAsyncifyFork({ ...options, imports: pid => ({ ...imports, ...perPid?.(pid) }) })
  }
  function pthreads({ imports: guest, ...options }) {
    const env = { memory, __indirect_function_table: table, ...imports.env, ...guest?.env }
    return createCooperativePthreads({ io: process, ...options, imports: { ...imports, ...guest, env } })
  }
  return { vfs, memory, table, process, mmap, sockets, linker, launch, fork, pthreads }
}
