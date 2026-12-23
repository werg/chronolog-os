// SPDX-License-Identifier: MIT
// URL and URLSearchParams (the WHATWG parser's rules for the usual schemes), and node:url.
const special = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443', 'ftp:': '21', 'file:': '' }
const invalid = input => { throw Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL', input }) }
const pct = (text, keep) => text.replace(keep, c => c === ' ' ? '%20' : encodeURIComponent(c.toWellFormed()))
const PATH = /[^!$-;=@-_a-z|~%]+/g, QUERY = /[^!$-;=?-~%]+/g, SPECIAL_QUERY = /[^!$-&(-;=?-~%]+/g, FRAGMENT = /[^!#-;=?-_a-~%]+/g, USER = /[^!$-.0-9A-Z_a-z~%]+/g

const form = s => encodeURIComponent(String(s).toWellFormed()).replace(/%20/g, '+').replace(/[!'()~]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const unform = s => { try { return decodeURIComponent(s.replace(/\+/g, ' ')) } catch { return s.replace(/\+/g, ' ') } }
class URLSearchParams {
  #list = []
  #owner
  constructor(init = '', owner) {
    this.#owner = owner
    if (typeof init === 'string') this.#read(init)
    else if (init instanceof URLSearchParams) this.#list = init.#list.map(p => [...p])
    else if (init && typeof init[Symbol.iterator] === 'function') for (const [k, v] of init) this.#list.push([String(k), String(v)])
    else for (const k of Object.keys(init ?? {})) this.#list.push([k, String(init[k])])
  }
  #read(text) {
    this.#list = text.replace(/^\?/, '').split('&').filter(Boolean).map(part => {
      const at = part.indexOf('=')
      return at < 0 ? [unform(part), ''] : [unform(part.slice(0, at)), unform(part.slice(at + 1))]
    })
  }
  #changed() { this.#owner?.(this.toString()) }
  _reset(text) { this.#read(text) }
  get size() { return this.#list.length }
  append(k, v) { this.#list.push([String(k), String(v)]); this.#changed() }
  delete(k, v) { this.#list = this.#list.filter(p => !(p[0] === String(k) && (v === undefined || p[1] === String(v)))); this.#changed() }
  get(k) { return this.#list.find(p => p[0] === String(k))?.[1] ?? null }
  getAll(k) { return this.#list.filter(p => p[0] === String(k)).map(p => p[1]) }
  has(k, v) { return this.#list.some(p => p[0] === String(k) && (v === undefined || p[1] === String(v))) }
  set(k, v) {
    k = String(k)
    const at = this.#list.findIndex(p => p[0] === k)
    if (at < 0) this.#list.push([k, String(v)])
    else { this.#list[at][1] = String(v); this.#list = this.#list.filter((p, i) => i <= at || p[0] !== k) }
    this.#changed()
  }
  sort() { this.#list.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0); this.#changed() }
  forEach(fn, self) { for (const [k, v] of this.#list) fn.call(self, v, k, this) }
  *entries() { for (const p of this.#list) yield [...p] }
  *keys() { for (const p of this.#list) yield p[0] }
  *values() { for (const p of this.#list) yield p[1] }
  [Symbol.iterator]() { return this.entries() }
  toString() { return this.#list.map(([k, v]) => `${form(k)}=${form(v)}`).join('&') }
  [Symbol.for('nodejs.util.inspect.custom')](depth, options, inspect) {
    return this.#list.length ? `URLSearchParams { ${this.#list.map(([k, v]) => `${inspect(k)} => ${inspect(v)}`).join(', ')} }` : 'URLSearchParams {}'
  }
}

function segments(path, isSpecial) {
  const out = []
  const parts = path.split(isSpecial ? /[/\\]/ : '/')
  parts.forEach((part, i) => {
    const dots = part.toLowerCase().replace(/%2e/g, '.')
    const last = i === parts.length - 1
    if (dots === '..') { out.pop(); if (last) out.push('') }
    else if (dots === '.') { if (last) out.push('') }
    else out.push(pct(part, PATH))
  })
  return out.join('/')
}
function host(text, isSpecial, input) {
  if (!isSpecial) return pct(text, /[^!$-.0-9:A-Z\[\]_a-z~%]+/g)
  let name
  try { name = decodeURIComponent(text).toLowerCase() } catch { invalid(input) }
  if (/[\x00-\x20#/<>?@\\^|%]/.test(name)) invalid(input)
  if (name.startsWith('[')) return name
  if (/[^\x00-\x7f]/.test(name)) name = name.split('.').map(label => /[^\x00-\x7f]/.test(label) ? 'xn--' + punycode(label) : label).join('.')
  if (/^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+)){0,3}\.?$/.test(name)) {
    const numbers = name.replace(/\.$/, '').split('.').map(Number)
    let total = numbers.pop()
    if (numbers.some(n => n > 255) || total >= 256 ** (4 - numbers.length)) invalid(input)
    numbers.forEach((n, i) => { total += n * 256 ** (3 - i) })
    return [24, 16, 8, 0].map(s => Math.floor(total / 2 ** s) % 256).join('.')
  }
  return name
}
function punycode(label) {
  const points = Array.from(label, c => c.codePointAt(0))
  let out = points.filter(p => p < 128).map(p => String.fromCharCode(p)).join('')
  let handled = out.length
  const basic = handled
  if (basic) out += '-'
  let n = 128, delta = 0, bias = 72
  const digit = d => String.fromCharCode(d + (d < 26 ? 97 : 22))
  const adapt = (d, count, first) => {
    d = Math.floor(first ? d / 700 : d / 2)
    d += Math.floor(d / count)
    let k = 0
    while (d > 455) { d = Math.floor(d / 35); k += 36 }
    return k + Math.floor(36 * d / (d + 38))
  }
  while (handled < points.length) {
    const next = Math.min(...points.filter(p => p >= n))
    delta += (next - n) * (handled + 1)
    n = next
    for (const p of points) {
      if (p < n) delta++
      if (p !== n) continue
      let q = delta
      for (let k = 36; ; k += 36) {
        const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias
        if (q < t) break
        out += digit(t + (q - t) % (36 - t))
        q = Math.floor((q - t) / (36 - t))
      }
      out += digit(q)
      bias = adapt(delta, handled + 1, handled === basic)
      delta = 0
      handled++
    }
    delta++
    n++
  }
  return out
}

class URL {
  #u
  #params
  constructor(input, base) { this.#u = URL.#parse(String(input), base === undefined ? undefined : String(base)) }
  static #parse(raw, base) {
    let text = raw.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '').replace(/[\t\n\r]/g, '')
    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(text)
    let from = base === undefined ? undefined : URL.#parse(base)
    const protocol = scheme ? scheme[1].toLowerCase() + ':' : from?.protocol ?? invalid(raw)
    const isSpecial = Object.hasOwn(special, protocol)
    if (scheme) {
      text = text.slice(scheme[0].length)
      if (!(isSpecial && from?.protocol === protocol && !/^[/\\]{2}/.test(text))) from = undefined
    }
    const u = { protocol, username: '', password: '', hostname: '', port: '', pathname: '', search: '', hash: '', authority: false }
    let at = text.indexOf('#')
    if (at >= 0) { u.hash = at === text.length - 1 ? '' : '#' + pct(text.slice(at + 1), FRAGMENT); text = text.slice(0, at) }
    at = text.indexOf('?')
    let query
    if (at >= 0) { query = text.slice(at + 1); text = text.slice(0, at) }
    if (isSpecial) text = text.replace(/\\/g, '/')
    const authority = isSpecial && protocol !== 'file:' && !from ? /^\/*([^/]*)/.exec(text) : /^\/\/([^/]*)/.exec(text)
    if (authority) {
      u.authority = true
      text = text.slice(authority[0].length)
      let rest = authority[1]
      const user = rest.lastIndexOf('@')
      if (user >= 0) {
        const [name, ...password] = rest.slice(0, user).split(':')
        u.username = pct(name, USER)
        u.password = pct(password.join(':'), USER)
        rest = rest.slice(user + 1)
      }
      const port = /:([^:\]]*)$/.exec(rest)
      if (port) {
        if (!/^\d*$/.test(port[1]) || Number(port[1]) > 65535) invalid(raw)
        u.port = port[1] === '' || String(Number(port[1])) === special[protocol] ? '' : String(Number(port[1]))
        rest = rest.slice(0, port.index)
      }
      u.hostname = rest ? host(rest, isSpecial, raw) : ''
      if (isSpecial && protocol !== 'file:' && !u.hostname) invalid(raw)
      if (protocol === 'file:' && u.hostname === 'localhost') u.hostname = ''
      u.pathname = text ? segments(text, isSpecial).replace(/^(?!\/)/, '/') : isSpecial ? '/' : ''
    } else if (from) {
      Object.assign(u, { username: from.username, password: from.password, hostname: from.hostname, port: from.port, authority: from.authority })
      if (text.startsWith('/')) u.pathname = segments(text, isSpecial)
      else if (text) u.pathname = segments(from.pathname.slice(0, from.pathname.lastIndexOf('/') + 1) + text, isSpecial)
      else { u.pathname = from.pathname; if (query === undefined) { u.search = from.search } }
    } else if (protocol === 'file:' || isSpecial || text.startsWith('/')) {
      u.authority = isSpecial
      u.pathname = segments(text.startsWith('/') ? text : '/' + text, isSpecial)
    } else u.pathname = pct(text, /[^\x20-\x7e]+/g)
    if (query !== undefined) u.search = query ? '?' + pct(query, isSpecial ? SPECIAL_QUERY : QUERY) : ''
    return u
  }
  static canParse(input, base) { try { new URL(input, base); return true } catch { return false } }
  static parse(input, base) { try { return new URL(input, base) } catch { return null } }
  get protocol() { return this.#u.protocol }
  get username() { return this.#u.username }
  set username(v) { this.#u.username = pct(String(v), USER) }
  get password() { return this.#u.password }
  set password(v) { this.#u.password = pct(String(v), USER) }
  get hostname() { return this.#u.hostname }
  set hostname(v) { this.#u.hostname = host(String(v), Object.hasOwn(special, this.#u.protocol), v) }
  get port() { return this.#u.port }
  set port(v) { this.#u.port = String(v) === special[this.#u.protocol] ? '' : String(v).replace(/\D.*$/, '') }
  get host() { return this.#u.port ? `${this.#u.hostname}:${this.#u.port}` : this.#u.hostname }
  set host(v) { const [name, port = ''] = String(v).split(':'); this.hostname = name; if (port) this.port = port }
  get pathname() { return this.#u.pathname }
  set pathname(v) { this.#u.pathname = segments(String(v).startsWith('/') ? String(v) : '/' + v, true) }
  get search() { return this.#u.search }
  set search(v) {
    const text = String(v).replace(/^\?/, '')
    this.#u.search = text ? '?' + pct(text, SPECIAL_QUERY) : ''
    this.#params?._reset(text)
  }
  get hash() { return this.#u.hash }
  set hash(v) { const text = String(v).replace(/^#/, ''); this.#u.hash = text ? '#' + pct(text, FRAGMENT) : '' }
  get searchParams() { return this.#params ??= new URLSearchParams(this.#u.search, text => { this.#u.search = text ? '?' + text : '' }) }
  get origin() { return /^(https?|wss?|ftp):$/.test(this.#u.protocol) ? `${this.#u.protocol}//${this.host}` : 'null' }
  get href() {
    const u = this.#u
    const user = u.username || u.password ? u.username + (u.password ? ':' + u.password : '') + '@' : ''
    return u.protocol + (u.authority ? '//' + user + this.host : '') + u.pathname + u.search + u.hash
  }
  set href(v) { this.#u = URL.#parse(String(v)); this.#params?._reset(this.#u.search.slice(1)) }
  toString() { return this.href }
  toJSON() { return this.href }
  [Symbol.for('nodejs.util.inspect.custom')](depth, options, inspect) {
    const parts = ['href', 'origin', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'searchParams', 'hash']
    return `URL {\n  ${parts.map(k => `${k}: ${inspect(this[k]).replaceAll('\n', '\n  ')}`).join(',\n  ')}\n}`
  }
}

const fileURLToPath = input => {
  const url = input instanceof URL ? input : new URL(input)
  if (url.protocol !== 'file:') throw Object.assign(new TypeError('The URL must be of scheme file'), { code: 'ERR_INVALID_URL_SCHEME' })
  return decodeURIComponent(url.pathname)
}
const pathToFileURL = p => {
  const path = load('path')
  const at = path.resolve(p) + (String(p).endsWith('/') && p !== '/' ? '/' : '')
  return new URL('file://' + at.split('/').map(s => encodeURIComponent(s).replace(/%(40|3A|2C|3B|3D|26|2B|24)/g, c => decodeURIComponent(c))).join('/'))
}
/** url.parse, as Node's older interface answers. */
function parse(input, parseQuery) {
  const relative = !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(input)
  const u = new URL(input, relative ? 'http://relative.invalid' : undefined)
  const query = u.search.slice(1)
  return {
    protocol: relative ? null : u.protocol, slashes: relative ? null : true, auth: u.username ? u.username + (u.password ? ':' + u.password : '') : null,
    host: relative ? null : u.host, port: u.port || null, hostname: relative ? null : u.hostname, hash: u.hash || null, search: u.search || null,
    query: parseQuery ? load('querystring').parse(query) : query || null, pathname: u.pathname,
    path: u.pathname + u.search, href: relative ? u.pathname + u.search + u.hash : u.href,
  }
}
Object.assign(exports, { URL, URLSearchParams, fileURLToPath, pathToFileURL, parse,
  format: u => u instanceof URL ? u.href : `${u.protocol}//${u.auth ? u.auth + '@' : ''}${u.host ?? u.hostname + (u.port ? ':' + u.port : '')}${u.pathname ?? ''}${u.search ?? (u.query ? '?' + load('querystring').stringify(u.query) : '')}${u.hash ?? ''}`,
  resolve: (from, to) => new URL(to, new URL(from, 'resolve://relative.invalid')).href.replace(/^resolve:\/\/relative\.invalid/, ''),
  toPath: p => typeof p === 'string' && !p.startsWith('file:') ? p : fileURLToPath(p),
})
