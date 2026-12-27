// path.posix, realpath and node_modules' folders against Node's own way, one character after the other
const assert = require('assert'), fs = require('fs'), os = require('os'), Module = require('module'), { posix } = require('path')
function normalizeString(path, above) {
  let res = '', length = 0, slash = -1, dots = 0, code = 0
  for (let i = 0; i <= path.length; ++i) {
    if (i < path.length) code = path.charCodeAt(i); else if (code === 47) break; else code = 47
    if (code === 47) {
      if (slash === i - 1 || dots === 1) { /* nothing */ } else if (dots === 2) {
        if (res.length < 2 || length !== 2 || !res.endsWith('..')) {
          if (res.length > 2) { const at = res.length - length - 1; if (at === -1) { res = ''; length = 0 } else { res = res.slice(0, at); length = res.length - 1 - res.lastIndexOf('/') } slash = i; dots = 0; continue }
          if (res.length !== 0) { res = ''; length = 0; slash = i; dots = 0; continue }
        }
        if (above) { res += res.length > 0 ? '/..' : '..'; length = 2 }
      } else { res = res.length > 0 ? res + '/' + path.slice(slash + 1, i) : path.slice(slash + 1, i); length = i - slash - 1 }
      slash = i; dots = 0
    } else if (code === 46 && dots !== -1) ++dots; else dots = -1
  }
  return res
}
const normalize = path => { if (path === '') return '.'; const root = path[0] === '/', end = path.at(-1) === '/'; let out = normalizeString(path, !root); if (out === '') return root ? '/' : end ? './' : '.'; if (end) out += '/'; return root ? '/' + out : out }
const dirname = path => { if (path === '') return '.'; let end = -1, tail = true; for (let i = path.length - 1; i >= 1; --i) { if (path[i] === '/') { if (!tail) { end = i; break } } else tail = false } return end === -1 ? path[0] === '/' ? '/' : '.' : path[0] === '/' && end === 1 ? '//' : path.slice(0, end) }
const basename = path => { let start = 0, end = -1, tail = true; for (let i = path.length - 1; i >= 0; --i) { if (path[i] === '/') { if (!tail) { start = i + 1; break } } else if (end === -1) { tail = false; end = i + 1 } } return end === -1 ? '' : path.slice(start, end) }
const relative = (from, to) => { // the same way as Node's, by its parts
  from = normalizeString(from, false); to = normalizeString(to, false)
  if (from === to) return ''
  let i = 0, common = -1; const length = Math.min(from.length, to.length)
  for (; i < length; i++) { if (from[i] !== to[i]) break; if (from[i] === '/') common = i }
  if (i === length) { if (to.length > length) { if (to[i] === '/') return to.slice(i + 1); if (i === 0) return to } else if (from.length > length) { if (from[i] === '/') common = i; else if (i === 0) common = 0 } }
  let out = ''; for (i = common + 1; i <= from.length; i++) if (i === from.length || from[i] === '/') out += out === '' ? '..' : '/..'
  return out + ('/' + to).slice(common + 1)
}
const parts = ['', '/', '//', '.', '..', '...', 'a', 'bc', '.b', 'b.', '..c', 'node_modules', 'xnode_modules', 'é😀']
let said = 0
for (const a of parts) for (const b of parts) for (const c of parts) for (const d of parts) {
  for (const path of [a + b + c + d, [a, b, c, d].join('/')]) {
    assert.strictEqual(posix.normalize(path), normalize(path), JSON.stringify(path))
    assert.strictEqual(posix.dirname(path), dirname(path), JSON.stringify(path))
    assert.strictEqual(posix.basename(path), basename(path), JSON.stringify(path))
    assert.strictEqual(posix.resolve('/w/v', path), '/' + normalizeString(path[0] === '/' ? path : `/w/v/${path}`, false), JSON.stringify(path))
    said++
  }
}
const whole = parts.flatMap(a => parts.flatMap(b => ['/' + a + '/' + b, '/a/' + a + '/' + b]))
for (const from of whole) for (const to of whole) assert.strictEqual(posix.relative(from, to), relative(from, to), JSON.stringify([from, to]))
for (const from of ['/', '/a', '/a/node_modules', '/node_modules/b/node_modules/@c/d', '/xnode_modules/node_modulesx']) {
  const folders = []
  for (let at = from; at !== '/'; at = dirname(at)) if (basename(at) !== 'node_modules') folders.push(at + '/node_modules')
  assert.deepStrictEqual(Module._nodeModulePaths(from), [...folders, '/node_modules'])
}
const dir = fs.realpathSync(fs.mkdtempSync(os.tmpdir() + '/paths-'))
fs.mkdirSync(dir + '/real/in', { recursive: true }); fs.writeFileSync(dir + '/real/in/f', ''); fs.symlinkSync('real', dir + '/link'); fs.symlinkSync('../link/in/f', dir + '/real/f'); fs.symlinkSync('round', dir + '/round')
assert.strictEqual(fs.realpathSync(dir + '/link/f'), dir + '/real/in/f')
assert.deepStrictEqual(fs.realpathSync(dir + '/link/./in/../f', 'buffer'), Buffer.from(dir + '/real/in/f'))
assert.throws(() => fs.realpathSync(dir + '/link/none'), { code: 'ENOENT', syscall: 'lstat', path: dir + '/real/none' })
assert.throws(() => fs.realpathSync(dir + '/round'), { code: 'ELOOP' })
fs.rmSync(dir, { recursive: true })
console.log(said, 'paths ok')
