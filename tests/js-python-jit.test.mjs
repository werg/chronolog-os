// SPDX-License-Identifier: MIT
// Regression and speedup tests for deterministic WebAssembly compilation of
// JavaScript (`chronolog.jit` / `node:jit` in `js.wasm`) and Python
// (`packages/wasm-os/src/chronolog_jit.py` in `python3.wasm`).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { casRef, putBlobDag } from '@chronolog/records'
import { imagePython } from './image-python.mjs'

const JS_WASM = new Uint8Array(readFileSync(new URL('../packages/wasm-os-tools/artifacts/js.wasm', import.meta.url)))

/** @param {string} script @param {{ args?: string[], env?: Record<string, string> }} [opts] */
async function runJs(script, { args = ['node', '-e', script], env = { PWD: '/tmp' } } = {}) {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const program = casRef((await putBlobDag(cas, JS_WASM, 'public')).hash)
  const { output } = /** @type {{ output: any }} */ (await executeWasiProcV3({
    cas: /** @type {any} */ (cas),
    partition: 'public',
    context: {},
    inputs: { args, env, timeMs: 1_765_720_000_000 },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
      profile: 'wasi-proc-v3',
      program,
      maxMemoryBytes: 256 * 1024 * 1024,
      maxFuel: 20_000_000_000,
    },
  }))
  assert.equal(output.exitCode, 0, output.rejected ?? output.stderr)
  return output
}

test('JavaScript compiles to deterministic Wasm side modules with deopt fallback and large speedup', { timeout: 60_000 }, async () => {
  const script = `
    const jit = require('node:jit');
    if (jit !== chronolog.jit) throw new Error('module identity mismatch');

    function sumLoop(n) {
      let s = 0;
      for (let i = 0; i < n; i++) s += i * 3 + 1;
      return s;
    }
    function fib(n) {
      if (n <= 1) return n;
      return fib(n - 1) + fib(n - 2);
    }
    function sieve(n, buf) {
      for (let i = 2; i < n; i++) buf[i] = 1;
      let p = 2;
      while (p * p < n) {
        if (buf[p]) for (let j = p * p; j < n; j += p) buf[j] = 0;
        p++;
      }
      let c = 0;
      for (let i = 2; i < n; i++) if (buf[i]) c++;
      return c;
    }
    function dot(a, b) {
      let s = 0;
      for (let i = 0; i < a.length; i++) s += a[i] * b[i];
      return Math.sqrt(s);
    }
    function helper(x) { return (Math.imul(x, 1103515245) + 12345) & 0x7fffffff; }
    function chain(n, seed) {
      let x = seed;
      for (let i = 0; i < n; i++) x = helper(x);
      return x;
    }

    const sumJit = jit.compile(sumLoop);
    const fibJit = jit.compile(fib);
    const sieveJit = jit.compile(sieve, { buf: 'Uint8Array' });
    const dotJit = jit.compile(dot, { a: 'Float64Array', b: 'Float64Array' });
    const mod = jit.compileAll({ helper, chain });
    const addJit = jit.compile((a, b) => a + b);

    // Exact semantics + deopt fallback (non-number args, missing args, out-of-bounds TypedArray)
    if (sumJit(1000) !== sumLoop(1000)) throw new Error('sumLoop');
    if (fibJit(20) !== 6765) throw new Error('fib');
    if (mod.chain(200, 42) !== chain(200, 42)) throw new Error('compileAll');
    if (addJit(3, 4) !== 7) throw new Error('arrow num');
    if (addJit('hi ', 'there') !== 'hi there') throw new Error('arrow string deopt');
    if (!Number.isNaN(addJit(1))) throw new Error('missing arg deopt');

    const b1 = new Uint8Array(20000), b2 = new Uint8Array(20000);
    if (sieveJit(20000, b1) !== sieve(20000, b2)) throw new Error('sieve');
    // Out-of-bounds read deopts back to JS (returns undefined)
    const readAt = jit.compile(function readAt(arr, i) { return arr[i]; }, { arr: 'Uint8Array' });
    if (readAt(b1, 2) !== 1 || readAt(b1, 99999) !== undefined) throw new Error('oob deopt');

    const fa = new Float64Array(4000), fb = new Float64Array(4000);
    for (let i = 0; i < fa.length; i++) { fa[i] = (i % 17) * 0.25; fb[i] = ((i * 3) % 13) * 0.5; }
    if (Math.abs(dotJit(fa, fb) - dot(fa, fb)) > 1e-9) throw new Error('dot');

    // Measure speedup via deterministic work clock
    const t0 = process.hrtime.bigint();
    const a = sumLoop(500000);
    const t1 = process.hrtime.bigint();
    const b = sumJit(500000);
    const t2 = process.hrtime.bigint();
    if (a !== b) throw new Error('500k sum');
    const speedup = Number(t1 - t0) / Math.max(Number(t2 - t1), 1);
    console.log(JSON.stringify({ ok: true, speedup: Math.round(speedup), compiled: jit.stats().compiled }));
  `
  const r1 = await runJs(script)
  const r2 = await runJs(script)
  assert.equal(r1.stdout, r2.stdout, 'deterministic output across runs')
  assert.equal(r1.usage.wasmOps, r2.usage.wasmOps, 'deterministic fuel/ops across runs')
  const parsed = JSON.parse(r1.stdout.trim())
  assert.equal(parsed.ok, true)
  assert.ok(parsed.speedup >= 50, `expected >=50x JS JIT speedup, got ${parsed.speedup}x`)

  // Transparent auto-JIT on an unmodified JS script via `node --jit` and `CHRONOLOG_JIT=1`
  const plainScript = `
    function hotSum(n) { let s = 0; for (let i = 0; i < n; i++) s += i * 3 + 1; return s; }
    console.log(JSON.stringify({ val: hotSum(400000), compiled: chronolog.jit.stats().compiled }));
  `
  const interp = await runJs(plainScript)
  const autoFlag = await runJs(plainScript, { args: ['node', '--jit', '-e', plainScript] })
  const autoEnv = await runJs(plainScript, { env: { PWD: '/tmp', CHRONOLOG_JIT: '1' } })
  assert.equal(JSON.parse(interp.stdout).val, JSON.parse(autoFlag.stdout).val)
  assert.equal(JSON.parse(autoFlag.stdout).compiled, 1)
  assert.equal(JSON.parse(autoEnv.stdout).compiled, 1)
  assert.ok(autoFlag.usage.wasmOps < interp.usage.wasmOps / 10, `expected >10x fuel reduction under --jit (${autoFlag.usage.wasmOps} vs ${interp.usage.wasmOps})`)
})

test('Python compiles to deterministic Wasm side modules with overflow/exception deopt and large speedup', { timeout: 120_000 }, async () => {
  const benchPy = `
from __future__ import annotations
import array, json, math, time
import chronolog_jit

def sum_loop(n: int) -> int:
    s = 0
    for i in range(n):
        s += i * 3 + 1
    return s

def fib(n: int) -> int:
    if n <= 1:
        return n
    return fib(n - 1) + fib(n - 2)

def sieve(n: int, buf: bytearray) -> int:
    for i in range(2, n):
        buf[i] = 1
    p = 2
    while p * p < n:
        if buf[p]:
            j = p * p
            while j < n:
                buf[j] = 0
                j += p
        p += 1
    c = 0
    for i in range(2, n):
        if buf[i]:
            c += 1
    return c

def dot(a: memoryview[float], b: memoryview[float]) -> float:
    s = 0.0
    for i in range(len(a)):
        s += a[i] * b[i]
    return math.sqrt(s)

def divmod_fn(a: int, b: int) -> int:
    return (a // b) * 100 + (a % b)

def mul_fn(a: int, b: int) -> int:
    return a * b

def main():
    sum_j = chronolog_jit.jit(sum_loop)
    fib_j = chronolog_jit.jit(fib)
    sieve_j = chronolog_jit.jit(sieve)
    dot_j = chronolog_jit.jit(dot)
    dm_j = chronolog_jit.jit(divmod_fn)
    mul_j = chronolog_jit.jit(mul_fn)

    assert sum_j(1000) == sum_loop(1000)
    assert fib_j(20) == fib(20) == 6765
    for a, b in [(17, 5), (-17, 5), (17, -5), (-17, -5)]:
        assert dm_j(a, b) == divmod_fn(a, b)

    # Bigint overflow deopt + ZeroDivisionError deopt + invalid arg type deopt
    assert mul_j(1 << 62, 1 << 62) == (1 << 124)
    assert mul_j("ab", 3) == "ababab"
    try:
        dm_j(5, 0)
        assert False
    except ZeroDivisionError:
        pass

    b1, b2 = bytearray(10000), bytearray(10000)
    assert sieve_j(10000, b1) == sieve(10000, b2) == 1229
    assert b1 == b2

    aa = array.array("d", [float(i % 17) * 0.25 for i in range(2000)])
    bb = array.array("d", [float((i * 3) % 13) * 0.5 for i in range(2000)])
    assert abs(dot_j(aa, bb) - dot(aa, bb)) < 1e-9

    # Bytecode-only fallback (no source file)
    ns = {}
    exec("def poly(x, y): return x * x + 2 * x * y + y * y", ns)
    assert chronolog_jit.jit(ns["poly"])(7, 11) == 324

    # Transparent PEP 669 sys.monitoring auto-JIT on unmodified Python functions
    def auto_sum(n):
        s = 0
        for i in range(n):
            s += i * 5 + 2
        return s
    globals()["auto_sum"] = auto_sum
    assert chronolog_jit.enable(threshold=2)
    a1 = globals()["auto_sum"](1000)
    a2 = globals()["auto_sum"](1000)  # triggers compilation into globals()["auto_sum"]
    a3 = globals()["auto_sum"](100000)  # runs compiled Wasm!
    chronolog_jit.disable()
    assert a1 == a2 == 2499500 and a3 == 24999950000
    assert type(globals()["auto_sum"]).__name__ == "builtin_function_or_method"

    t0 = time.monotonic()
    r1 = sum_loop(100000)
    t1 = time.monotonic()
    r2 = sum_j(100000)
    t2 = time.monotonic()
    assert r1 == r2
    speedup = (t1 - t0) / max(t2 - t1, 1e-9)
    print(json.dumps({"ok": True, "speedup": round(speedup), "compiled": chronolog_jit.stats()["compiled"]}))
`
  // Import chronolog_jit directly from the preinstalled Python OS image (no file injection!)
  const out = await imagePython('import bench; bench.main()', {
    files: { 'bench.py': benchPy },
  })
  const parsed = JSON.parse(out.trim())
  assert.equal(parsed.ok, true)
  assert.ok(parsed.speedup >= 25, `expected >=25x Python JIT speedup, got ${parsed.speedup}x`)
})
