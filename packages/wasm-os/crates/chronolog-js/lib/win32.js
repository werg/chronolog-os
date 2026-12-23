// SPDX-License-Identifier: MIT
// node:path's Windows paths.
const check = p => {
  if (typeof p !== 'string') throw Object.assign(new TypeError('The "path" argument must be of type string'), { code: 'ERR_INVALID_ARG_TYPE' })
  return p
}
/** [device, is it rooted, what follows]: `C:`, `\\server\share` or nothing, then the path. */
function split(p) {
  const unc = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)([\\/]*)/.exec(p)
  if (unc) return [`\\\\${unc[1]}\\${unc[2]}`, true, p.slice(unc[0].length), unc[0].length]
  const drive = /^[A-Za-z]:/.exec(p)?.[0] ?? ''
  const rest = p.slice(drive.length)
  return /^[\\/]/.test(rest) ? [drive, true, rest.slice(1), drive.length + 1] : [drive, false, rest, drive.length]
}
function tidy(p, rooted) {
  const parts = []
  for (const part of p.split(/[\\/]+/)) {
    if (!part || part === '.') continue
    if (part !== '..') parts.push(part)
    else if (parts.length && parts.at(-1) !== '..') parts.pop()
    else if (!rooted) parts.push('..')
  }
  return parts.join('\\')
}
/** Where the last name starts, past a drive's letter. */
const nameOf = p => {
  const from = /^[A-Za-z]:/.test(p) ? 2 : 0
  const trimmed = p.slice(from).replace(/[\\/]+$/, '')
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1)
}
const win32 = {
  sep: '\\', delimiter: ';',
  isAbsolute: p => split(check(p))[1],
  normalize(p) {
    if (!check(p)) return '.'
    const [device, rooted, rest] = split(p)
    let tail = tidy(rest, rooted)
    if (!tail && !rooted) tail = '.'
    if (tail && /[\\/]$/.test(p)) tail += '\\'
    return device + (rooted ? '\\' : '') + tail
  },
  join(...parts) {
    const some = parts.filter(p => check(p) !== '')
    if (!some.length) return '.'
    // Only a first part that is one itself makes a UNC path
    let joined = some.join('\\')
    if (!/^[\\/]{2}[^\\/]/.test(some[0]) || some[0].length <= 2) joined = joined.replace(/^[\\/]{2,}/, '\\')
    return win32.normalize(joined)
  },
  resolve(...parts) {
    let device = '', tail = '', rooted = false
    for (let i = parts.length; i >= 0 && !(rooted && device); i--) {
      const p = i ? check(parts[i - 1]) : process.cwd()
      if (!p) continue
      const [d, r, rest] = split(p)
      if (d && device && d.toLowerCase() !== device.toLowerCase()) continue
      device ||= d
      if (rooted) continue
      tail = rest + '\\' + tail
      rooted = r
    }
    return device + (rooted ? '\\' : '') + tidy(tail, rooted) || '.'
  },
  relative(from, to) {
    const a = win32.resolve(from), b = win32.resolve(to)
    if (a.toLowerCase() === b.toLowerCase()) return ''
    const [x, , left] = split(a), [y, , right] = split(b)
    if (x.toLowerCase() !== y.toLowerCase()) return b
    const l = left.split('\\').filter(Boolean), r = right.split('\\').filter(Boolean)
    let same = 0
    while (same < l.length && same < r.length && l[same].toLowerCase() === r[same].toLowerCase()) same++
    return [...l.slice(same).map(() => '..'), ...r.slice(same)].join('\\')
  },
  basename(p, suffix) {
    const name = nameOf(check(p))
    return suffix && name !== suffix && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name
  },
  dirname(p) {
    check(p)
    const [, , rest, length] = split(p)
    const root = p.slice(0, length)
    const cut = /^(.*)[\\/][^\\/]+[\\/]*$/.exec(rest)
    return cut ? root + cut[1] : root || '.'
  },
  extname(p) {
    const name = nameOf(check(p)), at = name.lastIndexOf('.')
    return at <= 0 || name === '..' ? '' : name.slice(at)
  },
  parse(p) {
    const root = check(p).slice(0, split(p)[3])
    const base = p.length > root.length ? nameOf(p) : '', ext = win32.extname(base)
    const dir = win32.dirname(p)
    return { root, dir: dir === '.' && !/[\\/]/.test(p) ? '' : dir, base, ext, name: ext ? base.slice(0, -ext.length) : base }
  },
  format({ root, dir, base, ext, name } = {}) {
    const file = base || (name || '') + (ext ? (ext.startsWith('.') ? ext : '.' + ext) : '')
    const at = dir || root
    return at ? at === root ? at + file : `${at}\\${file}` : file
  },
  toNamespacedPath(p) {
    if (typeof p !== 'string' || !p) return p
    const full = win32.resolve(p)
    if (/^\\\\[^.?]/.test(full)) return `\\\\?\\UNC\\${full.slice(2)}`
    return /^[A-Za-z]:\\/.test(full) ? `\\\\?\\${full}` : p
  },
  matchesGlob: (p, pattern) => load('glob').toRegExp(pattern.replaceAll('\\', '/')).test(p.replaceAll('\\', '/')),
}
win32.win32 = win32
Object.assign(exports, win32)
