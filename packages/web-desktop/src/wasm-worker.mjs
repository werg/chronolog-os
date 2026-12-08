//! Browser Web Worker runner for canonical `chronolog-riscv-wasi.wasm`.
//! Runs deterministic RV64GC steps off the main UI thread so ANSI terminal & WebGPU canvas
//! remain 60 FPS responsive even during heavy guest computation.

let compiledModule = null

self.onmessage = async event => {
  const msg = event.data
  try {
    if (msg.type === 'init') {
      compiledModule = await WebAssembly.compile(msg.wasmBytes)
      self.postMessage({ type: 'ready' })
      return
    }
    if (msg.type === 'step') {
      if (!compiledModule) throw new Error('WASM_WORKER_NOT_INITIALIZED')
      const stdin = new Uint8Array(msg.stdin)
      let stdinOff = 0
      const stdoutChunks = []
      let mem = null
      const dv = () => new DataView(mem.buffer)
      const u8 = () => new Uint8Array(mem.buffer)
      class WasiExit extends Error { constructor(code) { super('EXIT'); this.code = code } }
      const imports = {
        wasi_snapshot_preview1: {
          args_sizes_get: (a, b) => { dv().setUint32(a, 0, true); dv().setUint32(b, 0, true); return 0 },
          args_get: () => 0,
          environ_sizes_get: (a, b) => { dv().setUint32(a, 0, true); dv().setUint32(b, 0, true); return 0 },
          environ_get: () => 0,
          clock_time_get: (_id, _p, ptr) => { dv().setBigUint64(ptr, BigInt(msg.authorTimestampMs || 0) * 1000000n, true); return 0 },
          clock_res_get: (_id, ptr) => { dv().setBigUint64(ptr, 1000000n, true); return 0 },
          random_get: (ptr, len) => { u8().fill(0, ptr, ptr + len); return 0 },
          proc_exit: code => { throw new WasiExit(code) },
          fd_prestat_get: () => 8,
          fd_prestat_dir_name: () => 8,
          fd_fdstat_get: () => 0,
          fd_close: () => 0,
          fd_read: (fd, iovsPtr, iovsLen, nreadPtr) => {
            if (fd !== 0) return 8
            const d = dv(); const b = u8(); let total = 0
            for (let i = 0; i < iovsLen; i++) {
              const ptr = d.getUint32(iovsPtr + i * 8, true)
              const len = d.getUint32(iovsPtr + i * 8 + 4, true)
              const take = Math.min(len, Math.max(0, stdin.length - stdinOff))
              if (take > 0) { b.set(stdin.subarray(stdinOff, stdinOff + take), ptr); stdinOff += take; total += take }
            }
            d.setUint32(nreadPtr, total, true)
            return 0
          },
          fd_write: (fd, iovsPtr, iovsLen, nwrittenPtr) => {
            if (fd !== 1 && fd !== 2) return 8
            const d = dv(); const b = u8(); let total = 0
            for (let i = 0; i < iovsLen; i++) {
              const ptr = d.getUint32(iovsPtr + i * 8, true)
              const len = d.getUint32(iovsPtr + i * 8 + 4, true)
              if (fd === 1) stdoutChunks.push(b.slice(ptr, ptr + len))
              total += len
            }
            d.setUint32(nwrittenPtr, total, true)
            return 0
          },
        },
        chronolog_pages: {
          open: () => -1,
          size: () => -1,
          read: () => -1,
          write: () => -1,
          truncate: () => -1,
          commit: () => -1,
          close: () => -1,
        },
      }
      const inst = await WebAssembly.instantiate(compiledModule, imports)
      mem = inst.exports.memory
      let exitCode = 0
      try { inst.exports._start() } catch (e) {
        if (e instanceof WasiExit) exitCode = e.code
        else throw e
      }
      const totalLen = stdoutChunks.reduce((s, c) => s + c.byteLength, 0)
      const stdout = new Uint8Array(totalLen)
      let o = 0
      for (const c of stdoutChunks) { stdout.set(c, o); o += c.byteLength }
      self.postMessage({ type: 'stepResult', id: msg.id, exitCode, stdout }, [stdout.buffer])
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, error: err?.message ?? String(err) })
  }
}
