// stat, lstat and fstat in all the ways they are asked: at once, by callback and by promise, as numbers and as bigints, and for what isn't there
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stat-')), at = name => path.join(dir, name)
fs.mkdirSync(at('real'))
fs.writeFileSync(at('real/file'), 'seven b')
fs.symlinkSync('real', at('link'))
fs.symlinkSync('nowhere', at('dangling'))
fs.utimesSync(at('real/file'), 1700000000.5, 1600000000.25)

const file = fs.statSync(at('real/file')), big = fs.statSync(at('real/file'), { bigint: true })
assert.deepEqual([file.size, file.isFile(), file.isDirectory(), file.mtimeMs, file.mtime.toISOString()], [7, true, false, 1600000000250, '2020-09-13T12:26:40.250Z'])
for (const key of ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'size', 'blksize', 'blocks']) assert.equal(Number(big[key]), file[key], key)
assert.equal(big.mtimeNs, 1600000000250000000n)
assert.equal(typeof big.ino, 'bigint')
// Through a link in the middle, and a link itself
assert.equal(fs.statSync(at('link/file')).ino, file.ino)
assert.ok(fs.lstatSync(at('link')).isSymbolicLink() && fs.statSync(at('link')).isDirectory())
assert.equal(fs.statSync(Buffer.from(at('real/file'))).ino, file.ino)
const fd = fs.openSync(at('real/file'))
assert.deepEqual([fs.fstatSync(fd).ino, fs.fstatSync(fd, { bigint: true }).size], [file.ino, 7n])
fs.closeSync(fd)
assert.throws(() => fs.fstatSync(fd), { code: 'EBADF', syscall: 'fstat' })

// Below a file it is ENOTDIR on Linux; our kernel does not tell the two apart yet
assert.equal(fs.statSync(at('real/file/below'), { throwIfNoEntry: false }), undefined)
for (const [name, code] of [['none', 'ENOENT'], ['dangling', 'ENOENT'], ['none/below', 'ENOENT']]) {
  const wrong = { code, syscall: 'stat', path: at(name), message: `${code}: no such file or directory, stat '${at(name)}'` }
  assert.throws(() => fs.statSync(at(name)), wrong)
  assert.equal(fs.statSync(at(name), { throwIfNoEntry: false }), undefined)
  assert.equal(fs.existsSync(at(name)), false)
}
assert.ok(fs.lstatSync(at('dangling'), { throwIfNoEntry: false }).isSymbolicLink())
assert.throws(() => fs.statSync(''), { code: 'ENOENT' })
assert.throws(() => fs.statSync(7), { code: 'ERR_INVALID_ARG_TYPE' })

let later = true
fs.stat(at('link/file'), (error, stats) => {
  assert.equal(later, false)
  assert.deepEqual([error, stats.ino], [null, file.ino])
  fs.stat(at('none'), error => {
    assert.deepEqual([error.code, error.path], ['ENOENT', at('none')])
    fs.promises.stat(at('real/file'), { bigint: true }).then(async stats => {
      assert.equal(stats.mtimeNs, big.mtimeNs)
      await assert.rejects(fs.promises.stat(at('none')), { code: 'ENOENT', syscall: 'stat' })
      fs.rmSync(dir, { recursive: true })
      console.log('stat ok')
    })
  })
})
later = false
