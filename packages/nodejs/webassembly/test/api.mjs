// SPDX-License-Identifier: MIT
// api.mjs <directory with api.wasm> [only this test]: the JavaScript interface; the same must pass in any Node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const bytes = readFileSync(join(process.argv[2], 'api.wasm')); let passed = 0, failed = 0
const only = process.argv[3], test = async (name, f) => { if (only && name !== only) return; try { await f(); passed++ } catch (e) { failed++; console.log(`FAILED ${name}: ${e?.stack ?? e}`) } }
const thrown = (f) => { try { f() } catch (e) { return e } assert.fail('nothing was thrown') }
const logged = [], env = {
  log: (...a) => { logged.push(a) }, twice: (x) => x * 2, pair: () => [1, 2.5], big: (x) => x * 2n, fail: () => {}, limit: 42, jstag: WebAssembly.JSTag
}
const module = new WebAssembly.Module(bytes), make = (more) => new WebAssembly.Instance(module, { env: { ...env, ...more } }), x = make().exports

await test('the namespace', () => {
  assert.equal(Object.prototype.toString.call(WebAssembly), '[object WebAssembly]')
  assert.equal(Object.prototype.toString.call(module), '[object WebAssembly.Module]')
  assert.ok(Object.isFrozen(x)); assert.equal(Object.getPrototypeOf(x), null)
  assert.ok(new WebAssembly.CompileError('a') instanceof Error); assert.equal(String(new WebAssembly.LinkError('a')), 'LinkError: a')
  assert.ok(WebAssembly.RuntimeError('a') instanceof WebAssembly.RuntimeError)
  assert.throws(() => WebAssembly.Module(bytes), TypeError)
})
await test('modules', () => {
  assert.equal(WebAssembly.validate(bytes), true); assert.equal(WebAssembly.validate(new Uint8Array([0, 1, 2])), false)
  assert.throws(() => new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 2, 0, 0, 0])), WebAssembly.CompileError)
  assert.throws(() => new WebAssembly.Module('text'), TypeError); assert.throws(() => new WebAssembly.Module(), TypeError)
  assert.deepEqual(WebAssembly.Module.imports(module)[0], { module: 'env', name: 'log', kind: 'function' })
  assert.deepEqual(WebAssembly.Module.exports(module).slice(0, 2), [{ name: 'memory', kind: 'memory' }, { name: 'table', kind: 'table' }])
  const custom = new Uint8Array([...bytes, 0, 4, 1, 0x61, 7, 8]); assert.deepEqual(WebAssembly.Module.customSections(new WebAssembly.Module(custom), 'a').map((b) => [...new Uint8Array(b)]), [[7, 8]])
})
await test('linking', () => {
  assert.throws(() => new WebAssembly.Instance(module), TypeError); assert.throws(() => new WebAssembly.Instance(module, {}), TypeError)
  assert.throws(() => make({ twice: 5 }), WebAssembly.LinkError); assert.throws(() => make({ limit: 'a' }), WebAssembly.LinkError); assert.throws(() => make({ limit: 1n }), WebAssembly.LinkError)
  assert.throws(() => make({ twice: x.pair }), WebAssembly.LinkError)
  assert.equal(make({ limit: new WebAssembly.Global({ value: 'i32' }, 9) }).exports.limit(), 9)
  assert.equal(make({ twice: x.add1 }).exports.call(1, 4), 5)
})
await test('calls', () => {
  assert.equal(x.add1(1), 2); assert.equal(x.add1('41'), 42); assert.equal(x.add1(), 1); assert.equal(x.add1(2 ** 32 + 5.7), 6); assert.equal(x.add1({ valueOf: () => 3 }), 4); assert.equal(x.add1(-(2 ** 31) - 1), -(2 ** 31))
  assert.equal(x.add1(2147483647), -2147483648); assert.throws(() => x.add1(1n), TypeError); assert.throws(() => x.add1(Symbol('a')), TypeError)
  assert.equal(x.big(5n), 11n); assert.equal(x.big('7'), 15n); assert.throws(() => x.big(5), TypeError); assert.equal(x.big(2n ** 64n + 1n), 3n)
  assert.deepEqual(x.pair(), [3.5, 7]); assert.equal(x.limit(), 42); assert.equal(x.call(1, 21), 42)
  assert.throws(() => x.vector(1), TypeError); assert.equal(x.add1.length, 1); assert.equal(x.add1.name, String(+x.add1.name)); assert.throws(() => new x.add1(), TypeError)
  const o = {}; x.log(o); assert.deepEqual(logged.pop(), [-1, -2n, 1.5, 2.5, o]); x.log(undefined); assert.equal(logged.pop()[4], undefined)
})
await test('references', () => {
  const o = { a: 1 }; assert.deepEqual(x.same(o, null), [o, null]); assert.equal(x.same(o, x.add1)[0], o); assert.equal(x.same(5, x.add1)[1], x.add1); assert.throws(() => x.same(o, () => 1), TypeError)
  for (const v of ['s', 5, 5n, undefined, Symbol.iterator, null, true]) assert.equal(x.same(v, null)[0], v)
  assert.equal(x.add1, x.table.get(0)); assert.equal(x.table.length, 4); assert.equal(x.table.get(2), null); x.table.set(2, x.add1again); assert.equal(x.call(2, 4), 5); assert.equal(x.table.get(1)(8), 16)
  assert.throws(() => x.table.set(2, () => 1), TypeError); assert.throws(() => x.table.get(9), RangeError); assert.throws(() => x.table.set(9, null), RangeError)
  assert.equal(x.table.grow(2, x.add1), 4); assert.equal(x.call(5, 9), 10); x.things.set(1, o); assert.equal(x.things.get(1), o); assert.equal(x.things.get(0), null)
  const t = new WebAssembly.Table({ element: 'externref', initial: 2, maximum: 3 }, 'q'); assert.equal(t.get(1), 'q'); assert.equal(t.grow(1), 2); assert.equal(t.get(2), undefined); assert.throws(() => t.grow(1), RangeError)
  const f = new WebAssembly.Table({ element: 'anyfunc', initial: 1 }); assert.equal(f.get(0), null); f.set(0, x.add1); f.set(0); assert.equal(f.get(0), null)
})
await test('memories', () => {
  const m = make().exports, b = m.memory.buffer; assert.equal(b, m.memory.buffer); assert.equal(Buffer.from(b, 8, 5).toString(), 'hello'); new Uint32Array(b)[0] = 77; assert.equal(m.load(0), 77)
  assert.equal(m.grow(1), 1); assert.equal(b.byteLength, 0); assert.equal(m.memory.buffer.byteLength, 131072); assert.equal(new Uint32Array(m.memory.buffer)[0], 77)
  const c = m.memory.buffer; assert.equal(m.memory.grow(2), 2); assert.equal(c.byteLength, 0); assert.equal(m.load(0), 77); assert.throws(() => m.memory.grow(100), RangeError); assert.equal(m.grow(100), -1)
  assert.throws(() => m.load(65536 * 4 - 3), WebAssembly.RuntimeError); assert.equal(m.load(65536 * 4 - 4), 0)
  const n = new WebAssembly.Memory({ initial: 0 }); assert.equal(n.buffer.byteLength, 0); n.grow(1); assert.equal(n.buffer.byteLength, 65536)
  assert.throws(() => new WebAssembly.Memory({ initial: 2, maximum: 1 }), RangeError); assert.throws(() => new WebAssembly.Memory({}), TypeError); assert.throws(() => new WebAssembly.Memory({ initial: -1 }), TypeError)
  const s = new WebAssembly.Memory({ initial: 1, maximum: 3, shared: true }); assert.ok(s.buffer instanceof SharedArrayBuffer); const a = new Int32Array(s.buffer); a[1] = 5; s.grow(1); assert.equal(s.buffer.byteLength, 131072); assert.equal(new Int32Array(s.buffer)[1], 5); assert.equal(a.length, 16384)
})
await test('globals', () => {
  assert.equal(x.count.value, 5n); x.count.value = 9n; assert.equal(x.count.value, 9n); assert.equal(+x.pi.valueOf(), 3.25); assert.throws(() => { x.pi.value = 1 }, TypeError); assert.throws(() => { x.count.value = 1 }, TypeError)
  const g = new WebAssembly.Global({ value: 'f32', mutable: true }, 1.1); assert.equal(g.value, Math.fround(1.1)); g.value = '2'; assert.equal(g.value, 2); assert.equal(new WebAssembly.Global({ value: 'i64' }).value, 0n)
  assert.equal(new WebAssembly.Global({ value: 'externref' }, g).value, g); assert.throws(() => new WebAssembly.Global({ value: 'x' }), TypeError)
})
await test('traps', () => {
  const e = thrown(x.trap); assert.ok(e instanceof WebAssembly.RuntimeError); assert.equal(e.message, 'unreachable')
  assert.equal(thrown(() => x.div(1, 0)).message, 'divide by zero'); assert.equal(thrown(() => x.div(-(2 ** 31), -1)).message, 'divide result unrepresentable')
  assert.equal(thrown(() => x.call(3, 1)).message, 'null function or function signature mismatch'); assert.equal(thrown(() => x.call(99, 1)).message, 'table index is out of bounds')
  const deep = thrown(() => x.deep(0)); assert.ok(deep instanceof RangeError); assert.equal(deep.message, 'Maximum call stack size exceeded'); assert.equal(x.add1(1), 2)
})
await test('exceptions of scripts pass', () => {
  class Mine extends Error {} const e = new Mine('m'), from = make({ fail: () => { throw e } }).exports
  assert.equal(thrown(from.fail), e); assert.equal(from.catchall(), 1); assert.equal(from.catchjs(), e); assert.equal(thrown(from.catchtag), e); assert.equal(thrown(make({ fail: () => { throw undefined } }).exports.fail), undefined)
  const inner = make({ fail: () => x.trap() }).exports; assert.ok(thrown(inner.catchall) instanceof WebAssembly.RuntimeError) // a trap is for no handler
  const again = make({ fail: () => { try { x.trap() } catch {} } }).exports; assert.equal(again.catchall(), 0)
})
await test('exceptions of modules', () => {
  const o = {}, e = thrown(() => x.throw(7, o)); assert.ok(e instanceof WebAssembly.Exception); assert.ok(e.is(x.tag)); assert.equal(e.getArg(x.tag, 0), 7); assert.equal(e.getArg(x.tag, 1), o)
  const t = new WebAssembly.Tag({ parameters: ['i32', 'i64'] }); assert.ok(!e.is(t)); assert.throws(() => e.getArg(t, 0), TypeError); const f = new WebAssembly.Exception(t, [1, 2n]); assert.equal(f.getArg(t, 1), 2n)
  const back = make({ fail: () => x.throw(3, 'v') }).exports; assert.equal(back.catchall(), 1); assert.equal(back.catchjs, back.catchjs)
  let made; const own = make({ fail: () => { throw made } }).exports; made = new WebAssembly.Exception(own.tag, [4, 'z']); assert.deepEqual(own.catchtag(), [4, 'z']); assert.equal(thrown(own.fail), made)
})
await test('promises', async () => {
  const r = await WebAssembly.instantiate(bytes, { env }); assert.ok(r.module instanceof WebAssembly.Module); assert.equal(r.instance.exports.add1(4), 5)
  assert.equal((await WebAssembly.instantiate(module, { env })).exports.add1(4), 5); assert.ok(await WebAssembly.compile(bytes) instanceof WebAssembly.Module)
  await assert.rejects(WebAssembly.compile(new Uint8Array(3)), WebAssembly.CompileError); await assert.rejects(WebAssembly.instantiate(bytes), TypeError); await assert.rejects(WebAssembly.instantiate(bytes, { env: { ...env, twice: 1 } }), WebAssembly.LinkError)
  const response = new Response(bytes, { headers: { 'content-type': 'application/wasm' } }); assert.equal((await WebAssembly.instantiateStreaming(response, { env })).instance.exports.add1(1), 2)
  await assert.rejects(WebAssembly.compileStreaming(new Response(bytes)), TypeError)
})
await test('streamed chunks', async () => {
  const wasm = { headers: { 'content-type': 'application/wasm' } }
  const streamed = (pull, cancel) => new Response(new ReadableStream({ pull, cancel }), wasm)
  let at = 0
  const pieces = streamed((c) => { c.enqueue(bytes.subarray(at, at += 7)); if (at >= bytes.length) c.close() })
  assert.deepEqual(WebAssembly.Module.exports(await WebAssembly.compileStreaming(pieces)), WebAssembly.Module.exports(module))
  let pulls = 0, cancelled = false
  const text = streamed((c) => { c.enqueue(++pulls === 1 ? bytes.slice(0, 7) : 'text') }, () => { cancelled = true })
  await assert.rejects(WebAssembly.compileStreaming(text), { code: 'ERR_INVALID_ARG_TYPE' }); assert.ok(cancelled); assert.ok(pulls < 10)
  // Node on Linux reads a detached buffer as no bytes and fails at the end of the stream; here it fails at once
  let sent = 0
  const gone = streamed((c) => { const b = new Uint8Array(8); b.buffer.transfer(); c.enqueue(b); if (++sent === 100) c.close() })
  await assert.rejects(WebAssembly.compileStreaming(gone))
})
await test('instances of one module are apart', () => {
  const a = make().exports, b = make().exports; a.count.value = 1n; assert.equal(b.count.value, 5n); new Uint8Array(a.memory.buffer)[0] = 1; assert.equal(b.load(0), 0); assert.notEqual(a.add1, b.add1); a.table.set(3, b.add1); assert.equal(a.call(3, 1), 2)
})
console.log(`${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0
