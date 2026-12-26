// SPDX-License-Identifier: MIT
// What a program sees of node:stream. tests/default-coding-tools.test.mjs runs this in Node and in the
// OS's `node`, and both must print the same.
import { Readable, Writable, Duplex, Transform, PassThrough, pipeline, finished } from 'node:stream'
import Stream from 'stream'
import { pipeline as pipe, finished as fin } from 'node:stream/promises'
import { text, json, buffer } from 'node:stream/consumers'
import { createRequire } from 'node:module'
import { inherits } from 'node:util'
import fs from 'node:fs'
const log = []
const say = (...a) => console.log(...a.map(x => typeof x === 'string' ? x : JSON.stringify(x)))
const section = async (name, fn) => { let late; try { say(name, (await Promise.race([fn(), new Promise(r => { late = setTimeout(r, 10000, 'TIMEOUT') })])) ?? 'ok') } catch (e) { say(name, 'threw', e.code ?? e.name, e.message) } finally { clearTimeout(late) } }
const upper = () => new Transform({ transform(c, e, cb) { cb(null, String(c).toUpperCase()) } })
await section('from/iterate', async () => { const o = []; for await (const c of Readable.from(['a', 'b', 'c'])) o.push(c); return o })
await section('byte iterate', async () => { const r = new Readable({ read() {} }); r.push('ab'); r.push('cd'); r.push(null); const o = []; for await (const c of r) o.push(c.toString()); return o })
await section('writable order', () => new Promise(res => { const o = []; const w = new Writable({ highWaterMark: 3, write(c, e, cb) { o.push('write ' + c + ' ' + e); setImmediate(cb) }, final(cb) { o.push('final'); cb() } }); for (const n of ['drain', 'finish', 'close']) w.on(n, () => { o.push(n); if (n === 'close') res(o) }); o.push(w.write('ab')); o.push(w.write('cd', () => o.push('cb'))); o.push(w.writableLength, w.writableNeedDrain); w.once('drain', () => { w.end('ef'); o.push(w.writable, w.writableEnded) }) }))
await section('sync write order', () => new Promise(res => { const o = []; const w = new Writable({ write(c, e, cb) { o.push('w' + c); cb() } }); w.on('finish', () => { o.push('finish'); res(o) }); w.write('1', () => o.push('c1')); w.write('2', () => o.push('c2')); w.end('3', () => o.push('ended')); o.push('sync') }))
await section('backpressure', async () => { let most = 0; const slow = new Writable({ highWaterMark: 4, write(c, e, cb) { most = Math.max(most, this.writableLength); setImmediate(cb) } }); let n = 0; const src = new Readable({ highWaterMark: 4, read() { this.push(n++ < 20 ? 'abcd' : null) } }); await pipe(src, slow); return { most, n } })
await section('pipe chain', async () => { const p = Readable.from(['he', 'llo']).pipe(upper()); return text(p) })
await section('transform filter+flush', async () => { const t = new Transform({ objectMode: true, transform(x, e, cb) { if (x % 2) cb(); else { this.push(x); this.push(x * 10); cb() } }, flush(cb) { this.push('end'); cb() } }); const o = []; Readable.from([1, 2, 3, 4]).pipe(t); for await (const x of t) o.push(x); return o })
await section('transform many', async () => { const t = new PassThrough({ objectMode: true, highWaterMark: 2 }); let s = 0, n = 0; Readable.from(Array.from({ length: 500 }, (_, i) => i)).pipe(t); for await (const x of t) { s += x; n++ } return [n, s] })
await section('pipeline cb', () => new Promise(res => pipeline(Readable.from(['a']), upper(), new Writable({ write(c, e, cb) { log.push(String(c)); cb() } }), e => res([e?.message ?? null, log]))))
await section('pipeline gen', async () => { const o = []; await pipe(['a', 'b'], async function* (s) { for await (const c of s) yield c + '!' }, async s => { for await (const c of s) o.push(String(c)) }); return o })
await section('pipeline error', async () => { const w = new PassThrough(); const s = new Readable({ read() { this.destroy(Object.assign(new Error('boom'), { code: 'EB' })) } }); try { await pipe(s, w) } catch (e) { return [e.code, w.destroyed, s.destroyed] } })
await section('transform error', async () => { try { await pipe(Readable.from(['a']), new Transform({ transform(c, e, cb) { cb(new Error('bad')) } }), new PassThrough()) } catch (e) { return e.message } })
await section('premature', async () => { const r = new Readable({ read() {} }); setImmediate(() => r.destroy()); try { await fin(r) } catch (e) { return e.code } })
await section('iterate destroyed', async () => { const r = new Readable({ read() {} }); r.push('x'); setImmediate(() => r.destroy(new Error('gone'))); const o = []; try { for await (const c of r) o.push(String(c)) } catch (e) { return [o, e.message] } })
await section('break destroys', async () => { const r = Readable.from([1, 2, 3]); for await (const x of r) break; return r.destroyed })
await section('read(n)', () => new Promise(res => { const r = new Readable({ read() {} }); const o = []; r.on('readable', () => { let c; while ((c = r.read(3)) !== null) o.push(c.toString()) }); r.on('end', () => res(o)); r.push('ab'); setImmediate(() => { r.push('cde'); setImmediate(() => { r.push('fg'); r.push(null) }) }) }))
await section('sync read', async () => { const r = new Readable({ read() {} }); r.push('hello'); return [r.read(2).toString(), r.read().toString(), r.read()] })
await section('setEncoding', async () => { const r = new Readable({ read() {} }); r.setEncoding('utf8'); const e = Buffer.from('é€'); r.push(e.subarray(0, 1)); r.push(e.subarray(1, 3)); r.push(e.subarray(3)); r.push(null); const o = []; r.on('data', c => o.push(c)); await fin(r); return o.join('') })
await section('unshift', async () => { const r = new Readable({ read() {} }); r.push('b'); r.unshift('a'); r.push(null); return text(r) })
await section('pause/resume', () => new Promise(res => { const o = []; const r = Readable.from([1, 2, 3]); r.on('data', x => { o.push(x); r.pause(); o.push(r.isPaused()); setImmediate(() => r.resume()) }); r.on('end', () => res(o)) }))
await section('unpipe', () => new Promise(res => { const r = new Readable({ read() {} }), a = new PassThrough(), o = []; a.on('unpipe', () => o.push('unpiped')); a.on('data', c => o.push(String(c))); r.pipe(a); r.push('1'); setTimeout(() => { r.unpipe(a); r.push('2'); setTimeout(() => res([...o, r.readableFlowing, r.readableLength]), 20) }, 20) }))
await section('two pipes', async () => { const r = Readable.from(['x', 'y']), a = new PassThrough(), b = new PassThrough(); r.pipe(a); r.pipe(b); return Promise.all([text(a), text(b)]) })
await section('write after end', () => new Promise(res => { const w = new Writable({ write(c, e, cb) { cb() } }); w.on('error', e => res(e.code)); w.end(); w.write('x') }))
await section('write null', async () => { new Writable({ write() {} }).write(null) })
await section('no _read', () => new Promise(res => { const r = new Readable(); r.on('error', e => res(e.code)); r.resume() }))
await section('duplex', () => new Promise(res => { const o = []; const d = new Duplex({ read() { this.push('r'); this.push(null) }, write(c, e, cb) { o.push(String(c)); cb() } }); d.on('data', c => o.push(String(c))); d.on('close', () => res(o)); d.end('w') }))
await section('old inherits', async () => { function T() { Transform.call(this) } inherits(T, Transform); T.prototype._transform = function (c, e, cb) { this.push('<' + c + '>'); cb() }; const t = new T(); t.end('q'); return [await text(t), t instanceof Transform, t instanceof Stream, t instanceof Writable, new PassThrough() instanceof Writable, new Readable() instanceof Writable] })
await section('class extends', async () => { class U extends Writable { constructor() { super({ decodeStrings: false }); this.o = [] } _write(c, e, cb) { this.o.push([c, e]); cb() } } const u = new U(); u.end('z'); await fin(u); return u.o })
await section('cork/writev', async () => { const o = []; const w = new Writable({ writev(cs, cb) { o.push(cs.map(c => String(c.chunk))); cb() } }); w.cork(); w.write('1'); w.write('2'); w.uncork(); w.end('3'); await fin(w); return o })
await section('consumers', async () => [await json(Readable.from(['{"a":', '1}'])), (await buffer(Readable.from([Buffer.from([1, 2])]))).length])
await section('stream default', async () => [Stream === Stream.Stream, Stream.Readable === Readable, createRequire(import.meta.url)('stream') === Stream, typeof new Stream().pipe])
await section('file streams', async () => { await pipe(Readable.from(['one\n', 'two\n']), fs.createWriteStream('s.txt')); await pipe(fs.createReadStream('s.txt'), upper(), fs.createWriteStream('u.txt')); const part = await text(fs.createReadStream('s.txt', { start: 1, end: 4 })); return [fs.readFileSync('u.txt', 'utf8'), part] })
await section('file missing', async () => { try { await text(fs.createReadStream('nope.txt')) } catch (e) { return e.code } })
await section('file missing event', () => new Promise(res => fs.createReadStream('nope.txt').on('error', e => res(e.code))))
await section('write bad dir', () => new Promise(res => fs.createWriteStream('nodir/x').on('error', e => res(e.code))))
await section('helpers', async () => [await Readable.from([1, 2, 3]).map(x => x * 2).toArray(), await Readable.from([1, 2, 3]).filter(x => x > 1).toArray()])
await section('late finished', async () => { const w = new Writable({ write(c, e, cb) { cb() } }); w.end(); await new Promise(r => setTimeout(r, 10)); await fin(w); return new Promise(r => finished(w, e => r(e ?? 'done'))) })
await section('new Function import', async () => (await new Function('m', 'return import(m)')('./hello.mjs')).default)
await section('eval import', async () => (await (0, eval)('import("./hello.mjs")')).default)
await pipe(Readable.from(['to stdout\n']), process.stdout)
