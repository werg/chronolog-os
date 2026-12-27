// The value format: v8.serialize gives Node's bytes and reads them back, structuredClone keeps the same, what cannot be
// cloned is refused in V8's words, and damaged input throws. Run with --print, the lines are to be compared with Node's.
const assert = require('assert'), v8 = require('v8'), { createHash } = require('crypto'), { MessageChannel, receiveMessageOnPort } = require('worker_threads');
const print = process.argv.includes('--print'), out = createHash('sha256'), say = (line) => { out.update(line + '\n'); if (print) console.log(line); };

const hidden = Symbol('s'), fixed = (e) => (e.stack = 'at here', e);
class Point { #secret = 1; constructor() { this.x = 1; this.y = 2; } get z() { return 3; } }
const shared = { s: 1 }, loop = { name: 'loop' }; loop.self = loop; loop.list = [loop, shared, shared];
const causeLoop = fixed(new Error('round')); causeLoop.cause = causeLoop;
const withProps = [1, 2, 3]; withProps.extra = 'e'; withProps[-1] = 0;
const holes = [1, , 3], ahead = new Array(5), longer = [1, 2]; longer.length = 10; ahead[3] = 'x';
const resizable = new ArrayBuffer(4, { maxByteLength: 16 }); new Uint8Array(resizable).set([1, 2, 3, 4]);
const bytes = new Uint8Array(32).map((_, i) => i * 7).buffer;
const values = {
  undefined, null: null, true: true, false: false, zero: 0, minus0: -0, one: 1, minus1: -1, smi: 2 ** 30, int: 2 ** 31 - 1, low: -(2 ** 31), over: 2 ** 31, u32: 2 ** 32, frac: 1.5, nan: NaN, inf: -Infinity,
  big0: 0n, big1: 1n, bigm: -1n, big63: 2n ** 63n, big64: 2n ** 64n, bigm64: -(2n ** 64n), big32: 2n ** 32n - 1n, bigm31: -(2n ** 31n), huge: -(7n ** 200n),
  empty: '', ascii: 'abc', latin: 'é ü ÿ', euro: '€', emoji: 'a😀b', long: 'x'.repeat(300), longWide: '€'.repeat(100), odd: ['a', '€€'], even: ['ab', '€'], rope: 'left side '.repeat(20) + 'right',
  object: { a: 1, b: 'two', c: [3] }, keys: { b: 1, 10: 'ten', 2: 'two', a: 2, '01': 3, '-1': 4, 4294967294: 5, 4294967295: 6, 2147483648: 7, 'é': 8, '€': 9 }, hidden: Object.defineProperty({ [hidden]: 1, seen: 2 }, 'unseen', { value: 3 }),
  getter: { get a() { return 1; }, b: 2 }, nullProto: Object.assign(Object.create(null), { a: 1 }), point: new Point(), proto: JSON.parse('{"__proto__":{"a":1},"b":2}'), prototype: Object.create({ inherited: 1 }),
  array: [1, 2, 3], doubles: [1.5, 2, -0, NaN], mixed: [1, 'a', null, undefined, {}], emptyArray: [], nested: [[[]], [[1]]], holes, ahead, longer, withProps,
  date: new Date(0), badDate: new Date(NaN), numberObject: Object(5.5), intObject: Object(5), trueObject: Object(true), falseObject: Object(false), bigObject: Object(-3n), stringObject: Object('s€'),
  regexp: /a\/b/gimsuy, slash: new RegExp('a/b\n'), noRegexp: new RegExp(''), sets: /x/v, indices: /x/dg,
  map: new Map([[1, 'a'], [{ k: 1 }, new Set([2])]]), emptyMap: new Map(), set: new Set([1, 'two', shared, shared]), subMap: new (class extends Map {})([[1, 2]]), loop, twice: [shared, shared], causeLoop,
  buffer: bytes, emptyBuffer: new ArrayBuffer(0), resizable,
  error: fixed(new Error('boom')), range: fixed(new RangeError('r')), type: fixed(new TypeError('t€')), syntax: fixed(new SyntaxError('s')), reference: fixed(new ReferenceError('r')), evalError: fixed(new EvalError('e')), uri: fixed(new URIError('u')),
  cause: fixed(new Error('outer', { cause: fixed(new TypeError('inner')) })), causeValue: fixed(new Error('o', { cause: 'why' })), named: fixed(Object.assign(new Error('n'), { name: 'Mine' })), renamed: fixed(Object.assign(new Error('n'), { name: 'TypeError' })),
  bare: fixed(new Error()), own: fixed(new (class Mine extends RangeError {})('sub')), extraProps: fixed(Object.assign(new Error('x'), { code: 'E' })), noStack: Object.assign(new Error('q'), { stack: undefined }), aggregate: fixed(new AggregateError([1], 'ag')),
};
for (const T of ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'])
  values[T] = new globalThis[T](bytes, 8, 2), values[T + 'All'] = new globalThis[T](bytes.slice(0, 16));
Object.assign(values, { dataView: new DataView(bytes, 3, 5), pair: [new Uint8Array(bytes, 1, 2), new Int16Array(bytes, 2, 2), bytes], nodeBuffer: Buffer.from('node'), tracking: new Uint8Array(resizable, 1), trackingView: new DataView(resizable), fixedOnResizable: new Uint16Array(resizable, 0, 1) });

const wraps = { is: (v) => v, field: (v) => ({ v, w: v }), dense: (v) => [v, v], holey: (v) => [v, , v], map: (v) => new Map([[v, v]]), set: (v) => new Set([v]), cause: (v) => fixed(new Error('w', { cause: v })) };

// What a value is, so that it can be compared: its kind, keys, identities and bytes
function shape(value) {
  const seen = new Map(), walk = (v) => {
    if (typeof v !== 'object' || v === null) return typeof v === 'string' ? JSON.stringify(v) : Object.is(v, -0) ? '-0' : typeof v + ':' + String(v);
    if (seen.has(v)) return '^' + seen.get(v);
    seen.set(v, seen.size);
    const kind = Object.prototype.toString.call(v).slice(8, -1), proto = Object.getPrototypeOf(v)?.constructor?.name ?? 'null';
    const rest = () => Object.getOwnPropertyNames(v).filter((k) => !(kind === 'String' && /^\d+$|^length$/.test(k)) && !(ArrayBuffer.isView(v) && /^\d+$/.test(k)) && k !== 'stack')
      .map((k) => { const d = Object.getOwnPropertyDescriptor(v, k); return `${k}${d.enumerable ? '' : '~'}=${walk(v[k])}`; }).join();
    let inner = '';
    if (v instanceof Map || v instanceof Set) inner = [...v].map((e) => v instanceof Map ? walk(e[0]) + '>' + walk(e[1]) : walk(e)).join();
    else if (v instanceof ArrayBuffer) inner = Buffer.from(v).toString('hex') + (v.resizable ? '/' + v.maxByteLength : '');
    // (a view that v8.deserialize makes lies in the bytes that it was given, where those happen to be)
    else if (ArrayBuffer.isView(v)) inner = v.buffer.byteLength > 64 ? `${v.byteLength}` : `${v.byteOffset}+${v.byteLength} of ${walk(v.buffer)}`;
    else if (v instanceof Date) inner = String(v.getTime());
    else if (v instanceof RegExp) return `${kind} ${proto} ${v.source} ${v.flags}`;
    else if (['Number', 'Boolean', 'String', 'BigInt'].includes(kind) && proto === kind) inner = String(v.valueOf());
    else if (kind === 'Error') inner = `stack ${v.stack};`;
    return `${kind} ${proto}(${inner}){${rest()}}`;
  };
  return walk(value);
}

const tried = (f) => { try { return f(); } catch (e) { return `throws ${e.name}: ${e.message}`; } };
const written = [];
let cases = 0;
for (const [name, value] of Object.entries(values)) for (const [how, wrap] of Object.entries(wraps)) {
  const whole = wrap(value), label = `${how} ${name}`, data = tried(() => v8.serialize(whole));
  cases++;
  if (typeof data === 'string') { say(`${label} ${data}`); continue; }
  written.push(data);
  const back = v8.deserialize(data), copy = tried(() => structuredClone(whole));
  say(`${label} ${data.toString('hex')}`);
  say(` read ${shape(back)}`);
  say(` clone ${shape(copy)}`);
}

// Views as the format has them, which v8.serialize leaves to Node
for (const name of Object.keys(values).filter((n) => (ArrayBuffer.isView(values[n]) && n !== 'nodeBuffer') || n === 'pair')) {
  const s = new v8.Serializer(); s.writeHeader(); s.writeValue(values[name]); const data = s.releaseBuffer();
  const d = new v8.Deserializer(data); d.readHeader(); written.push(data);
  say(`plain ${name} ${data.toString('hex')} ${shape(d.readValue())}`);
}

const gone = new ArrayBuffer(1); gone.transfer();
const refused = { function: () => {}, named: function named() {}, klass: Point, symbol: Symbol('a'), weakMap: new WeakMap(), weakSet: new WeakSet(), weakRef: new WeakRef({}), promise: Promise.resolve(), proxy: new Proxy({}, {}),
  generator: (function* () {})(), iterator: [][Symbol.iterator](), args: (function () { return arguments; })(), detached: gone, inside: { a: [1, () => 2] }, thrower: { get a() { throw new RangeError('mine'); } }, global: globalThis };
for (const [name, value] of Object.entries(refused)) {
  say(`refused ${name} ${tried(() => String(v8.serialize(value).length))}`);
  if (name !== 'global') say(`refused clone ${name} ${tried(() => String(structuredClone(value)))}`);
}
let deep = []; for (let i = 0; i < 1e6; i++) deep = [deep];
assert.throws(() => v8.serialize(deep), RangeError); assert.throws(() => structuredClone(deep), RangeError);
assert.throws(() => v8.deserialize(Buffer.from('ff0f' + '4101'.repeat(1e6), 'hex')), RangeError);
let some = []; for (let i = 0; i < 1000; i++) some = [some];
assert.deepStrictEqual(structuredClone(some), some);

// Getters run once, in every way of cloning
let reads = 0; const counted = { get a() { return ++reads; } }, { port1, port2 } = new MessageChannel();
structuredClone(counted); assert.strictEqual(reads, 1);
port1.postMessage(counted); assert.strictEqual(reads, 2); assert.deepStrictEqual(receiveMessageOnPort(port2).message, { a: 2 });
// Messages keep what the format keeps
for (const name of ['error', 'cause', 'holes', 'withProps', 'map', 'loop', 'resizable', 'bigObject', 'regexp', 'pair']) {
  port1.postMessage(values[name]);
  assert.strictEqual(shape(receiveMessageOnPort(port2).message), shape(structuredClone(values[name])), name);
}
const moved = new ArrayBuffer(8), sab = new SharedArrayBuffer(4), other = new MessageChannel();
port1.postMessage({ moved, sab, port: other.port1, in: new Map([[1, other.port1]]) }, [moved, other.port1]);
const got = receiveMessageOnPort(port2).message;
assert.strictEqual(moved.byteLength, 0); assert.strictEqual(got.moved.byteLength, 8); assert.strictEqual(got.port, got.in.get(1));
new Uint8Array(got.sab)[0] = 9; assert.strictEqual(new Uint8Array(sab)[0], 9);
assert.throws(() => port1.postMessage(moved, [moved]), { name: 'DataCloneError' });
assert.throws(() => port1.postMessage({ p: new MessageChannel().port1 }), { name: 'DataCloneError' });
const forged = { __ubiMessagePortTransferIndex: 0, __ubiJSTransferableCloneMarker: true };
assert.deepStrictEqual(structuredClone(forged), forged);
// A shared memory that a message or a clone had stays the sender's
const kept = new SharedArrayBuffer(12);
new Uint8Array(kept).fill(5);
for (let i = 0; i < 3; i++) { structuredClone(kept); port1.postMessage(kept); receiveMessageOnPort(port2); }
for (let i = 0; i < 2000; i++) new Uint8Array(new SharedArrayBuffer(12)).fill(9);
assert.deepStrictEqual([...new Uint8Array(kept)], Array(12).fill(5));
port1.close(); other.port2.close();

// Damaged input throws or reads something, and nothing else
let seed = 1; const random = (n) => (seed = (Math.imul(seed, 48271) >>> 0) % 2147483647, seed % n);
let damaged = 0, thrown = 0;
for (let i = 0; i < 6000; i++) {
  const from = written[random(written.length)];
  let data = Buffer.from(from);
  const kind = random(6);
  if (kind === 0) data = data.subarray(0, random(data.length));
  else if (kind === 1) data[2 + random(data.length - 2)] = random(256);
  else if (kind === 2) for (let j = 0; j < 4; j++) data[random(data.length)] ^= 1 << random(8);
  else if (kind === 3) { const at = 2 + random(data.length - 2); data = Buffer.concat([data.subarray(0, at), Buffer.from([0xff, 0xff, 0xff, 0xff, 0x0f]), data.subarray(at + 1)]); }
  else if (kind === 4) { const at = random(data.length); data = Buffer.concat([data.subarray(0, at), written[random(written.length)].subarray(2), data.subarray(at)]); }
  else data = Buffer.concat([data.subarray(0, 2), Buffer.from(Array.from({ length: random(40) }, () => random(256)))]);
  damaged++;
  try { v8.deserialize(data); } catch { thrown++; }
}
if (print) console.error(`${cases} cases, ${written.length} written, ${damaged} damaged of which ${thrown} threw`);
assert.ok(thrown > 1000);
const digest = out.digest('hex');
if (!print) assert.strictEqual(digest, '15d4969f68967e29f140d65dc3b794f9a97ac58f264fd188e09ab459aa65b666');
console.log('ok');
