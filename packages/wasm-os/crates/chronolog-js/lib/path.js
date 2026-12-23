// SPDX-License-Identifier: MIT
// node:path (POSIX).
const process = globalThis.process
const check = p => {
  if (typeof p !== 'string') throw Object.assign(new TypeError('The "path" argument must be of type string'), { code: 'ERR_INVALID_ARG_TYPE' })
  return p
}
function normalizeParts(p, absolute) {
  const parts = []
  for (const part of p.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop()
      else if (!absolute) parts.push('..')
    } else parts.push(part)
  }
  return parts.join('/')
}
const path = {
  sep: '/', delimiter: ':',
  isAbsolute: p => check(p).startsWith('/'),
  normalize(p) {
    if (!check(p)) return '.'
    const absolute = p.startsWith('/')
    let out = normalizeParts(p, absolute)
    if (!out && !absolute) out = '.'
    if (out && p.endsWith('/')) out += '/'
    return (absolute ? '/' : '') + out
  },
  join(...parts) {
    const joined = parts.filter(p => check(p) !== '').join('/')
    return joined ? path.normalize(joined) : '.'
  },
  resolve(...parts) {
    let out = ''
    for (let i = parts.length - 1; i >= 0 && !out.startsWith('/'); i--) if (check(parts[i])) out = parts[i] + (out ? '/' + out : '')
    if (!out.startsWith('/')) out = process.cwd() + (out ? '/' + out : '')
    return '/' + normalizeParts(out, true)
  },
  relative(from, to) {
    const a = path.resolve(from).split('/').filter(Boolean), b = path.resolve(to).split('/').filter(Boolean)
    let same = 0
    while (same < a.length && same < b.length && a[same] === b[same]) same++
    return [...a.slice(same).map(() => '..'), ...b.slice(same)].join('/')
  },
  basename(p, suffix) {
    const trimmed = check(p).replace(/\/+$/, '')
    const name = trimmed.slice(trimmed.lastIndexOf('/') + 1)
    return suffix && name !== suffix && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name
  },
  dirname(p) {
    const trimmed = check(p).replace(/(.)\/+$/, '$1')
    const at = trimmed.lastIndexOf('/')
    if (at < 0) return '.'
    return at === 0 ? '/' : trimmed.slice(0, at).replace(/(.)\/+$/, '$1')
  },
  extname(p) {
    const name = path.basename(p)
    const at = name.lastIndexOf('.')
    return at <= 0 || name === '..' ? '' : name.slice(at)
  },
  parse(p) {
    const root = check(p).startsWith('/') ? '/' : ''
    const base = path.basename(p), ext = path.extname(p)
    let dir = path.dirname(p)
    if (dir === '.' && !p.startsWith('./')) dir = ''
    return { root, dir, base, ext, name: ext ? base.slice(0, -ext.length) : base }
  },
  format({ root, dir, base, ext, name } = {}) {
    const file = base || (name || '') + (ext ? (ext.startsWith('.') ? ext : '.' + ext) : '')
    const at = dir || root
    return at ? at === root ? at + file : `${at}/${file}` : file
  },
  toNamespacedPath: p => p,
  matchesGlob(p, pattern) { return load('glob').toRegExp(pattern).test(p) },
}
path.posix = path
Object.defineProperty(path, 'win32', { configurable: true, enumerable: true, get: () => { const win32 = load('win32'); win32.posix = path; Object.defineProperty(path, 'win32', { configurable: true, enumerable: true, writable: true, value: win32 }); return win32 } })
path.default = path
module.exports = path
