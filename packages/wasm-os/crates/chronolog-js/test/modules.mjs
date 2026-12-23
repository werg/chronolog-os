// SPDX-License-Identifier: MIT
// What Node's own modules answer: the same text from Node 24 and from the OS's node.
import { createRequire } from 'node:module'
import zlib from 'node:zlib'; import vm from 'node:vm'; import path from 'node:path'; import crypto from 'node:crypto'; import http from 'node:http'; import url from 'node:url'
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks'; import { MessageChannel, isMainThread, receiveMessageOnPort } from 'node:worker_threads'
import { pipeline } from 'node:stream/promises'; import { Readable, Writable, compose, PassThrough, Duplex } from 'node:stream'; import net from 'node:net'; import dns from 'node:dns'; import util from 'node:util'; import fs from 'node:fs'; import os from 'node:os'
import punycode from 'node:punycode'; import constants from 'node:constants'; import { performance, PerformanceObserver } from 'node:perf_hooks'; import v8 from 'node:v8'; import dc from 'node:diagnostics_channel'; import { EventEmitter, getEventListeners, errorMonitor } from 'node:events'
const require = createRequire(import.meta.url)
const show = (name, fn) => { try { console.log(name, fn()) } catch (e) { console.log(name, 'threw', e.code ?? e.name, e.message.split('\n')[0]) } }
const later = async (name, fn) => { try { console.log(name, await fn()) } catch (e) { console.log(name, 'threw', e.code ?? e.name, e.message.split('\n')[0]) } }
const text = 'the quick brown fox '.repeat(200), bytes = Buffer.from(text)
// zlib
for (const [a, b] of [['gzip', 'gunzip'], ['deflate', 'inflate'], ['deflateRaw', 'inflateRaw'], ['gzip', 'unzip'], ['deflate', 'unzip']]) show(a + ' ' + b, () => zlib[b + 'Sync'](zlib[a + 'Sync'](text)).equals(bytes))
show('level', () => zlib.gunzipSync(zlib.gzipSync(text, { level: 9, memLevel: 9 })).length)
show('dictionary', () => zlib.inflateSync(zlib.deflateSync(text, { dictionary: Buffer.from('quick brown') }), { dictionary: Buffer.from('quick brown') }).equals(bytes))
show('no dictionary', () => zlib.inflateSync(zlib.deflateSync(text, { dictionary: Buffer.from('quick brown') })))
show('not gzip', () => zlib.gunzipSync(Buffer.from('nonsense here')))
show('cut short', () => zlib.gunzipSync(zlib.gzipSync(text).subarray(0, 30)))
show('cut short allowed', () => zlib.gunzipSync(zlib.gzipSync('abcdef').subarray(0, 14), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString())
show('two members', () => zlib.gunzipSync(Buffer.concat([zlib.gzipSync('one '), zlib.gzipSync('two')])).toString())
show('known gzip', () => zlib.gunzipSync(Buffer.from('H4sIAAAAAAACA8tIzcnJVyjPL8pJAQCFEUoNCwAAAA==', 'base64')).toString())
show('empty', () => [zlib.gunzipSync(zlib.gzipSync('')).length, zlib.deflateRawSync('').toString('hex')])
show('crc32', () => [zlib.crc32('hello'), zlib.crc32('lo', zlib.crc32('hel'))])
show('too large', () => zlib.gunzipSync(zlib.gzipSync(text), { maxOutputLength: 100 }))
await later('gzip callback', () => util.promisify(zlib.gzip)(text).then(util.promisify(zlib.gunzip)).then(b => b.length))
await later('zlib pipeline', async () => { const out = []; await pipeline(Readable.from([bytes.subarray(0, 1000), bytes.subarray(1000)]), zlib.createGzip(), zlib.createGunzip(), new Writable({ write(c, e, done) { out.push(c); done() } })); return Buffer.concat(out).equals(bytes) })
await later('gunzip bad stream', () => pipeline(Readable.from([Buffer.from('not gzip at all')]), zlib.createGunzip(), new Writable({ write(c, e, done) { done() } })))
// vm
show('this context', () => { globalThis.seen = 1; const v = vm.runInThisContext('seen + 1'); delete globalThis.seen; return v })
show('new context', () => { const box = { a: 2, console }; const v = vm.runInNewContext('b = a * 21; var c = 7; a++; function f() { return a } typeof process + " " + f()', box); return [v, box.a, box.b, box.c, typeof box.f] })
show('kept context', () => { const c = vm.createContext({ n: 1 }); vm.runInContext('let hidden = 5; n += hidden', c); vm.runInContext('n += hidden', c); return [c.n, vm.isContext(c), vm.isContext({})] })
show('own realm', () => [vm.runInNewContext('[1]') instanceof Array, Array.isArray(vm.runInNewContext('[1]')), vm.runInNewContext('x instanceof Array', { x: [] })])
show('script', () => { const s = new vm.Script('n = (typeof n === "undefined" ? 0 : n) + 1'); const box = vm.createContext({}); s.runInContext(box); s.runInContext(box); return box.n })
show('bad script', () => { try { return new vm.Script('let 1x') } catch (e) { return e instanceof SyntaxError } })
show('thrown inside', () => vm.runInNewContext('throw new TypeError("inside")'))
show('compileFunction', () => vm.compileFunction('return a + b', ['a', 'b'])(1, 2))
show('global of a context', () => { const box = vm.createContext({}); return vm.runInContext('globalThis.z = 3; this.z', box) + box.z })
// async context
const als = new AsyncLocalStorage()
await later('als', async () => als.run({ id: 1 }, async () => {
  const seen = [als.getStore().id]
  await null; seen.push(als.getStore().id)
  await new Promise(r => setTimeout(r, 1)); seen.push(als.getStore().id)
  await new Promise(r => process.nextTick(r)); seen.push(als.getStore().id)
  await new Promise(r => setImmediate(() => { seen.push(als.getStore().id); r() }))
  await als.run({ id: 2 }, async () => { await 1; seen.push(als.getStore().id) }); seen.push(als.getStore().id)
  als.exit(() => seen.push(als.getStore())); seen.push(als.getStore().id)
  return seen.join()
}))
show('als outside', () => als.getStore())
await later('als two at once', () => Promise.all(['a', 'b'].map(id => als.run(id, async () => { for (let i = 0; i < 3; i++) await new Promise(r => setTimeout(r, 1)); return als.getStore() }))))
await later('als resolved elsewhere', async () => { let go; const p = new Promise(r => { go = r }); const got = als.run('mine', () => p.then(() => als.getStore())); als.run('other', () => go()); return got })
show('resource', () => { const r = als.run('kept', () => new AsyncResource('X')); return r.runInAsyncScope(() => als.getStore()) })
show('bind', () => { const f = als.run('bound', () => AsyncResource.bind(() => als.getStore())); return f() })
await later('als in emitter', () => new Promise(done => { const e = new EventEmitter(); als.run('there', () => e.on('x', () => done(als.getStore()))); als.run('here', () => e.emit('x')) }))
// threads
await later('channel', async () => { const { port1, port2 } = new MessageChannel(); const got = new Promise(r => port2.on('message', r)); port1.postMessage({ a: [1, new Map([[1, 2]])] }); const v = await got; port1.close(); return v })
show('receive', () => { const { port1, port2 } = new MessageChannel(); port1.postMessage(5); return [receiveMessageOnPort(port2), receiveMessageOnPort(port2), isMainThread] })
// digests
for (const name of ['md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'ripemd160', 'RSA-SHA1']) show(name, () => [crypto.createHash(name).update(text).update('é').digest('hex'), crypto.createHmac(name, 'k'.repeat(200)).update(text).digest('base64')])
for (const n of [0, 1, 55, 56, 63, 64, 65, 111, 112, 119, 127, 128, 129]) show('lengths ' + n, () => ['md5', 'sha1', 'sha256', 'sha512', 'ripemd160'].map(h => crypto.createHash(h).update('x'.repeat(n)).digest('hex').slice(0, 12)).join())
show('pbkdf2', () => ['sha1', 'sha256', 'sha512'].map(h => crypto.pbkdf2Sync('pw', 'salt', 100, 70, h).toString('hex')))
show('scrypt', () => crypto.scryptSync('pw', 'salt', 64, { N: 1024 }).toString('hex'))
show('hkdf', () => Buffer.from(crypto.hkdfSync('sha256', 'key', 'salt', 'info', 50)).toString('hex'))
show('hash copy', () => { const h = crypto.createHash('sha256').update('a'), c = h.copy(); h.update('b'); return [h.digest('hex').slice(0, 8), c.digest('hex').slice(0, 8)] })
show('digest twice', () => { const h = crypto.createHash('md5'); h.digest(); return h.digest() })
await later('hash stream', async () => { const h = crypto.createHash('sha1'); await pipeline(Readable.from(['a', 'b']), h); return h.read().toString('hex') })
await later('subtle', async () => { const k = await crypto.subtle.importKey('raw', Buffer.from('key'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return Buffer.from(await crypto.subtle.sign('HMAC', k, Buffer.from('m'))).toString('hex') + Buffer.from(await crypto.subtle.digest('SHA-512', Buffer.from('m'))).toString('hex').slice(0, 9) })
// paths
const W = ['C:\\a\\b\\..\\c.txt', 'C:a\\b', '\\\\srv\\share\\d\\e', '/x/y/', 'C:\\', 'a/b\\c.tar.gz', '', '.', '..\\up', 'c:/m/./n//o', '\\\\srv\\share', '.bashrc', 'C:', '\\\\?\\C:\\a']
for (const p of W) show('win32 ' + p, () => JSON.stringify([path.win32.normalize(p), path.win32.isAbsolute(p), path.win32.dirname(p), path.win32.basename(p), path.win32.extname(p), path.win32.parse(p), path.win32.join(p, '..', 'z')]))
show('win32 relative', () => [path.win32.relative('C:\\a\\b', 'C:\\a\\c\\d'), path.win32.relative('C:\\a', 'D:\\b'), path.win32.relative('C:\\A', 'c:\\a'), path.win32.resolve('C:\\a', '..\\b', 'c'), path.win32.format({ dir: 'C:\\q', name: 'n', ext: 'js' })])
// http in this process
await later('http', () => new Promise((done, fail) => {
  const server = http.createServer(async (q, s) => { let body = ''; for await (const c of q) body += c; s.setHeader('X-A', ['1', '2']); s.statusCode = 201; s.write(q.method + q.url + q.headers['content-type']); s.end(body) })
  server.listen(0, () => { const q = http.request({ port: server.address().port, method: 'POST', path: '/p?q=1', headers: { 'Content-Type': 'text/x' } }, async r => { let all = ''; r.setEncoding('utf8'); for await (const c of r) all += c; server.close(() => done([r.statusCode, r.statusMessage, r.headers['x-a'], all])) }); q.on('error', fail); q.write('one'); q.end('two') })
}))
await later('fetch', () => new Promise(done => { const server = http.createServer((q, s) => { if (q.url === '/r') { s.writeHead(302, { Location: '/j' }); return s.end() } s.setHeader('content-type', 'application/json'); s.end('{"ok":true}') }).listen(0, async () => { const r = await fetch(`http://localhost:${server.address().port}/r`); const j = await r.json(); server.close(); server.closeAllConnections(); done([r.status, r.ok, r.redirected, r.headers.get('content-type'), j]) }) }))
await later('refused', () => new Promise((_, fail) => http.get('http://127.0.0.1:1/', () => {}).on('error', fail)))
await later('headers sent', () => new Promise(done => { const server = http.createServer((q, s) => { s.end('x'); try { s.setHeader('a', 'b') } catch (e) { done(e.code) } server.close(); server.closeAllConnections() }).listen(0, () => http.get({ port: server.address().port }, r => r.resume()).on('error', () => {})) }))
show('response', () => [new Response('x', { status: 404 }).ok, new Headers([['B', '1'], ['a', '2'], ['b', '3']]).get('b'), [...new Headers({ b: 1, a: 2 })].join(';')])
await later('request body', async () => [await new Request('http://x/', { method: 'POST', body: new URLSearchParams({ a: 'b c' }) }).text(), (await Response.json({ a: 1 }).json()).a, http.STATUS_CODES[418], http.METHODS.length > 30])
// addresses
show('ip', () => ['1.2.3.4', '256.1.1.1', '::1', 'fe80::1%eth0', '1:2:3:4:5:6:7:8', '::ffff:1.2.3.4', '1::2::3', '', 'x', '01.2.3.4', '1.2.3.'].map(net.isIP).join())
await later('lookup', () => dns.promises.lookup('127.0.0.1'))
// web streams
await later('web stream', async () => { const out = []; for await (const c of new ReadableStream({ start(c) { c.enqueue(1); c.enqueue(2); c.close() } }).pipeThrough(new TransformStream({ transform(x, c) { c.enqueue(x * 2) }, flush(c) { c.enqueue('end') } }))) out.push(c); return out })
await later('web tee', async () => { const [a, b] = ReadableStream.from(['x', 'y']).tee(); const all = async s => { const o = []; for await (const c of s) o.push(c); return o.join('') }; return Promise.all([all(a), all(b)]) })
await later('web error', async () => { const r = new ReadableStream({ pull() { throw new RangeError('no more') } }).getReader(); return r.read() })
await later('web writer', async () => { const got = []; const w = new WritableStream({ async write(c) { await 1; got.push(c) }, close() { got.push('closed') } }).getWriter(); w.write(1); w.write(2); await w.close(); return got })
await later('compression', async () => Buffer.from(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip')).pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()).equals(bytes))
await later('decoder stream', async () => { const out = []; for await (const c of ReadableStream.from([bytesOf('é€').subarray(0, 1), bytesOf('é€').subarray(1, 4), bytesOf('é€').subarray(4)]).pipeThrough(new TextDecoderStream())) out.push(c); return out.join('|') })
function bytesOf(s) { return new TextEncoder().encode(s) }
await later('to web and back', async () => { const out = []; for await (const c of Readable.fromWeb(Readable.toWeb(Readable.from(['a', 'b'])))) out.push(String(c)); return out })
await later('compose', async () => { const out = []; for await (const c of compose(new PassThrough({ objectMode: true }), async function* (s) { for await (const c of s) yield String(c).toUpperCase() }).end('abc')) out.push(String(c)); return out })
show('locked', () => { const s = new ReadableStream(); s.getReader(); s.getReader() })
// text
show('decoder', () => [new TextDecoder('utf-16le').decode(new Uint8Array([104, 0, 105, 0])), new TextDecoder('latin1').decode(new Uint8Array([0x80, 0xe9])), new TextDecoder().decode(new Uint8Array([0xef, 0xbb, 0xbf, 65])), new TextDecoder('utf-8', { ignoreBOM: true }).decode(new Uint8Array([0xef, 0xbb, 0xbf, 65])).length])
show('fatal', () => new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array([0xff])))
show('no such encoding', () => new TextDecoder('nope'))
show('encodeInto', () => new TextEncoder().encodeInto('aé€', new Uint8Array(4)))
// buffers
show('old Buffer', () => [Buffer('ab').toString('hex'), Buffer(2).length, new Buffer([1, 2]).length, Buffer.from('a') instanceof Uint8Array, Buffer.from('abc').map(x => x + 1).toString(), Buffer.isBuffer(Buffer.from('abc').subarray(1)), Buffer.from('abc').constructor === Buffer])
show('numbers', () => { const b = Buffer.alloc(8); b.writeUIntBE(0x123456, 0, 3); b.writeIntLE(-5, 3, 3); return [b.readUIntBE(0, 3), b.readIntLE(3, 3), b.readUint8(0), b.toString('hex'), Buffer.from('abcabc').lastIndexOf('bc'), Buffer.from([1, 2, 3, 4]).swap32()] })
show('bad size', () => { try { return Buffer.alloc(-1) } catch (e) { return e.code } })
show('File', () => { const f = new File(['abc'], 'n.txt', { type: 'text/plain', lastModified: 5 }); return [f.name, f.size, f.type, f.lastModified] })
// url
for (const u of ['http://user:pa@host.com:80/p/a?q=1#h', 'a/b?c=d', '//host/x', '/just/path', 'mailto:me@x.org', 'HTTP://EXAMPLE.com', '', '?x=1', 'http://x.com/a b', 'file:///etc/x', 'x:y:z', 'http://h?q']) show('parse ' + u, () => JSON.stringify(url.parse(u)))
show('parse query', () => JSON.stringify([url.parse('/a?b=1&b=2', true).query, url.parse('//h/p', false, true).host]))
show('format', () => [url.format({ protocol: 'http', host: 'x.y', pathname: 'p', query: { a: 1 } }), url.format({ pathname: '/a', search: 'b' }), url.format(new URL('http://a:b@c/d#e'), { auth: false, fragment: false }), url.format({ protocol: 'file', pathname: '/x' })])
show('resolve', () => [url.resolve('/one/two/three', 'four'), url.resolve('http://e.com/one', '/two'), url.resolve('http://e.com/a/b', '../c'), url.resolve('a/b', 'c')])
show('to options', () => JSON.stringify(url.urlToHttpOptions(new URL('http://a:b@c.d:81/e?f'))))
show('punycode', () => [punycode.toASCII('mañana.com'), punycode.toUnicode('xn--maana-pta.com'), punycode.encode('☃-⌘'), punycode.decode('--dqo34k')])
// the rest
show('constants', () => [constants.ENOENT, constants.SIGTERM, constants.O_CREAT, constants.S_IFMT, os.constants.signals.SIGCHLD])
show('v8', () => { const v = { a: [1, , 3], m: new Map([['k', new Set([1])]]), d: new Date(5), b: Buffer.from('x'), u: undefined, n: NaN, z: -0, big: 5n }; v.self = v; return v8.deserialize(v8.serialize(v)) })
show('util', () => [util.getSystemErrorName(-2), util.styleText('red', 'x', { validateStream: false }), util.parseEnv('A=1\nexport B="x\\ny" \n#c\nC=\'q # r\' # no\nD=5 # five'), new util.MIMEType('text/HTML; charset="utf-8"').toString(), util.types.isProxy({}), util.types.isUint16Array(new Uint16Array())])
show('style unknown', () => { try { return util.styleText('nocolor', 'x') } catch (e) { return e.code } })
show('diagnostics', () => { const c = dc.channel('x'), got = []; const f = (m, n) => got.push(m, n); c.subscribe(f); c.publish(1); c.unsubscribe(f); c.publish(2); return [got, c.hasSubscribers] })
show('events', () => { const e = new EventEmitter(), got = []; e.on(errorMonitor, x => got.push('seen ' + x.message)); e.on('error', x => got.push('handled')); e.emit('error', new Error('m')); return [got, getEventListeners(e, 'error').length] })
show('marks', () => { performance.mark('a', { startTime: 1 }); performance.mark('b', { startTime: 4 }); const m = performance.measure('m', 'a', 'b'); return [m.duration, m.entryType, performance.getEntriesByType('mark').length] })
show('dom exception', () => { const e = new DOMException('m', 'AbortError'); return [e.name, e.code, e instanceof Error, String(e)] })
show('abort', () => { const c = new AbortController(); c.abort(); return [c.signal.reason.name, c.signal.reason.code, c.signal.reason instanceof DOMException] })
show('files', () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'm-')), f = path.join(d, 'f'); const fd = fs.openSync(f, 'w+'); fs.writeSync(fd, 'hello world'); fs.writeSync(fd, 'J', 0); const b = Buffer.alloc(5); fs.readSync(fd, b, 0, 5, 6); fs.ftruncateSync(fd, 8); fs.closeSync(fd); fs.linkSync(f, f + '2'); const dir = fs.opendirSync(d), names = []; for (let e; (e = dir.readSync());) names.push(e.name); dir.closeSync(); fs.utimesSync(f, 5, 6); const out = [b.toString(), fs.readFileSync(f + '2', 'utf8'), names.sort().join(), fs.statSync(f).mtimeMs]; fs.rmSync(d, { recursive: true }); return out })
await later('fs read callback', () => new Promise(r => { const f = path.join(os.tmpdir(), 'rc'); fs.writeFileSync(f, 'abcdef'); fs.open(f, 'r', (e, fd) => fs.read(fd, Buffer.alloc(3), 0, 3, 1, (e, n, b) => fs.close(fd, () => r([n, b.toString()])))) }))
show('open flags', () => { const f = path.join(os.tmpdir(), 'of' + process.pid); const { O_CREAT, O_EXCL, O_WRONLY } = fs.constants; fs.closeSync(fs.openSync(f, O_CREAT | O_EXCL | O_WRONLY)); try { return fs.openSync(f, O_CREAT | O_EXCL | O_WRONLY) } catch (e) { return e.code } finally { fs.unlinkSync(f) } })
show('module', () => { const M = require('module'); fs.writeFileSync('ext.foo', 'x'); require.extensions['.foo'] = (m, f) => { m.exports = 'custom ' + path.basename(f) }; const v = require('./ext.foo'); delete require.extensions['.foo']; fs.unlinkSync('ext.foo'); const m = new M('/x/y.js'); m._compile('module.exports = __filename + typeof require', '/x/y.js'); return [v, m.exports, M.isBuiltin('fs'), M.isBuiltin('nope'), M._nodeModulePaths('/a/node_modules/b'), M.wrap('x')] })
show('patched resolve', () => { const M = require('module'), old = M._resolveFilename; M._resolveFilename = function (name, ...rest) { return name === 'virtual' ? 'path' : old.call(this, name, ...rest) }; const v = require('virtual') === path; M._resolveFilename = old; return v })
show('process', () => [typeof process.cpuUsage().user, process.getBuiltinModule('path') === path, process.release.name, typeof process.features, process.argv0.endsWith('node')])
