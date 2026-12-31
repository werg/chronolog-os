// SPDX-License-Identifier: MIT
export const WASI_ABI = 'wasi-proc-v3'
const preview1 = new Set(`args_get args_sizes_get environ_get environ_sizes_get clock_res_get clock_time_get
  fd_advise fd_allocate fd_close fd_datasync fd_fdstat_get fd_fdstat_set_flags fd_fdstat_set_rights
  fd_filestat_get fd_filestat_set_size fd_filestat_set_times fd_pread fd_prestat_get fd_prestat_dir_name
  fd_pwrite fd_read fd_readdir fd_renumber fd_seek fd_sync fd_tell fd_write path_create_directory
  path_filestat_get path_filestat_set_times path_link path_open path_readlink path_remove_directory
  path_rename path_symlink path_unlink_file poll_oneoff proc_exit proc_raise sched_yield random_get
  sock_accept sock_recv sock_send sock_shutdown`.split(/\s+/u))
const dlopenAbi = new Set(['dlopen', 'dlsym', 'dlclose', 'dlerror', 'dladdr', 'dl_param_counts'])

/**
 * Check a program's exports and imports against the `wasi-proc-v3` ABI. Inspects only:
 * instantiating an untrusted module could execute a start section.
 */
export function validateWasiAbi(bytes: BufferSource, allow: Pick<readonly string[], 'includes'> = []) {
  let mod: WebAssembly.Module
  try {
    mod = new WebAssembly.Module(bytes)
  } catch (cause) {
    if (cause instanceof Error && (cause instanceof WebAssembly.CompileError || cause.name === 'CompileError') &&
      /\bexnref\b|value type ['"]?exn['"]?|try_table|throw_ref|exception handling/iu.test(cause.message)) {
      throw Object.assign(new Error(
        'WASM_EXNREF_UNSUPPORTED: This program requires WebAssembly exception handling (exnref), which this browser or engine does not support. ' +
        "Use Chrome/Edge 137+, Firefox 131+, Safari 18.4+, or Electron 37+, or in older Electron/Chromium pass app.commandLine.appendSwitch('js-flags', '--experimental-wasm-exnref').",
        { cause },
      ), { code: 'WASM_EXNREF_UNSUPPORTED' })
    }
    throw cause
  }
  for (const [name, kind] of [['_start', 'function'], ['memory', 'memory']]) {
    if (!WebAssembly.Module.exports(mod).some(e => e.name === name && e.kind === kind)) {
      throw new Error(`Missing ${WASI_ABI} ${kind} export: ${name}`)
    }
  }
  for (const { module, name, kind } of WebAssembly.Module.imports(mod)) {
    const permitted = (module === 'wasi_snapshot_preview1' && preview1.has(name)) ||
      ((module === 'chronolog_proc' || module === 'wasi_ext' || (module === 'env' && dlopenAbi.has(name))) && allow.includes(`${module}.${name}`))
    if (kind !== 'function' || !permitted) throw new Error(`Forbidden host import: ${module}.${name}`)
  }
  return mod
}
