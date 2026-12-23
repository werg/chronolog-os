// SPDX-License-Identifier: MIT
// Glob patterns (`*`, `**`, `?`, `{a,b}`, classes), for fs.globSync and path.matchesGlob.
exports.toRegExp = pattern => {
  let out = '', braces = 0
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*' && pattern[i + 1] === '*') {
      i++
      if (pattern[i + 1] === '/') { i++; out += '(?:(?!\\.)[^/]*/)*' } else out += '(?:(?!\\.)[^/]*(?:/(?!\\.)[^/]*)*)'
    } else if (c === '*') out += (i === 0 || pattern[i - 1] === '/' ? '(?!\\.)' : '') + '[^/]*'
    else if (c === '?') out += '[^/]'
    else if (c === '{') { braces++; out += '(?:' }
    else if (c === '}' && braces) { braces--; out += ')' }
    else if (c === ',' && braces) out += '|'
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 2)
      if (end < 0) out += '\\['
      else { out += '[' + pattern.slice(i + 1, end).replace(/^!/, '^') + ']'; i = end }
    } else out += c.replace(/[.+^$()|\\\]}]/, '\\$&')
  }
  return new RegExp('^' + out + '$')
}
