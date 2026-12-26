// SPDX-License-Identifier: MIT
// JavaScript (js.wasm) and Python (chronolog_jit.py, chronolog_kernels.py, chronolog_hot.py) compiled to WebAssembly while they run.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { casRef, putBlobDag } from '@chronolog/records'
import { preinstalledPython } from '../packages/wasm-os/src/os.mjs'
import { putJobProgram, PYTHON_FUEL } from '../packages/wasm-os/src/jobs.mjs'
import { pythonJobs } from '../scripts/build-job-programs.mjs'
import { imagePython } from './image-python.mjs'
import { imagePythonPackages, openJobOs, plain, pythonJobProgram } from './job-helpers.mjs'
import { present } from './present.mjs'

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

/** @type {Promise<{ cas: any, packages: Record<string, string> }> | undefined} */
let pyImage
function getPyImage() {
  if (!pyImage) {
    const cas = /** @type {any} */ (new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 256 * 1024 * 1024 }))
    pyImage = preinstalledPython(cas).then(({ packages }) => ({ cas, packages }))
  }
  return pyImage
}

/** @param {string} code @param {{ env?: Record<string, string> }} [opts] */
async function runPyProc(code, { env = { HOME: '/tmp' } } = {}) {
  const { cas, packages } = await getPyImage()
  const { output } = /** @type {{ output: any }} */ (await executeWasiProcV3({
    cas,
    partition: 'public',
    context: {},
    inputs: { args: ['python3', '-c', code], env, timeMs: 1_765_720_000_000 },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
      profile: 'wasi-proc-v3',
      program: packages.python3,
      packages,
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

test('Python compiles hot functions by itself, with the same results and a tenth of the work', { timeout: 180_000 }, async () => {
  const cold = await runPyProc('import sys; print([n for n in ("chronolog_jit", "chronolog_kernels", "dis") if n in sys.modules])')
  assert.equal(cold.stdout.trim(), '[]', 'the compiler is loaded with the first hot function')

  const program = `
import json, math

def total(n):
    s = 0
    for i in range(n):
        s += i * 3 + 1
    return s

def fib(n):
    return n if n < 2 else fib(n - 1) + fib(n - 2)

def wave(x):
    return math.sin(x) + math.sqrt(x + 1.0)

class Tally:
    @staticmethod
    def triangle(n):
        s = 0
        for i in range(n):
            s += i
        return s

def boom(n):
    return boom(n + 1)

def fails(f, *a):
    try:
        return f(*a)
    except Exception as e:
        t = e.__traceback__.tb_next
        return [type(e).__name__, str(e), t and t.tb_lineno, t and t.tb_frame.f_code.co_name]

out = [total(3), total(4), total(3000000), fib(20), wave(1.5), Tally.triangle(3), Tally.triangle(4), Tally.triangle(100000)]
out += [fails(total, 2.5), fails(total, 'x'), total(True), total(n=5), fails(total), fails(fib, 'x'), fails(boom, 0)[:1]]
import sys
jit = sys.modules.get('chronolog_jit')
print(json.dumps({"out": out, "stats": jit and jit.stats()}))
`
  const [on, again, off] = [await runPyProc(program), await runPyProc(program), await runPyProc(program, { env: { HOME: '/tmp', CHRONOLOG_JIT: '0' } })]
  assert.equal(on.stdout, again.stdout)
  assert.equal(on.usage.wasmOps, again.usage.wasmOps)
  const compiled = JSON.parse(on.stdout), interpreted = JSON.parse(off.stdout)
  assert.deepEqual(compiled.out, interpreted.out)
  assert.equal(interpreted.stats, null, 'CHRONOLOG_JIT=0 loads no compiler')
  assert.deepEqual(Object.keys(compiled.stats.functions).sort(), ['Tally.triangle', 'fib', 'total'], 'wave is called too seldom, and boom never returns')
  assert.ok(compiled.stats.runs >= 4, `calls that ran compiled to their end: ${compiled.stats.runs}`)
  const ratio = off.usage.wasmOps / on.usage.wasmOps
  assert.ok(ratio > 10, `${off.usage.wasmOps} instructions interpreted, ${on.usage.wasmOps} compiled (${ratio.toFixed(1)}x)`)
})

// Every function runs once interpreted and three times compiled, with every combination of its arguments: value and type of the result or
// the exception with its place, and what became of the arguments.
const comparePy = `
import copy, itertools, json, math, sys, traceback
import chronolog_jit as jit, chronolog_kernels as kernels
jit.disable()
SOURCE = """
import math
LIMIT = 10
def loop_variable(n):
    for i in range(n): pass
    return i
def is_none(x): return x == None
def flags(a, b): return a & b, a | b
def both(a, b): return (a & b) + (a | b)
def divide(a, b): return a // b
def rest(a, b): return a % b
def power(a, b): return a ** b
def shift(a, b): return a << b
def least(a, b): return min(a, b)
def wide(n):
    s = 1
    for i in range(n): s = s * 3 + i
    return s
def store_then_fail(a, n):
    for i in range(n): a[i] = a[i] * 2 + 1
    return n
def at(a, i): return a[i]
def chain(a, b, c): return a < b <= c
def branch(x):
    if x > LIMIT: return 1
    if x: return 2
def swap(a, b):
    while b: a, b = b, a % b
    return a
def collatz(n):
    k = 0
    while n > 1:
        n = n // 2 if n % 2 == 0 else 3 * n + 1
        k += 1
        if k > 500: break
    return k
def area(r): return math.pi * r ** 2 + math.sqrt(r)
def record(p, items):
    out = {}
    for i in range(len(items)): out[f"{p}_{i}"] = items[i] * 2
    return out
def pair(v):
    a, b = v
    return [b, a]
def unknown(x):
    if x: return missing
    return x
def late(x):
    if x: y = 1
    return y
"""
numbers = [0, 1, -1, 7, -3, True, 0.0, -0.0, 2.5, -7.5, 1 << 31, (1 << 63) - 1, -(1 << 63), 1 << 70, float('inf'), float('nan'), None, 'a']
few = [0, 1, -3, 7, True, 2.5, -0.0, 1 << 63, None]
lists = [[], [1, 2, 3], [1.5, 2.5], [1, 1 << 62, 3], [1, 'x'], bytearray(b'abc')]
CASES = {
    'loop_variable': [[0, 1, 5, 2.5]], 'is_none': [numbers], 'flags': [few, few], 'both': [few, few], 'divide': [numbers, numbers], 'rest': [numbers, numbers],
    'power': [few[:6], [0, 1, 2, -1, 0.5]], 'shift': [few, [0, 1, 40, 64, -1]], 'least': [numbers, numbers], 'wide': [[0, 5, 39, 45, 200]],
    'store_then_fail': [lists, [0, 2, 3, 4]], 'at': [lists, [0, -1, 2, 3, -4, True]], 'chain': [few, few, few[:4]], 'branch': [numbers], 'swap': [few, few],
    'collatz': [[1, 7, 27, 1 << 62]], 'area': [numbers],
    'record': [['k'], lists], 'pair': [[[1, 2], (1, 2, 3), 'ab', 5, {1: 2, 3: 4}]], 'unknown': [[0, 1]], 'late': [[0, 1]],
}
def fresh():
    space = {'__name__': 'compared'}
    exec(compile(SOURCE, 'compared.py', 'exec'), space)
    return space
def call(f, values):
    values = copy.deepcopy(values)
    try:
        r = f(*values)
        said = type(r).__name__, repr(r)
    except Exception as e:
        said = type(e).__name__, str(e), getattr(e, 'name', None), [(t.name, t.lineno, t.colno) for t in traceback.extract_tb(e.__traceback__)[1:]]
    return said, repr(values)
wrong, calls, general, plain = [], 0, set(), fresh()
KINDS = {int: 'i', float: 'f', bool: 'b', list: jit.TY_LIST_INT, bytearray: jit.TY_BYTEARRAY}
for name, choices in CASES.items():
    made = {}
    for values in itertools.product(*choices):
        kinds = tuple(jit.TY_LIST_FLOAT if v == [1.5, 2.5] else KINDS.get(type(v), 'n') for v in values)
        if kinds not in made:
            made[kinds] = f = fresh()[name]
            try:
                kernels.compile_kernels([f], [list(kinds)])
            except jit.CompileError:
                try:
                    jit._compile_general(f)
                    general.add(name)
                except jit.CompileError: pass
        want = call(plain[name], list(values))
        for _ in range(3):
            calls += 1
            got = call(made[kinds], list(values))
            if got != want: wrong.append([name, repr(values), want, got])
print(json.dumps({'wrong': wrong[:10], 'calls': calls, 'runs': kernels.runs(), 'general': sorted(general)}))
`

test('compiled Python functions do what the interpreter does, exceptions and stored elements included', { timeout: 180_000 }, async () => {
  const { wrong, calls, runs, general } = JSON.parse(await imagePython(comparePy))
  assert.deepEqual(wrong, [])
  assert.ok(runs > calls / 4, `${runs} of ${calls} calls ran compiled to their end`)
  for (const name of ['record', 'pair', 'unknown']) assert.ok(general.includes(name), `${name} is compiled in the general tier: ${general}`)
})

test('a compiled Python function follows what it uses, stays the object it was and can be interrupted', { timeout: 180_000 }, async () => {
  const out = await imagePython(`
import _thread, json, math, sys, threading, time
import chronolog_jit as jit, chronolog_kernels as kernels
jit.disable()
said = []
FACTOR = 2
def scaled(x): return x * FACTOR
def root(x): return math.sqrt(x)
def add(a, b=10): return a + b
def tag(x): return [x, "one"]
def tug(x): return [x, "two"]
def maker(k):
    def inner(x): return [x, k]
    return inner
def spin(n):
    k = 0
    for i in range(n): k = (k * 3 + i) & 1023
    return k
same = [scaled, root, add]
for f, kinds in ((scaled, 'i'), (root, 'f'), (add, 'ii'), (spin, 'i')): kernels.compile_kernels([f], [list(kinds)])
said.append(scaled(4)); FACTOR = 2.5; said.append(scaled(4)); FACTOR = 3; said.append(scaled(4))
real = math.sqrt; math.sqrt = lambda x: 'mine'; said.append(root(4.0)); math.sqrt = real; said.append(root(4.0))
said += [add(1), add(b=2, a=1)]; add.__defaults__ = (20,); said.append(add(1))
add.__code__ = (lambda a, b: a - b).__code__; said.append(add(1, 5))
one, two = maker(1), maker(2)
for f in (tag, tug, one, two): jit._compile_general(f)
said += [tag(0), tug(0), one(0), two(0)]
other = []; t = threading.Thread(target=lambda: other.append(two(3))); t.start(); t.join(); said += other
said.append(all(a is b for a, b in zip(same, (scaled, root, add))) and jit.jit(tag) is tag)
threading.Thread(target=lambda: (time.sleep(0.02), _thread.interrupt_main())).start()
try: spin(100000000); said.append('ran through')
except KeyboardInterrupt: said.append('interrupted')
print(json.dumps(said))
`)
  assert.deepEqual(JSON.parse(out), [8, 10, 12, 'mine', 2, 11, 3, 21, -4, [0, 'one'], [0, 'two'], [0, 1], [0, 2], [3, 2], true, 'interrupted'])
})

test('a Python prompt compiles a hot function; the next inputs, a reopened process and a replica run the compiled one', { timeout: 300_000 }, async t => {
  const g = await openJobOs(t, async cas => {
    const packages = await imagePythonPackages(cas)
    const { python } = pythonJobs('unused', 'unused')
    return { python: { ...python, descriptor: await putJobProgram(cas, pythonJobProgram(), { packages }), maxFuel: PYTHON_FUEL } }
  })
  const enter = async (/** @type {string} */ line) => {
    const state = present(await g.send('py', line + '\r'))
    assert.equal(state.status, 'waiting', JSON.stringify(state).slice(-1500))
    return { said: plain(state.stdoutDelta), fuel: Number(state.usage?.wasmOps ?? 0) }
  }
  assert.equal(present(await g.exec(['python'], 'py', { permissions: { compute: 'writers', deliver: 'writers' } })).status, 'waiting')
  await enter('exec("def total(n):\\n s = 0\\n for i in range(n): s += i * 3\\n return s")')
  await enter('total(4)')
  assert.match((await enter('total(5)')).said, /\b30\b/u)
  assert.match((await enter('total(2000000)')).said, /\b5999997000000\b/u)
  assert.match((await enter("import chronolog_jit; sorted(chronolog_jit.stats()['functions']), chronolog_jit.stats()['runs']")).said, /\(\['total'\], 1\)/u, 'the call that compiles is interpreted, and the next one is not')
  assert.match((await enter('total("x")')).said, /TypeError ?: 'str' object cannot be interpreted as an integer/u)
  const here = await g.proc('py')
  const replica = await g.open({ policy: { mode: 'execute' } })
  try {
    await replica.caughtUp()
    assert.equal(present(await g.proc('py', replica)).stateRoot, present(here).stateRoot)
  } finally {
    await replica.close()
  }
})
