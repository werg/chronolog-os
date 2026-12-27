// SPDX-License-Identifier: MIT
// JavaScript (js.wasm) and Python (chronolog_jit.py, chronolog_kernels.py, chronolog_hot.py) compiled to WebAssembly while they run.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { executeWasiProcV3, WASI_PROC_V3_DESCRIPTOR_FORMAT } from '@chronolog/materializer'
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { casRef, putBlobDag } from '@chronolog/records'
import { preinstalledPython } from '../packages/wasm-os/src/os.ts'
import { putJobProgram, PYTHON_FUEL } from '../packages/wasm-os/src/jobs.ts'
import { pythonJobs } from '../scripts/build-job-programs.ts'
import { imagePython } from './image-python.ts'
import { imagePythonPackages, openJobOs, plain, pythonJobProgram } from './job-helpers.ts'
import { present } from './present.ts'
import type { WasiRunOutput } from './helpers.ts'

const JS_WASM = new Uint8Array(readFileSync(new URL('../packages/wasm-os-tools/artifacts/js.wasm', import.meta.url)))

async function runJs(script: string, { args = ['node', '-e', script], env = { PWD: '/tmp' } }: { args?: string[], env?: Record<string, string> } = {}) {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const program = casRef((await putBlobDag(cas, JS_WASM, 'public')).hash)
  const { output } = await executeWasiProcV3({
    cas: cas as unknown as Parameters<typeof executeWasiProcV3>[0]['cas'],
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
  }) as { output: WasiRunOutput }
  assert.equal(output.exitCode, 0, output.rejected ?? output.stderr)
  return output
}

let pyImage: Promise<{ cas: Parameters<typeof executeWasiProcV3>[0]['cas'], packages: Record<string, string> }> | undefined
function getPyImage() {
  if (!pyImage) {
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore(), maxCacheBytes: 256 * 1024 * 1024 }) as unknown as Parameters<typeof executeWasiProcV3>[0]['cas']
    pyImage = preinstalledPython(cas as unknown as Parameters<typeof preinstalledPython>[0]).then(({ packages }) => ({ cas, packages }))
  }
  return pyImage
}

async function runPyProc(code: string, { env = { HOME: '/tmp' } }: { env?: Record<string, string> } = {}) {
  const { cas, packages } = await getPyImage()
  const { output } = await executeWasiProcV3({
    cas,
    partition: 'public',
    context: {},
    inputs: { args: ['python3', '-c', code], env, timeMs: 1_765_720_000_000 },
    descriptor: {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
      profile: 'wasi-proc-v3',
      program: present(packages.python3),
      packages,
      maxMemoryBytes: 256 * 1024 * 1024,
      maxFuel: 20_000_000_000,
    },
  }) as { output: WasiRunOutput }
  assert.equal(output.exitCode, 0, output.rejected ?? output.stderr)
  return output
}

/**
 * Functions with the calls they get. `tier` is the code that `CHRONOLOG_JIT=eager` must have made of it
 * by its third call: 1 fast code, 2 general code, 12 general code after the fast code gave up, '' none.
 */
const SAME: Record<string, { tier: string, source: string, calls: string }> = {
  'what overflows, -0 and the remainder': {
    tier: '1', source: 'function f(a, b) { return -a * 0 + (a | 0) + (a >>> b) + (a * b | 0) + 1 / (a % b) + (a << 31 >> b) }',
    calls: '[1, 2], [3, 5], [2, 3], [4294967296.5, 3], [1e300, 33], [-7, 7], [9007199254740993, 3], [NaN, Infinity], [-0, 5], [-2147483648, -1]',
  },
  'a sign of zero': { tier: '1', source: 'function f(a, b) { return a % b }', calls: '[1, 2], [2, 2], [3, 2], [-4, 2], [-0, 1], [5, 0], [5, Infinity], [1e300, 7]' },
  'a comparison returns a boolean': { tier: '1', source: 'function f(a, b) { return a < b }', calls: '[1, 2], [2, 1], [1, 1], [NaN, 1]' },
  'comparisons with NaN': {
    tier: '1', source: 'function f(a, b) { let n = 0; if (a < b) n += 1; if (!(a < b)) n += 2; if (a !== b) n += 4; if (a >= b) n += 8; if (a) n += 16; return n }',
    calls: '[1, 2], [2, 1], [1, 1], [NaN, 1], [NaN, NaN], [0, -0]',
  },
  'a constant that is 0 as an int32': { tier: '1', source: 'function f(a) { if (4294967296) return a; return -a }', calls: '[1], [2], [3], [4]' },
  'no return': { tier: '1', source: 'function f(a) { if (a > 2) return a }', calls: '[1], [2], [3], [4]' },
  'a block has its own variables': {
    tier: '1', source: 'function f(a) { let x = 1; { let x = a; x++ } for (let x = 5; x < 7; x++) a += x; return x + a }', calls: '[1], [2], [3], [4]',
  },
  'a variable before its declaration': { tier: '2', source: 'function f(a) { if (a > 2) x = 1; let x = a; return x }', calls: '[1], [2], [3], [1]' },
  'an assignment to a constant': { tier: '', source: 'function f(a) { const c = 1; if (a > 2) c = 2; return c }', calls: '[1], [2], [3], [4]' },
  'an index is computed once': {
    tier: '1', source: 'function f(t) { let i = 0; t[i++] += 5; t[i++] *= 3; return i }', calls: '[new Int32Array(3).fill(2)], [new Int32Array(3).fill(3)], [new Int32Array(3).fill(4)], [new Int32Array(3).fill(5)]',
  },
  'what a typed array makes of a number': {
    tier: '1', source: 'function f(t, v) { for (let i = 0; i < t.length; i++) t[i] = v * (i + 1); return t[1] }',
    calls: ['Uint8Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array'].map(type => `[new ${type}(3), 7]`).join(', '),
  },
  'numbers out of the range of a Uint8Array': {
    tier: '1', source: 'function f(t, v) { t[0] = v; t[1] = -v; t[2] = v * 1.5; return t[0] }',
    calls: '[new Uint8Array(3), 7], [new Uint8Array(3), 300], [new Uint8Array(3), 255.9], [new Uint8Array(3), 1e20], [new Uint8Array(3), NaN], [new Uint8Array(3), -Infinity]',
  },
  'a Uint32Array holds more than an int32': {
    tier: '1', source: 'function f(t, v) { t[0] = v; t[1] = t[0] + 1; return t[0] * 2 }',
    calls: '[new Uint32Array(2), 7], [new Uint32Array(2), 4294967295], [new Uint32Array(2), -1], [new Uint32Array(2), 2147483648]',
  },
  'an index with a fraction, below 0 or past the end': {
    tier: '1', source: 'function f(t, i) { t[i] = 9; return i + t[0] }',
    calls: '[new Float64Array(2), 0], [new Float64Array(2), 1], [new Float64Array(2), 0], [new Float64Array(2), 0.5], [new Float64Array(2), -1], [new Float64Array(2), 2], [new Float64Array(2), 4294967296]',
  },
  'stores are taken back before the interpreter starts again': {
    tier: '1', source: 'function f(t, n) { let s = 0; for (let i = 0; i < n; i++) { t[i] += 1; s += t[i + 1] } return s }',
    calls: '[new Int32Array(200), 3], [new Int32Array(200), 4], [new Int32Array(200), 5], [new Int32Array(200), 200], [new Int32Array(200), 90]',
  },
  'arguments of another type': {
    tier: '1', source: 'function f(a, b) { return a + b }', calls: "[1, 2], [2, 3], [3, 4], ['a', 1], [true, 1], [undefined, 1], [null, 1], [1n, 2n], [1]",
  },
  'what gives up often is compiled no more as fast code': {
    tier: '12', source: 'function f(a, b) { return a + b }', calls: `[1, 2], [2, 3], [3, 4], ${Array.from({ length: 12 }, (_, i) => `['s', ${i}]`).join(', ')}`,
  },
  'objects, strings and arrays': {
    tier: '2', source: "function f(o, list) { let s = ''; for (let i = 0; i < list.length; i++) { o['k' + i] = list[i] * 2; s += i + '_' } o.n++; return [s, o.k1, -o.n] }",
    calls: '[{ n: 1 }, [1, 2]], [{ n: 1.5 }, [3, 4]], [{ n: 7n }, [3, 4]], [{ n: 2147483647 }, [3, 1e300]], [{}, []]',
  },
  'errors with their message and line': {
    tier: '2', source: 'function f(o) {\n  const v = o.a\n  return v.b\n}', calls: '[{ a: { b: 1 } }], [{ a: 2 }], [{ a: {} }], [{}], [null]',
  },
  'integers of 32 bits as general code': {
    tier: '2', source: 'function f(o) { let s = o.s; for (let i = 0; i < 9; i++) { s = (s * 31 + i) | 0; s ^= s >>> 3; s = s % 1000 - i } return s }', calls: "[{ s: 1 }], [{ s: 2 }], [{ s: 3 }], [{ s: 1e12 }], [{ s: -0 }], [{ s: 'x' }], [{ s: 5n }]",
  },
}

const SHOW = `
const show = v => Object.is(v, -0) ? '-0' : v && typeof v === 'object' ? Object.prototype.toString.call(v) + Object.keys(v).map(k => k + '=' + show(v[k])) : typeof v + ' ' + String(v)
const outcome = (f, args) => { try { return show(f(...args)) } catch (e) { return 'throws ' + e.name + ': ' + e.message + e.stack } }
`

test('a compiled JavaScript function gives what the interpreter gives', { timeout: 120_000 }, async () => {
  const script = `${SHOW}
    const stats = () => require('node:jit').stats().functions, results = {}, tiers = {}
    ${Object.entries(SAME).map(([name, { source, calls }]) => `{
      const before = stats().length
      const f = ${source}
      results[${JSON.stringify(name)}] = [${calls}].map(args => [outcome(f, args), show(args)])
      tiers[${JSON.stringify(name)}] = stats().slice(before).filter(s => s.name === 'f').map(s => s.tier).join('')
    }`).join('\n')}
    console.log(JSON.stringify({ results, tiers }))`
  const interpreted = JSON.parse((await runJs(script, { env: { PWD: '/tmp', CHRONOLOG_JIT: '0' } })).stdout ?? '')
  const compiled = JSON.parse((await runJs(script, { env: { PWD: '/tmp', CHRONOLOG_JIT: 'eager' } })).stdout ?? '')
  assert.deepEqual(compiled.results, interpreted.results)
  assert.deepEqual(compiled.tiers, Object.fromEntries(Object.entries(SAME).map(([name, { tier }]) => [name, tier])))
  assert.deepEqual(new Set(Object.values(interpreted.tiers)), new Set(['']))
  // One of them by its values, so that both are not wrong alike
  assert.deepEqual(interpreted.results['a sign of zero'].map((r: string[]) => r[0]),
    ['number 1', 'number 0', 'number 1', '-0', '-0', 'number NaN', 'number 5', 'number 1'])
})

test('JavaScript loops compile by themselves and take less than a seventh of the fuel', { timeout: 120_000 }, async () => {
  const script = `
    function sum(n) { let s = 0; for (let i = 0; i < n; i++) s += i * 3 + 1; return s }
    function dot(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
    function fib(n) { return n <= 1 ? n : fib(n - 1) + fib(n - 2) }
    function names(o, n) { for (let i = 0; i < n; i++) o.last = 'n' + i; return o.last }
    function small(a, b) { return a * 2 + b }
    const a = Float64Array.from({ length: 5000 }, (_, i) => i / 4)
    let x = 0
    for (let i = 0; i < 200; i++) x = sum(5000) + dot(a, a)
    for (let i = 0; i < 1000; i++) x = small(x, i) % 1000
    const out = [x, fib(22), names({}, 9000), names({}, 9000), names({}, 9000)]
    console.log(JSON.stringify({ out, compiled: chronolog.jit.stats().functions.map(f => f.name + ' ' + f.tier) }))`
  const on = await runJs(script), again = await runJs(script)
  const off = await runJs(script, { args: ['node', '--no-jit', '-e', script] })
  assert.deepEqual([again.stdout, present(again.usage).wasmOps], [on.stdout, present(on.usage).wasmOps], 'every device compiles at the same call')
  const compiled = JSON.parse(on.stdout ?? ''), interpreted = JSON.parse(off.stdout ?? '')
  assert.deepEqual(compiled.out, interpreted.out)
  // `small` has not run often enough to be worth it
  assert.deepEqual(compiled.compiled, ['sum 1', 'dot 1', 'fib 1', 'names 2'])
  assert.deepEqual(interpreted.compiled, [])
  // A tenth until blocks cost nothing: that made the interpreter's dispatch four times cheaper, and compiled code less than twice
  assert.ok(present(off.usage?.wasmOps) > 7 * present(on.usage?.wasmOps), `${present(on.usage?.wasmOps)} compiled, ${present(off.usage?.wasmOps)} interpreted`)
})

test('a JavaScript program with more hot functions than a process loads libraries runs to its end', { timeout: 120_000 }, async () => {
  const script = `
    let x = 0
    for (let k = 0; k < 1100; k++) {
      const f = new Function('n', 'return n * 3 + ' + k)
      for (let i = 0; i < 4; i++) x = (x + f(i)) % 1000003
    }
    console.log(JSON.stringify([x, chronolog.jit.stats().functions.length]))`
  const interpreted = JSON.parse((await runJs(script, { env: { PWD: '/tmp', CHRONOLOG_JIT: '0' } })).stdout ?? '')
  assert.deepEqual(JSON.parse((await runJs(script, { env: { PWD: '/tmp', CHRONOLOG_JIT: 'eager' } })).stdout ?? ''), [interpreted[0], 512])
  assert.equal(interpreted[1], 0)
})

test('compiled JavaScript functions stay themselves and call what their names mean now', { timeout: 120_000 }, async () => {
  const script = `${SHOW}
    globalThis.twice = function (x) { return x * 2 }
    function half(x) { return x > 1 ? half(x / 2) + 1 : x }
    function root(x) { return Math.sqrt(x) + Math.floor(x / 2) }
    function uses(x) { return twice(x) + 1 }
    function Box(x) { this.x = x; return x + 1 }
    let depth = 0
    globalThis.deep = function (n) { depth = n; return deep(n + 1) + 1 }
    function kernel(n) { return n > 1e9 ? 0 : kernel(n + 1) + 1 }
    const out = [], log = (...v) => out.push(v.map(show).join())
    const source = root.toString()
    for (let i = 0; i < 5; i++) log(root(i), uses(i), half(i * 9), outcome(Box, [i]))
    log(root.toString() === source, root.name, root.length, Object.keys(root).length, new Box(3) instanceof Box, new Box(3).x)
    for (let i = 0; i < 4; i++) { try { deep(0) } catch (e) { log(e.name, e.message, depth) } }
    for (let i = 0; i < 4; i++) { try { log(kernel(0)) } catch (e) { log(e.name, e.message) } }
    const first = half
    half = x => 1000
    log(first(64))
    globalThis.twice = x => 'other' + x
    log(uses(4))
    const sqrt = Math.sqrt
    Math.sqrt = x => -x
    log(root(16))
    Math.sqrt = sqrt
    log(root(16))
    globalThis.Math = { sqrt: () => 5, floor: () => 6 }
    log(root(16))
    // The compiler is JavaScript too: it does not run what a program puts in the place of a built-in function
    const { map } = Array.prototype
    let seen = 0
    Array.prototype.map = function (...args) { seen++; return map.apply(this, args) }
    const late = x => x + 1
    for (let i = 0; i < 5; i++) late(i)
    const calls = seen
    Array.prototype.map = map
    log(calls)
    console.log(JSON.stringify({ out, compiled: require('node:jit').stats().functions.map(f => f.name + ' ' + f.tier) }))`
  const interpreted = JSON.parse((await runJs(script, { env: { PWD: '/tmp', CHRONOLOG_JIT: '0' } })).stdout ?? '')
  const compiled = JSON.parse((await runJs(script, { env: { PWD: '/tmp', CHRONOLOG_JIT: 'eager' } })).stdout ?? '')
  assert.deepEqual(compiled.out, interpreted.out)
  assert.deepEqual([...interpreted.out.slice(5, 6), ...interpreted.out.slice(14, 18), interpreted.out.at(-1)], [
    'boolean true,string root,number 1,number 0,boolean true,number 3', 'number 1001', 'string other41', 'number -8', 'number 12', 'number 0',
  ])
  assert.deepEqual(compiled.compiled, ['half 1', 'root 1', 'uses 2', 'fn_0 1', 'Box 2', '<anonymous> 2', 'kernel 1', 'kernel 2'])

  // The explicit call: the same checks, and what cannot be compiled exactly is refused
  const explicit = await runJs(`${SHOW}
    const jit = require('node:jit')
    if (jit !== chronolog.jit) throw new Error('another module')
    const helper = x => (Math.imul(x, 1103515245) + 12345) & 0x7fffffff
    const m = jit.compileAll({ helper: function helper(x) { return (Math.imul(x, 1103515245) + 12345) & 0x7fffffff }, chain: function chain(n, x) { for (let i = 0; i < n; i++) x = helper(x); return x } })
    let x = 42
    for (let i = 0; i < 200; i++) x = helper(x)
    const read = jit.compile(function read(t, i) { return t[i] }, { t: 'Uint8Array' }), t = Uint8Array.of(7, 8)
    const add = jit.compile((a, b) => a + b)
    const refused = f => { try { jit.compile(f); return 'compiled' } catch (e) { return e.message.split(':')[0] } }
    console.log(JSON.stringify([m.chain(200, 42) === x, show(read(t, 1)), show(read(t, 2)), show(add(1, 2)), show(add('a', 1)), show(add(1)),
      refused(a => { const c = 1; c = a; return c }), refused(o => o.x), refused(a => a ? a : 'none')]))`)
  assert.deepEqual(JSON.parse(explicit.stdout ?? ''), [true, 'number 8', 'undefined undefined', 'number 3', 'string a1', 'number NaN',
    'JS_JIT_UNSUPPORTED', 'JS_JIT_UNSUPPORTED', 'JS_JIT_UNSUPPORTED'])
})

test('Python compiles hot functions by itself, with the same results and a tenth of the work', { timeout: 180_000 }, async () => {
  const cold = await runPyProc('import sys; print([n for n in ("chronolog_jit", "chronolog_kernels", "dis") if n in sys.modules])')
  assert.equal((cold.stdout ?? '').trim(), '[]', 'the compiler is loaded with the first hot function')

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
  assert.equal(present(on.usage).wasmOps, present(again.usage).wasmOps)
  const compiled = JSON.parse(on.stdout ?? ''), interpreted = JSON.parse(off.stdout ?? '')
  assert.deepEqual(compiled.out, interpreted.out)
  assert.equal(interpreted.stats, null, 'CHRONOLOG_JIT=0 loads no compiler')
  assert.deepEqual(Object.keys(compiled.stats.functions).sort(), ['Tally.triangle', 'fib', 'total'], 'wave is called too seldom, and boom never returns')
  assert.ok(compiled.stats.runs >= 4, `calls that ran compiled to their end: ${compiled.stats.runs}`)
  const ratio = present(off.usage?.wasmOps) / present(on.usage?.wasmOps)
  assert.ok(ratio > 10, `${present(off.usage?.wasmOps)} instructions interpreted, ${present(on.usage?.wasmOps)} compiled (${ratio.toFixed(1)}x)`)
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
# The bound on what is compiled unasked: one more, and no third
had = jit.stats()['compiled']; jit._MAX_UNASKED = had + 1; jit.enable(2)
def more3(x): return x * 3 + 1
def more5(x): return x * 5 + 1
def more7(x): return x * 7 + 1
said += [[f(i) for i in range(4)][3] for f in (more3, more5, more7)]; jit.disable(); said.append(jit.stats()['compiled'] - had)
threading.Thread(target=lambda: (time.sleep(0.02), _thread.interrupt_main())).start()
try: spin(100000000); said.append('ran through')
except KeyboardInterrupt: said.append('interrupted')
print(json.dumps(said))
`)
  assert.deepEqual(JSON.parse(out), [8, 10, 12, 'mine', 2, 11, 3, 21, -4, [0, 'one'], [0, 'two'], [0, 1], [0, 2], [3, 2], true, 10, 16, 22, 1, 'interrupted'])
})

test('a Python prompt compiles a hot function; the next inputs, a reopened process and a replica run the compiled one', { timeout: 300_000 }, async t => {
  const g = await openJobOs(t, async cas => {
    const packages = await imagePythonPackages(cas)
    const { python } = pythonJobs('unused', 'unused')
    return { python: { ...python, descriptor: await putJobProgram(cas, pythonJobProgram(), { packages }), maxFuel: PYTHON_FUEL } }
  })
  const enter = async (line: string) => {
    const state = present(await g.send('py', line + '\r'))
    assert.equal(state.status, 'waiting', JSON.stringify(state).slice(-1500))
    return { said: plain(state.stdoutDelta), fuel: Number((state as { usage?: { wasmOps?: number } }).usage?.wasmOps ?? 0) }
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

test('general Python functions compiled on request do what the interpreter does, and stay the same objects', { timeout: 180_000 }, async () => {
  const program = `
import json, os, sys

class Ledger:
    def __init__(self, prefix):
        self.prefix = prefix
        self.count = 0
        self.seen = {}

    def record_batch(self, items, extra):
        out = {}
        for idx, name in enumerate(items):
            key = f"{self.prefix}:{name.strip().upper()}"
            val = self.seen.get(key, 0) + idx + extra
            self.seen[key] = val
            out[key] = val
            self.count += 1
        return out

def transform_records(rows, tag):
    totals = {}
    labels = []
    for row in rows:
        k = row["kind"].lower()
        v = row["val"] * 2 + 1
        totals[k] = totals.get(k, 0) + v
        labels.append(f"{tag}-{k}:{v}")
    return {"totals": totals, "labels": labels, "n": len(labels)}

def make_counter(step):
    def count_keys(words):
        d = {}
        for w in words:
            d[w] = d.get(w, 0) + step
        return d
    return count_keys

ledger = Ledger("acct")
orig_transform = transform_records
orig_method = Ledger.record_batch
counter = make_counter(3)
orig_counter = counter
if os.environ.get("CHRONOLOG_JIT") != "0":
    from chronolog_jit import jit
    for f in (transform_records, Ledger.record_batch, counter): jit(f)

rows = [{"kind": "Alpha", "val": 3}, {"kind": "Beta", "val": 5}, {"kind": "Alpha", "val": 7}]
results = []
for k in range(5):
    results.append(transform_records(rows, f"r{k}"))
    results.append(ledger.record_batch([" x ", "y", "x"], k))
    results.append(counter(["a", "b", "a", "c"]))

identity_ok = (
    transform_records is orig_transform
    and Ledger.record_batch is orig_method
    and counter is orig_counter
    and transform_records.__name__ == "transform_records"
)
jit = sys.modules.get("chronolog_jit")
funcs = {k: v["tier"] for k, v in jit.stats()["functions"].items()} if jit else {}
print(json.dumps({"results": results, "count": ledger.count, "identity": identity_ok, "funcs": funcs}))
`
  const on = await runPyProc(program)
  const off = await runPyProc(program, { env: { HOME: '/tmp', CHRONOLOG_JIT: '0' } })
  const compiled = JSON.parse(on.stdout ?? ''), interpreted = JSON.parse(off.stdout ?? '')
  assert.deepEqual(compiled.results, interpreted.results)
  assert.equal(compiled.count, interpreted.count)
  assert.equal(compiled.identity, true)
  assert.deepEqual(interpreted.funcs, {})
  assert.equal(compiled.funcs.transform_records, 2, `expected transform_records at Tier 2: ${JSON.stringify(compiled.funcs)}`)
  assert.equal(compiled.funcs['Ledger.record_batch'], 2, `expected Ledger.record_batch at Tier 2: ${JSON.stringify(compiled.funcs)}`)
  assert.equal(compiled.funcs['make_counter.<locals>.count_keys'], 2, `expected closure count_keys at Tier 2: ${JSON.stringify(compiled.funcs)}`)
})

test('general dynamic JavaScript functions compile via Tier 2 with objects, strings, arrays, constructors, and methods', { timeout: 120_000 }, async () => {
  const script = `
    class Bucket {
      constructor(tag) { this.tag = tag; this.total = 0 }
      add(v) { this.total += v; return this.tag + ':' + this.total }
    }
    function buildSummary(entries, prefix) {
      const b = new Bucket(prefix)
      const map = {}
      const out = []
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]
        const key = prefix + '_' + e.name.toUpperCase()
        map[key] = (map[key] || 0) + e.score
        out.push(b.add(e.score))
      }
      if ('drop' in map) delete map.drop
      return { total: b.total, keys: Object.keys(map).sort(), map, out }
    }
    const origToString = buildSummary.toString()
    const input = [{ name: 'a', score: 4 }, { name: 'b', score: 9 }, { name: 'a', score: 2 }]
    const results = []
    for (let i = 0; i < 5; i++) results.push(buildSummary(input, 'p' + i))
    const tiers = require('node:jit').stats().functions.filter(f => f.name === 'buildSummary').map(f => f.tier)
    console.log(JSON.stringify({ results, sameToString: buildSummary.toString() === origToString, tiers }))
  `
  const compiled = JSON.parse((await runJs(script, { env: { PWD: '/tmp', CHRONOLOG_JIT: 'eager' } })).stdout ?? '')
  const interpreted = JSON.parse((await runJs(script, { env: { PWD: '/tmp', CHRONOLOG_JIT: '0' } })).stdout ?? '')
  assert.deepEqual(compiled.results, interpreted.results)
  assert.equal(compiled.sameToString, true)
  assert.deepEqual(compiled.tiers, [2])
  assert.deepEqual(interpreted.tiers, [])
})

test('Python OSR accelerates a single top-level loop and a 1-call function loop with exact parity and >5x fuel reduction', { timeout: 180_000 }, async () => {
  const topLevelScript = `
import json, sys
s = 0
for i in range(1500000):
    s += i * 3 + 1
w = 0
k = 0
while k < 1000000:
    w += (k & 255) + 1
    k += 1
jit = sys.modules.get("chronolog_jit")
st = jit.stats() if jit else None
print(json.dumps({"s": s, "i": i, "w": w, "k": k, "osr": st and st["osr"], "osr_runs": st and st["osr_runs"]}))
`
  const [topOn, topOff] = [
    await runPyProc(topLevelScript),
    await runPyProc(topLevelScript, { env: { HOME: '/tmp', CHRONOLOG_JIT: '0' } }),
  ]
  const topCompiled = JSON.parse(topOn.stdout ?? ''), topInterp = JSON.parse(topOff.stdout ?? '')
  assert.deepEqual(
    [topCompiled.s, topCompiled.i, topCompiled.w, topCompiled.k],
    [topInterp.s, topInterp.i, topInterp.w, topInterp.k],
  )
  assert.ok(topCompiled.osr >= 2 && topCompiled.osr_runs >= 2, `expected top-level OSR: ${topOn.stdout}`)
  assert.equal(topInterp.osr, null)
  const topRatio = present(topOff.usage?.wasmOps) / present(topOn.usage?.wasmOps)
  assert.ok(topRatio > 5, `Python top-level OSR fuel ratio ${topRatio.toFixed(1)}x (${present(topOn.usage?.wasmOps)} vs ${present(topOff.usage?.wasmOps)})`)

  const singleCallScript = `
import json, sys
def compute_once(n):
    acc = 0
    for i in range(n):
        acc += i * 5 - 2
    j = 0
    while j < n // 2:
        acc += j & 15
        j += 1
    return acc, i, j

res = compute_once(1500000)
jit = sys.modules.get("chronolog_jit")
st = jit.stats() if jit else None
print(json.dumps({"res": list(res), "osr": st and st["osr"], "osr_runs": st and st["osr_runs"]}))
`
  const [fnOn, fnOff] = [
    await runPyProc(singleCallScript),
    await runPyProc(singleCallScript, { env: { HOME: '/tmp', CHRONOLOG_JIT: '0' } }),
  ]
  const fnCompiled = JSON.parse(fnOn.stdout ?? ''), fnInterp = JSON.parse(fnOff.stdout ?? '')
  assert.deepEqual(fnCompiled.res, fnInterp.res)
  assert.ok(fnCompiled.osr >= 2 && fnCompiled.osr_runs >= 2, `expected 1-call function OSR: ${fnOn.stdout}`)
  const fnRatio = present(fnOff.usage?.wasmOps) / present(fnOn.usage?.wasmOps)
  assert.ok(fnRatio > 5, `Python 1-call OSR fuel ratio ${fnRatio.toFixed(1)}x (${present(fnOn.usage?.wasmOps)} vs ${present(fnOff.usage?.wasmOps)})`)
})

// A loop that is compiled while it runs shares its variables with the rest of the program
const PY_LOOPS: Record<string, { source: string, says: string }> = {
  'a function that a module\'s loop calls sees and sets its globals': { says: '1000 1000 999', source: `
n = 0; seen = 0
def bump():
    global n, seen
    n += 1; seen = i
for i in range(1000):
    bump(); last = n
print(last, n, seen)` },
  'an exception leaves the variables as they were at it': { says: '500 501 501 1', source: `
import sys
def f(a):
    s = 0
    for i in range(1000):
        s += 1; a.append(i); 1 // (500 - i)
a = []
try: f(a)
except ZeroDivisionError as e:
    t = e.__traceback__.tb_next; v = t.tb_frame.f_locals
    depth = 0
    while t: depth += 1; t = t.tb_next
    print(v['i'], v['s'], len(a), depth)` },
  'a list that grows in place grows once a turn': { says: '1000', source: `
def f(n):
    out = []; i = 0
    while i < n:
        out += [i]; i += 1
    return len(out)
print(f(1000))` },
  'the iterator goes on after a loop that was left': { says: '[101, 102, 103] 4950', source: `
def f():
    it = iter(range(200)); t = 0
    for x in it:
        if x == 100: break
        t += x
    return list(it)[:3], t
print(*f())` },
  'a variable that is deleted and set again': { says: '200', source: `
def f():
    a = 0; i = 0
    while i < 200:
        a = i; del a; a = i
        i += 1
    return i
print(f())` },
  'the same code with other globals': { says: '200 400 300 600', source: `
c = compile("s=0\\nfor i in range(200): s += k()", "m", "exec"); d = compile("s=0\\nfor i in range(100): s += k", "m", "exec"); out = []
for k in (lambda: 1), (lambda: 2): g = {"k": k}; exec(c, g); out.append(g["s"])
for k in 3, 6: g = {"k": k}; exec(d, g); out.append(g["s"])
print(*out)` },
  // Loading the compiler puts modules there, which ends such a loop with a RuntimeError
  'over the modules that are loaded': { says: '100 True 499500', source: `
import sys
for half in "ab": sys.modules.update({half + str(i): sys for i in range(50)})
seen = 0
for name in sys.modules:
    if len(name) < 4 and name[0] in "ab" and name[1:].isdigit(): seen += 1
again = sum(1 for name in sys.modules) == len(sys.modules)
s = 0
for i in range(1000): s += i
print(seen, again, s)` },
  // Each kind of compiled code is a module of its own, which Python puts there when it is first compiled
  'over the modules that are loaded, with the compiler among them': { says: 'True 0 0 499500', source: `
import sys
def total(n):
    t = 0
    for i in range(n): t += i
    return t
total(10); total(10); total(10)
sys.modules.update({"zz" + str(i): sys for i in range(200)})
def first(name): return name.split(".")[0]
def called(): return [name for name in sys.modules if first(name) == "none"]
loaded = {name for name in sys.modules}
found = [name for name in sys.modules if name.split(".")[0] == "none"]
print({name for name in sys.modules} == loaded, len(found), len(called()), total(1000))` },
  'while a test has put others in the place of what the compiler calls': { says: '0 0 0 0 89700 124750 134550', source: `
from unittest import mock
def work(n):
    t = 0
    for i in range(n): t += i * 2
    return t
def other(n):
    t = 0
    for i in range(n): t += i * 3
    return t
with mock.patch("builtins.open", mock.mock_open(read_data=b"x")) as o, mock.patch("os.replace") as r, mock.patch("os.mkdir") as m, mock.patch("os.getpid", return_value=7) as p:
    got = [work(300) for _ in range(6)]
    s = 0
    for i in range(500): s += i
print(o.call_count, r.call_count, m.call_count, p.call_count, got[-1], s, [other(300) for _ in range(6)][-1])` },
  'after the loaded modules were put back to what they were': { says: 'True 89700 134550', source: `
import sys
from unittest import mock
def work(n):
    t = 0
    for i in range(n): t += i * 2
    return t
def other(n):
    t = 0
    for i in range(n): t += i * 3
    return t
with mock.patch.dict(sys.modules, {"zz": sys}):
    a = [work(300) for _ in range(4)][-1]
    first = sys.modules.get("chronolog_jit")
b = [other(300) for _ in range(4)][-1]
print(first is sys.modules.get("chronolog_jit"), a, b)` },
  'a fault in the compiler leaves the code to the interpreter': { says: '89700 124750', source: `
import chronolog_jit, chronolog_kernels
own = {}
exec(compile("def broken(*a, **k): raise KeyError('inside the compiler')", "/pkg/python3/lib/python3.13/chronolog_broken.py", "exec"), own)
chronolog_kernels.compile_kernels = chronolog_jit._compile_general = own["broken"]
def work(n):
    t = 0
    for i in range(n): t += i * 2
    return t
a = [work(300) for _ in range(6)][-1]
s = 0
for i in range(500): s += i
print(a, s)` },
  'what a signal handler raises while something is compiled arrives': { says: 'True', source: `
import signal, chronolog_hot, chronolog_jit
class Stop(Exception): pass
def handler(*_): raise Stop
signal.signal(signal.SIGUSR1, handler)
before = chronolog_jit.tier_up
def during(code, frame):
    signal.raise_signal(signal.SIGUSR1)
    return before(code, frame)
chronolog_jit.tier_up = during
def work(n):
    t = 0
    for i in range(n): t += i
    return t
stopped = False
try: work(300); work(300); work(300)
except Stop: stopped = True
print(stopped == chronolog_hot.is_enabled())` },
}
test('hot Python functions that work on objects are seen by whoever asks for the caller, and loading the compiler is left to what calculates', { timeout: 120_000 }, async () => {
  const program = `
import logging, sys, traceback, warnings
logging.basicConfig(stream=sys.stdout, format="%(funcName)s:%(lineno)d %(message)s", level=logging.INFO)
warnings.simplefilter("always")
warnings.showwarning = lambda m, c, f, line, *a: print("warned at", line)
def names(): return [f.name for f in traceback.extract_stack()][:-1]
def old(): warnings.warn("old", stacklevel=2)
def work(items):
    n = 0
    for x in items:
        n += len(x)
    logging.info("sum %d", n)
    old()
    return names()
def fails(items):
    last = None
    for x in items: last = x.y
    return last
for _ in range(5): print(work(["a", "bc"]))
for k in range(5):
    try: fails([k])
    except AttributeError as e: print(sorted(e.__traceback__.tb_next.tb_frame.f_locals))
seen = {}
for k in range(300): seen[str(k)] = work
print(len(seen), "chronolog_jit" in sys.modules)
def letters(words):
    n = 0
    for w in words: n += len(w)
    return n
print([letters(["a", "bc"]) for _ in range(5)], "chronolog_jit" in sys.modules)
exec("s = 0\\nfor k in range(300): s += k")
print(s, "chronolog_jit" in sys.modules)`
  const lines = [...Array(5).fill(["work:12 sum 3", 'warned at 13', "['<module>', 'work']"]).flat(), ...Array(5).fill("['items', 'last', 'x']"), '300 False', '[3, 3, 3, 3, 3] False', '44850 True']
  assert.deepEqual(present((await runPyProc(program)).stdout).trim().split('\n'), lines)
})

for (const [name, { source, says }] of Object.entries(PY_LOOPS)) {
  test(`Python loops compiled while they run: ${name}`, { timeout: 120_000 }, async () => {
    for (const env of [{ HOME: '/tmp' }, { HOME: '/tmp', CHRONOLOG_JIT: '0' }] as Record<string, string>[]) assert.equal(present((await runPyProc(source, { env })).stdout).trim(), says, JSON.stringify(env))
  })
}

const JS_LOOPS: Record<string, { source: string, says: string }> = {
  'each function has its own, also where a freed one was': { says: '0,1000,2000,3000,4000,5000,6000,7000,8000,9000,10000,11000', source: `
const out = []
for (let k = 0; k < 12; k++) out.push((0, eval)('var s = 0; for (var i = 0; i < 1000; i++) s += ' + k + '; s'))
console.log(out.join())` },
  'operators that throw keep nothing': { says: '3000 true', source: `
function f(o) { 'use strict'; delete o.length }
function g(o) { return 'x' in o }
function h(o) { return o instanceof 3 }
let thrown = 0
const refs = []
for (const run of [f, g, h]) for (let i = 0; i < 1000; i++) { const o = run === g ? 'text' + i : [i]; if (i % 100 === 0 && run !== g) refs.push(new WeakRef(o)); try { run(o) } catch { thrown++ } }
setTimeout(() => { globalThis.gc?.(); console.log(thrown, refs.filter(r => r.deref()).length <= 2) }, 0)` },
}
for (const [name, { source, says }] of Object.entries(JS_LOOPS)) {
  test(`JavaScript compiled while it runs: ${name}`, { timeout: 120_000 }, async () => {
    for (const CHRONOLOG_JIT of ['1', 'eager', '0']) assert.equal(present((await runJs(source, { env: { PWD: '/tmp', CHRONOLOG_JIT } })).stdout).trim(), says, CHRONOLOG_JIT)
  })
}

test('JavaScript OSR accelerates a single top-level loop and a 1-call function loop with exact parity and >5x fuel reduction', { timeout: 120_000 }, async () => {
  const topLevelScript = `
    let s = 0
    for (let i = 0; i < 1500000; i++) s += i * 3 + 1
    let w = 0, k = 0
    while (k < 1000000) { w += (k & 255) + 1; k++ }
    const st = chronolog.jit.stats()
    console.log(JSON.stringify({ s, w, k, osr: st.osr, osrLoops: st.osrLoops }))
  `
  const [topOn, topOff] = [
    await runJs(topLevelScript),
    await runJs(topLevelScript, { env: { PWD: '/tmp', CHRONOLOG_JIT: '0' } }),
  ]
  const topCompiled = JSON.parse(topOn.stdout ?? ''), topInterp = JSON.parse(topOff.stdout ?? '')
  assert.deepEqual([topCompiled.s, topCompiled.w, topCompiled.k], [topInterp.s, topInterp.w, topInterp.k])
  assert.ok(topCompiled.osr >= 2, `expected JS top-level OSR: ${topOn.stdout}`)
  assert.equal(topInterp.osr, 0)
  const topRatio = present(topOff.usage?.wasmOps) / present(topOn.usage?.wasmOps)
  assert.ok(topRatio > 5, `JS top-level OSR fuel ratio ${topRatio.toFixed(1)}x (${present(topOn.usage?.wasmOps)} vs ${present(topOff.usage?.wasmOps)})`)

  const singleCallScript = `
    function computeOnce(n) {
      let acc = 0
      for (let i = 0; i < n; i++) acc += i * 5 - 2
      let j = 0
      while (j < (n >> 1)) { acc += j & 15; j++ }
      return [acc, j]
    }
    const res = computeOnce(1500000)
    const st = chronolog.jit.stats()
    console.log(JSON.stringify({ res, osr: st.osr, osrLoops: st.osrLoops }))
  `
  const [fnOn, fnOff] = [
    await runJs(singleCallScript),
    await runJs(singleCallScript, { env: { PWD: '/tmp', CHRONOLOG_JIT: '0' } }),
  ]
  const fnCompiled = JSON.parse(fnOn.stdout ?? ''), fnInterp = JSON.parse(fnOff.stdout ?? '')
  assert.deepEqual(fnCompiled.res, fnInterp.res)
  assert.ok(fnCompiled.osr >= 2, `expected JS 1-call function OSR: ${fnOn.stdout}`)
  assert.equal(fnInterp.osr, 0)
  const fnRatio = present(fnOff.usage?.wasmOps) / present(fnOn.usage?.wasmOps)
  assert.ok(fnRatio > 5, `JS 1-call OSR fuel ratio ${fnRatio.toFixed(1)}x (${present(fnOn.usage?.wasmOps)} vs ${present(fnOff.usage?.wasmOps)})`)
})

test('CHRONOLOG_PROVING=1 disables JIT and runs both Python and JS cleanly without dlopen or warnings', { timeout: 120_000 }, async () => {
  const pyCode = `
import json, sys
def total(n):
    s = 0
    for i in range(n):
        s += i * 2 + 1
    return s
out = [total(5), total(10), total(500)]
s = 0
for i in range(500):
    s += i
print(json.dumps({"out": out, "s": s, "jit_loaded": "chronolog_jit" in sys.modules}))
`
  const pyRes = await runPyProc(pyCode, { env: { HOME: '/tmp', CHRONOLOG_PROVING: '1' } })
  assert.equal(pyRes.stderr, '', 'CHRONOLOG_PROVING=1 must emit zero Python stderr warnings')
  assert.deepEqual(JSON.parse(pyRes.stdout ?? ''), { out: [25, 100, 250000], s: 124750, jit_loaded: false })

  const jsCode = `
    function sum(n) { let s = 0; for (let i = 0; i < n; i++) s += i * 2 + 1; return s }
    let top = 0
    for (let i = 0; i < 500; i++) top += i
    const out = [sum(5), sum(10), sum(500), top]
    const st = chronolog.jit.stats()
    console.log(JSON.stringify({ out, enabled: chronolog.jit.isEnabled(), compiled: st.compiled, osr: st.osr }))
  `
  const jsRes = await runJs(jsCode, { env: { PWD: '/tmp', CHRONOLOG_PROVING: '1', CHRONOLOG_JIT: 'eager' } })
  assert.equal(jsRes.stderr, '', 'CHRONOLOG_PROVING=1 must emit zero JS stderr warnings')
  assert.deepEqual(JSON.parse(jsRes.stdout ?? ''), { out: [25, 100, 250000, 124750], enabled: false, compiled: 0, osr: 0 })
})
