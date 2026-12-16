// SPDX-License-Identifier: MIT
// Text-oriented, synchronous WASI APIs. No network, host clock, or module search outside the guest.
(() => {
  const fs = globalThis.fs = {
    readFileSync: p => chronolog.readFile(String(p)),
    writeFileSync: (p, text) => chronolog.writeFile(String(p), String(text)),
    readdirSync: p => chronolog.readdir(String(p ?? '.')),
    existsSync: p => chronolog.exists(String(p)),
  }
  const path = globalThis.path = {
    sep: '/', delimiter: ':',
    isAbsolute: p => p.startsWith('/'),
    normalize(p) {
      const abs = p.startsWith('/')
      const parts = []
      for (const part of p.split('/')) {
        if (!part || part === '.') continue
        if (part === '..') {
          if (parts.length && parts.at(-1) !== '..') parts.pop()
          else if (!abs) parts.push('..')
        } else parts.push(part)
      }
      return (abs ? '/' : '') + (parts.join('/') || (abs ? '' : '.'))
    },
    join: (...parts) => path.normalize(parts.filter(Boolean).join('/')),
    resolve(...parts) {
      let p = process.cwd()
      for (const part of parts) p = part.startsWith('/') ? part : p + '/' + part
      return path.normalize(p)
    },
    basename(p, suffix) {
      const name = p.replace(/\/+$/u, '').split('/').pop()
      return suffix && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name
    },
    dirname(p) {
      const s = p.replace(/\/+$/u, '')
      const i = s.lastIndexOf('/')
      return i < 0 ? (p.startsWith('/') ? '/' : '.') : i === 0 ? '/' : s.slice(0, i)
    },
    extname(p) {
      const name = path.basename(p)
      const i = name.lastIndexOf('.')
      return i <= 0 || name === '..' ? '' : name.slice(i)
    },
  }
  process.cwd = () => process.env.PWD || '/mnt'
  process.platform = 'wasi'
  process.arch = 'wasm32'
  globalThis.TextEncoder = class TextEncoder {
    encode(value = '') {
      const bytes = []
      for (const ch of String(value)) {
        let n = ch.codePointAt(0)
        if (n >= 0xd800 && n <= 0xdfff) n = 0xfffd
        if (n < 128) bytes.push(n)
        else if (n < 2048) bytes.push(192 | n >> 6, 128 | n & 63)
        else if (n < 65536) bytes.push(224 | n >> 12, 128 | n >> 6 & 63, 128 | n & 63)
        else bytes.push(240 | n >> 18, 128 | n >> 12 & 63, 128 | n >> 6 & 63, 128 | n & 63)
      }
      return new Uint8Array(bytes)
    }
  }
  globalThis.TextDecoder = class TextDecoder {
    decode(bytes = []) {
      let text = ''
      const b = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes)
      for (let i = 0; i < b.length;) {
        const first = b[i++]
        if (first < 128) { text += String.fromCharCode(first); continue }
        const len = first < 194 || first > 244 ? 0 : first < 224 ? 1 : first < 240 ? 2 : 3
        let cp = first & (63 >> len)
        let read = 0
        while (read < len && (b[i] & 192) === 128) {
          cp = (cp << 6) | (b[i++] & 63)
          read++
        }
        const valid = len && read === len && cp >= [0, 128, 2048, 65536][len] &&
          cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
        text += String.fromCodePoint(valid ? cp : 0xfffd)
      }
      return text
    }
  }
  const Buffer = globalThis.Buffer = class Buffer extends Uint8Array {
    static isBuffer(b) { return b instanceof Buffer }
    static alloc(n, fill = 0) { return new Buffer(n).fill(fill) }
    static from(value, encoding = 'utf8') {
      if (typeof value !== 'string') return new Buffer(value)
      if (encoding === 'hex') return new Buffer((value.match(/../gu) ?? []).map(s => parseInt(s, 16)))
      if (!/^utf-?8$/iu.test(encoding)) throw new Error('Unsupported encoding: ' + encoding)
      return new Buffer(new TextEncoder().encode(value))
    }
    toString(encoding = 'utf8') {
      if (encoding === 'hex') return Array.from(this, n => n.toString(16).padStart(2, '0')).join('')
      if (!/^utf-?8$/iu.test(encoding)) throw new Error('Unsupported encoding: ' + encoding)
      return new TextDecoder().decode(this)
    }
  }
  globalThis.crypto = {
    createHash(algorithm) {
      if (algorithm !== 'sha256') throw new Error('Only sha256 is available')
      let data = ''
      return {
        update(s) {
          data += typeof s === 'string' ? s : new TextDecoder().decode(s)
          return this
        },
        digest(encoding) {
          const hex = chronolog.sha256(data)
          if (encoding === 'hex') return hex
          if (encoding === undefined) return Buffer.from(hex, 'hex')
          throw new Error('Unsupported hash encoding: ' + encoding)
        },
      }
    },
    createHmac(algorithm, key) {
      if (algorithm !== 'sha256') throw new Error('Only sha256 is available')
      const kStr = typeof key === 'string' ? key : new TextDecoder().decode(key)
      let kBytes = new TextEncoder().encode(kStr)
      if (kBytes.length > 64) kBytes = Buffer.from(chronolog.sha256(kStr), 'hex')
      const ipad = new Uint8Array(64).fill(0x36), opad = new Uint8Array(64).fill(0x5c)
      for (let i = 0; i < kBytes.length; i++) { ipad[i] ^= kBytes[i]; opad[i] ^= kBytes[i] }
      let data = ''
      return {
        update(s) { data += typeof s === 'string' ? s : new TextDecoder().decode(s); return this },
        digest(encoding) {
          const inner = Buffer.from(chronolog.sha256(String.fromCharCode(...ipad) + data), 'hex')
          const hex = chronolog.sha256(String.fromCharCode(...opad) + String.fromCharCode(...inner))
          if (encoding === 'hex') return hex
          if (encoding === undefined) return Buffer.from(hex, 'hex')
          throw new Error('Unsupported hash encoding: ' + encoding)
        },
      }
    },
    getRandomValues(arr) {
      for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256)
      return arr
    },
    randomBytes(n) { return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(n))) },
    randomUUID() {
      const b = globalThis.crypto.getRandomValues(new Uint8Array(16))
      b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80
      const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
    },
    timingSafeEqual(a, b) {
      const ua = new Uint8Array(a.buffer || a, a.byteOffset || 0, a.byteLength ?? a.length)
      const ub = new Uint8Array(b.buffer || b, b.byteOffset || 0, b.byteLength ?? b.length)
      if (ua.length !== ub.length) throw new RangeError('Input buffers must have the same byte length')
      let diff = 0
      for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i]
      return diff === 0
    },
  }
  // Deterministic in-process localhost loopback for node:http + fetch (zero OS sockets needed in WASI)
  const loopbackServers = new Map()
  let nextEphemeralPort = 30000
  const parseUrl = raw => {
    const m = /^(https?):\/\/([^/:]+)(?::(\d+))?(\/.*)?$/u.exec(String(raw))
    if (!m) throw new TypeError('Invalid URL: ' + raw)
    return { protocol: m[1] + ':', hostname: m[2], port: m[3] ? Number(m[3]) : (m[1] === 'https' ? 443 : 80), pathname: m[4] || '/' }
  }
  const dispatchLoopback = (opts, bodyText) => {
    const host = opts.hostname || opts.host || '127.0.0.1'
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
      throw new Error('HTTP_LOOPBACK_ONLY: external HTTP requires owner-approved curl/chronolog.http')
    }
    const port = Number(opts.port || 80)
    const handler = loopbackServers.get(port)
    if (!handler) throw new Error('ECONNREFUSED: no loopback server listening on port ' + port)
    const reqHeaders = Object.fromEntries(Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]))
    const reqListeners = {}
    const req = {
      method: (opts.method || 'GET').toUpperCase(),
      url: opts.path || opts.pathname || '/',
      headers: reqHeaders,
      on(ev, fn) { (reqListeners[ev] ||= []).push(fn); return this },
    }
    let statusCode = 200
    const resHeaders = {}
    const chunks = []
    let ended = false
    let resolveDone
    const done = new Promise(r => { resolveDone = r })
    const res = {
      get statusCode() { return statusCode },
      set statusCode(v) { statusCode = Number(v) },
      setHeader(k, v) { resHeaders[String(k).toLowerCase()] = String(v) },
      getHeader(k) { return resHeaders[String(k).toLowerCase()] },
      writeHead(code, hdrs) { statusCode = Number(code); if (hdrs) for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = String(v); return this },
      write(chunk) { if (chunk !== undefined && chunk !== null) chunks.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)); return true },
      end(chunk) { if (chunk !== undefined && chunk !== null) this.write(chunk); if (!ended) { ended = true; resolveDone({ statusCode, headers: resHeaders, body: chunks.join('') }) } },
    }
    handler(req, res)
    if (bodyText) for (const fn of reqListeners.data || []) fn(Buffer.from(bodyText))
    for (const fn of reqListeners.end || []) fn()
    return done
  }
  const nodeHttp = globalThis.__nodeHttp = {
    createServer(handler) {
      let boundPort = null
      return {
        listen(port = 0, hostOrCb, maybeCb) {
          const cb = typeof port === 'function' ? port : typeof hostOrCb === 'function' ? hostOrCb : maybeCb
          boundPort = typeof port === 'number' && port > 0 ? port : nextEphemeralPort++
          loopbackServers.set(boundPort, handler)
          if (typeof cb === 'function') cb()
          return this
        },
        address() { return boundPort === null ? null : { address: '127.0.0.1', family: 'IPv4', port: boundPort } },
        close(cb) { if (boundPort !== null) loopbackServers.delete(boundPort); boundPort = null; if (typeof cb === 'function') cb(); return this },
      }
    },
    request(urlOrOpts, optsOrCb, maybeCb) {
      let opts = typeof urlOrOpts === 'string' ? parseUrl(urlOrOpts) : { ...urlOrOpts }
      let cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb
      if (typeof optsOrCb === 'object' && optsOrCb !== null) opts = { ...opts, ...optsOrCb }
      let body = ''
      const errHandlers = []
      return {
        write(chunk) { body += String(chunk); return true },
        on(ev, fn) { if (ev === 'error') errHandlers.push(fn); return this },
        end(chunk) {
          if (chunk !== undefined) body += String(chunk)
          Promise.resolve().then(() => dispatchLoopback(opts, body)).then(result => {
            if (typeof cb === 'function') {
              const incoming = {
                statusCode: result.statusCode,
                headers: result.headers,
                on(ev, fn) {
                  if (ev === 'data' && result.body.length) fn(Buffer.from(result.body))
                  if (ev === 'end') fn()
                  return this
                },
              }
              cb(incoming)
            }
          }, err => { for (const fn of errHandlers) fn(err) })
        },
      }
    },
    get(urlOrOpts, optsOrCb, maybeCb) {
      const req = nodeHttp.request(urlOrOpts, optsOrCb, maybeCb)
      req.end()
      return req
    },
  }
  globalThis.fetch = async (url, init = {}) => {
    const parsed = parseUrl(url)
    const r = await dispatchLoopback({ ...parsed, method: init.method || 'GET', headers: init.headers || {} }, init.body ? String(init.body) : '')
    return {
      ok: r.statusCode >= 200 && r.statusCode < 300,
      status: r.statusCode,
      headers: { get: k => r.headers[String(k).toLowerCase()] ?? null },
      text: async () => r.body,
      json: async () => JSON.parse(r.body),
    }
  }
  const deepEq = (a, b) => {
    if (Object.is(a, b)) return true
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
    if (Array.isArray(a) !== Array.isArray(b)) return false
    if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEq(v, b[i]))
    const ka = Object.keys(a), kb = Object.keys(b)
    return ka.length === kb.length && ka.every(k => Object.hasOwn(b, k) && deepEq(a[k], b[k]))
  }
  const failAssert = (msg, a, b) => { throw new Error(msg || `AssertionError: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`) }
  const assertApi = Object.assign((v, msg) => { if (!v) failAssert(msg || `AssertionError: expected truthy, got ${v}`) }, {
    ok: (v, msg) => { if (!v) failAssert(msg || `AssertionError: expected truthy, got ${v}`) },
    equal: (a, b, msg) => { if (!Object.is(a, b)) failAssert(msg, a, b) },
    strictEqual: (a, b, msg) => { if (!Object.is(a, b)) failAssert(msg, a, b) },
    notEqual: (a, b, msg) => { if (Object.is(a, b)) failAssert(msg || `AssertionError: values should differ`) },
    notStrictEqual: (a, b, msg) => { if (Object.is(a, b)) failAssert(msg || `AssertionError: values should differ`) },
    deepEqual: (a, b, msg) => { if (!deepEq(a, b)) failAssert(msg, a, b) },
    deepStrictEqual: (a, b, msg) => { if (!deepEq(a, b)) failAssert(msg, a, b) },
    match: (s, re, msg) => { if (!re.test(String(s))) failAssert(msg || `AssertionError: ${s} did not match ${re}`) },
    fail: msg => failAssert(msg || 'AssertionError: failed'),
    throws(fn, check, msg) {
      let caught = null
      try { fn() } catch (e) { caught = e }
      if (!caught) failAssert(msg || 'AssertionError: Missing expected exception')
      if (check instanceof RegExp && !check.test(String(caught.message || caught))) failAssert(msg || `Unexpected error: ${caught}`)
      if (typeof check === 'function' && !check(caught)) failAssert(msg || `Error predicate failed: ${caught}`)
    },
    async rejects(fn, check, msg) {
      let caught = null
      try { await (typeof fn === 'function' ? fn() : fn) } catch (e) { caught = e }
      if (!caught) failAssert(msg || 'AssertionError: Missing expected rejection')
      if (check instanceof RegExp && !check.test(String(caught.message || caught))) failAssert(msg || `Unexpected error: ${caught}`)
      if (typeof check === 'function' && !check(caught)) failAssert(msg || `Error predicate failed: ${caught}`)
    },
  })
  globalThis.__nodeAssert = assertApi
  let testPass = 0, testFail = 0
  const runTestCase = (name, fn) => {
    try {
      const res = fn()
      if (res && typeof res.then === 'function') {
        return res.then(() => { testPass++; console.log('ok - ' + name) }, err => {
          testFail++; console.error('not ok - ' + name + ': ' + (err?.message || err)); process.exit(1)
        })
      }
      testPass++; console.log('ok - ' + name)
    } catch (err) {
      testFail++; console.error('not ok - ' + name + ': ' + (err?.message || err)); process.exit(1)
    }
  }
  globalThis.__nodeTest = Object.assign(runTestCase, { test: runTestCase, it: runTestCase, describe: (_n, fn) => fn() })

  const tryFile = p => {
    if (fs.existsSync(p) && !p.endsWith('/')) {
      try { fs.readFileSync(p); return p } catch {}
    }
    for (const ext of ['.mjs', '.js', '/index.mjs', '/index.js']) {
      const cand = p + ext
      if (fs.existsSync(cand)) { try { fs.readFileSync(cand); return cand } catch {} }
    }
    return null
  }
  const resolvePkgEntry = (dir, subpath) => {
    const pkgFile = path.join(dir, 'package.json')
    if (fs.existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile))
        const key = subpath ? './' + subpath : '.'
        const pick = exp => typeof exp === 'string' ? exp : (exp && typeof exp === 'object' ? (pick(exp.import) || pick(exp.default) || pick(exp.module) || pick(exp.require)) : null)
        let entry = null
        if (pkg.exports) {
          entry = typeof pkg.exports === 'string' ? (subpath ? null : pkg.exports) : pick(pkg.exports[key])
        }
        if (!entry && !subpath) entry = pkg.module || pkg.main || 'index.js'
        if (entry) {
          const hit = tryFile(path.resolve(dir, entry))
          if (hit) return hit
        }
      } catch {}
    }
    return tryFile(subpath ? path.join(dir, subpath) : dir)
  }
  const modules = JSON.parse(process.env.CHRONOLOG_JS_MODULES || '{}')
  globalThis.__modulePath = (base, name) => {
    if (name.startsWith('node:')) return name
    if (name.startsWith('.') || name.startsWith('/')) {
      const resolved = path.resolve(path.dirname(base), name)
      return tryFile(resolved) || resolved
    }
    if (Object.hasOwn(modules, name)) return modules[name]
    const parts = name.split('/')
    const pkgName = name.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
    const subpath = name.startsWith('@') ? parts.slice(2).join('/') : parts.slice(1).join('/')
    let dir = path.dirname(base.startsWith('/') ? base : path.resolve(base))
    for (let i = 0; i < 16; i++) {
      const hit = resolvePkgEntry(path.join(dir, 'node_modules', pkgName), subpath)
      if (hit) return hit
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    const rootHit = resolvePkgEntry(path.join('/mnt/node_modules', pkgName), subpath)
    if (rootHit) return rootHit
    const pkgHit = resolvePkgEntry(path.join('/pkg', pkgName, 'lib'), subpath)
    if (pkgHit) return pkgHit
    throw new Error('Unmapped module: ' + name)
  }
  globalThis.__discoverTests = (roots) => {
    const found = []
    const isTest = name => /(?:^|\.)test\.[cm]?js$|_test\.[cm]?js$/u.test(name)
    const walk = p => {
      const abs = path.resolve(p)
      if (!fs.existsSync(abs)) return
      try {
        const entries = fs.readdirSync(abs).sort()
        for (const name of entries) {
          if (name === 'node_modules' || name === '.git') continue
          walk(path.join(abs, name))
        }
      } catch {
        if (isTest(path.basename(abs))) found.push(abs)
      }
    }
    const targets = roots && roots.length ? roots : ['.']
    for (const t of targets) {
      const abs = path.resolve(t)
      try { fs.readdirSync(abs); walk(abs) } catch { if (fs.existsSync(abs)) found.push(abs) }
    }
    return found
  }
})()
