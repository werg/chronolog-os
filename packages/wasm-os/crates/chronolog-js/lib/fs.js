// SPDX-License-Identifier: MIT
// node:fs and node:fs/promises over the drive. Calls finish before they return, so the callback and
// promise forms answer on the next turn.
const path = load('path')
const process = globalThis.process

// wasi-libc's errno numbers, with libuv's words.
const ERRORS = {
  2: ['EACCES', 'permission denied'], 6: ['EAGAIN', 'resource temporarily unavailable'], 8: ['EBADF', 'bad file descriptor'],
  10: ['EBUSY', 'resource busy or locked'], 20: ['EEXIST', 'file already exists'], 27: ['EINTR', 'interrupted system call'],
  28: ['EINVAL', 'invalid argument'], 29: ['EIO', 'i/o error'], 31: ['EISDIR', 'illegal operation on a directory'],
  32: ['ELOOP', 'too many symbolic links encountered'], 37: ['ENAMETOOLONG', 'name too long'], 44: ['ENOENT', 'no such file or directory'],
  45: ['ENOEXEC', 'exec format error'], 48: ['ENOMEM', 'not enough memory'], 51: ['ENOSPC', 'no space left on device'], 52: ['ENOSYS', 'function not implemented'],
  54: ['ENOTDIR', 'not a directory'], 55: ['ENOTEMPTY', 'directory not empty'], 58: ['ENOTSUP', 'operation not supported on socket'],
  63: ['EPERM', 'operation not permitted'], 64: ['EPIPE', 'broken pipe'], 69: ['EROFS', 'read-only file system'], 75: ['EXDEV', 'cross-device link not permitted'],
  76: ['EACCES', 'permission denied'],
}
function failure(number, syscall, file, dest) {
  const [code, text] = ERRORS[number] ?? ['EIO', 'i/o error']
  const where = file === undefined ? '' : ` '${file}'` + (dest === undefined ? '' : ` -> '${dest}'`)
  const error = Object.assign(new Error(`${code}: ${text}, ${syscall}${where}`), { errno: -number, code, syscall })
  if (file !== undefined) error.path = file
  if (dest !== undefined) error.dest = dest
  return error
}
const toPath = p => {
  if (typeof p === 'string') return p
  if (p instanceof Uint8Array) return new TextDecoder().decode(p)
  if (p && p.protocol === 'file:') return load('url').fileURLToPath(p)
  throw Object.assign(new TypeError('The "path" argument must be of type string or an instance of Buffer or URL'), { code: 'ERR_INVALID_ARG_TYPE' })
}
const absolute = p => {
  const text = toPath(p)
  if (text === '') return ''
  const out = path.resolve(text)
  return text.endsWith('/') && out !== '/' ? out + '/' : out
}
const encodingOf = options => typeof options === 'string' ? options : options?.encoding
const decode = (bytes, encoding) => {
  const { Buffer } = load('buffer')
  const buffer = Buffer.from(bytes)
  return encoding && encoding !== 'buffer' ? buffer.toString(encoding) : buffer
}
const encode = (data, options) => {
  if (typeof data === 'string') {
    const encoding = encodingOf(options)
    return encoding && !/^utf-?8$/i.test(encoding) ? load('buffer').Buffer.from(data, encoding) : data
  }
  if (ArrayBuffer.isView(data)) return data
  throw Object.assign(new TypeError('The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView'), { code: 'ERR_INVALID_ARG_TYPE' })
}

// Descriptors opened by openSync: the file's path and the position reads and writes are at.
const open = new Map()
let nextFd = 100

function readFileSync(file, options) {
  let bytes
  if (typeof file === 'number') {
    const entry = open.get(file)
    bytes = native.read(entry ? entry.path : file)
    if (typeof bytes === 'number') throw failure(-bytes, 'read')
  } else {
    const at = absolute(file)
    bytes = at === '/dev/stdin' ? native.read(0) : native.read(at)
    if (typeof bytes === 'number') throw failure(-bytes, -bytes === 31 ? 'read' : 'open', -bytes === 31 ? undefined : toPath(file))
  }
  return decode(bytes, encodingOf(options))
}
function writeFileSync(file, data, options) {
  const flag = options?.flag ?? 'w'
  const how = (flag.startsWith('a') ? 1 : 0) | (flag.includes('x') ? 2 : 0)
  if (typeof file === 'number') {
    const entry = open.get(file)
    const bytes = encode(data, options)
    const rc = entry ? native.write(entry.path, bytes, 1) : native.write(file, bytes)
    if (rc) throw failure(-rc, 'write')
    return
  }
  const rc = native.write(absolute(file), encode(data, options), how)
  if (rc) throw failure(-rc, 'open', toPath(file))
}
const appendFileSync = (file, data, options) =>
  writeFileSync(file, data, { ...(typeof options === 'string' ? { encoding: options } : options), flag: 'a' })

class Stats {
  constructor([mode, size, mtime, atime, ctime, ino, nlink]) {
    Object.assign(this, { dev: 1, mode, nlink, uid: process.getuid(), gid: process.getgid(), rdev: 0, blksize: 4096, ino, size,
      blocks: Math.ceil(size / 512), atimeMs: atime, mtimeMs: mtime, ctimeMs: ctime, birthtimeMs: ctime,
      atime: new Date(atime), mtime: new Date(mtime), ctime: new Date(ctime), birthtime: new Date(ctime) })
  }
  isFile() { return (this.mode & 0o170000) === 0o100000 }
  isDirectory() { return (this.mode & 0o170000) === 0o040000 }
  isSymbolicLink() { return (this.mode & 0o170000) === 0o120000 }
  isBlockDevice() { return false }
  isCharacterDevice() { return (this.mode & 0o170000) === 0o020000 }
  isFIFO() { return (this.mode & 0o170000) === 0o010000 }
  isSocket() { return false }
}
function stat(file, options, follow, syscall) {
  const result = native.stat(absolute(file), follow)
  if (typeof result !== 'number') return new Stats(result)
  if (options?.throwIfNoEntry === false && (-result === 44 || -result === 54)) return undefined
  throw failure(-result, syscall, toPath(file))
}
const statSync = (file, options) => stat(file, options, true, 'stat')
const lstatSync = (file, options) => stat(file, options, false, 'lstat')
const fstatSync = fd => statSync(open.get(fd)?.path ?? '/dev/null')
const existsSync = file => {
  try { return typeof native.stat(absolute(file), true) !== 'number' } catch { return false }
}

const op = (kind, syscall, a, b) => {
  const rc = native.op(kind, absolute(a), b === undefined ? undefined : absolute(b))
  if (typeof rc === 'number' && rc < 0) throw failure(-rc, syscall, toPath(a), b === undefined ? undefined : toPath(b))
  return rc
}
function mkdirSync(file, options) {
  const recursive = typeof options === 'object' && options?.recursive
  if (!recursive) { op(0, 'mkdir', file); return undefined }
  const at = path.resolve(toPath(file))
  let first
  let made = ''
  for (const part of at.split('/').filter(Boolean)) {
    made += '/' + part
    const found = native.stat(made, true)
    if (typeof found !== 'number') {
      if ((found[0] & 0o170000) !== 0o040000) throw failure(made === at ? 20 : 54, 'mkdir', toPath(file))
      continue
    }
    const rc = native.op(0, made)
    if (rc < 0 && -rc !== 20) throw failure(-rc, 'mkdir', toPath(file))
    first ??= made
  }
  return first
}
class Dirent {
  constructor(name, parent, mode) { this.name = name; this.parentPath = parent; this.path = parent; this.mode = mode }
  isFile() { return (this.mode & 0o170000) === 0o100000 }
  isDirectory() { return (this.mode & 0o170000) === 0o040000 }
  isSymbolicLink() { return (this.mode & 0o170000) === 0o120000 }
}
function list(file) {
  const names = native.readdir(absolute(file))
  if (typeof names === 'number') throw failure(-names, 'scandir', toPath(file))
  return names.sort()
}
function readdirSync(file, options) {
  const withTypes = options?.withFileTypes, recursive = options?.recursive
  if (!withTypes && !recursive) return list(file)
  const out = []
  const walk = (dir, under) => {
    for (const name of list(dir)) {
      const at = path.resolve(dir, name)
      const mode = native.stat(at, false)[0] ?? 0
      out.push(withTypes ? new Dirent(name, dir, mode) : under + name)
      if (recursive && (mode & 0o170000) === 0o040000) walk(at, under + name + '/')
    }
  }
  walk(toPath(file), '')
  return out
}
const rmdirSync = (file, options) => { if (options?.recursive) rmSync(file, options); else op(1, 'rmdir', file) }
const unlinkSync = file => { op(2, 'unlink', file) }
function rmSync(file, options = {}) {
  const found = native.stat(absolute(file), false)
  if (typeof found === 'number') {
    if (options.force && -found === 44) return
    throw failure(-found, 'lstat', toPath(file))
  }
  if ((found[0] & 0o170000) !== 0o040000) return unlinkSync(file)
  if (!options.recursive) throw Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${toPath(file)}`), { code: 'ERR_FS_EISDIR' })
  for (const name of list(file)) rmSync(path.join(toPath(file), name), options)
  op(1, 'rmdir', file)
}
const renameSync = (from, to) => { op(3, 'rename', from, to) }
function symlinkSync(target, at) {
  const rc = native.op(4, toPath(target), absolute(at))
  if (rc < 0) throw failure(-rc, 'symlink', toPath(target), toPath(at))
}
const readlinkSync = file => op(5, 'readlink', file)
const truncateSync = (file, length = 0) => {
  const rc = native.op(6, absolute(file), String(length))
  if (rc < 0) throw failure(-rc, 'open', toPath(file))
}
function copyFileSync(from, to, mode = 0) {
  if (mode & 1 && existsSync(to)) throw failure(20, 'copyfile', toPath(from), toPath(to))
  const bytes = native.read(absolute(from))
  if (typeof bytes === 'number') throw failure(-bytes, 'copyfile', toPath(from), toPath(to))
  const rc = native.write(absolute(to), new Uint8Array(bytes), 0)
  if (rc) throw failure(-rc, 'copyfile', toPath(from), toPath(to))
}
function cpSync(from, to, options = {}) {
  if (options.filter && !options.filter(toPath(from), toPath(to))) return
  const found = statSync(from)
  if (found.isDirectory()) {
    if (!options.recursive) throw Object.assign(new Error(`Recursive option is required to copy a directory: ${toPath(from)}`), { code: 'ERR_FS_EISDIR' })
    mkdirSync(to, { recursive: true })
    for (const name of list(from)) cpSync(path.join(toPath(from), name), path.join(toPath(to), name), options)
  } else if (options.force === false && existsSync(to)) {
    if (options.errorOnExist) throw failure(20, 'cp', toPath(to))
  } else {
    mkdirSync(path.dirname(path.resolve(toPath(to))), { recursive: true })
    copyFileSync(from, to)
  }
}
function accessSync(file) { statSync(file) }
const realpathSync = file => {
  let out = '/'
  const parts = path.resolve(toPath(file)).split('/').filter(Boolean)
  for (let hops = 0; parts.length;) {
    const at = path.join(out, parts.shift())
    const found = native.stat(at, false)
    if (typeof found === 'number') throw failure(-found, 'lstat', at)
    if ((found[0] & 0o170000) !== 0o120000) { out = at; continue }
    if (++hops > 32) throw failure(32, 'realpath', toPath(file))
    const target = path.resolve(out, readlinkSync(at))
    parts.unshift(...target.split('/').filter(Boolean))
    out = '/'
  }
  return out
}
realpathSync.native = realpathSync
const mkdtempSync = prefix => {
  const at = toPath(prefix) + Math.random().toString(36).slice(2, 8)
  op(0, 'mkdtemp', at)
  return at
}
// Modes are the drive's: a change is accepted and does nothing.
const chmodSync = file => { statSync(file) }
const utimesSync = file => { statSync(file) }

function openSync(file, flags = 'r') {
  const at = absolute(file)
  const text = typeof flags === 'number' ? 'r+' : flags
  if (text.startsWith('r')) statSync(file)
  else if (text.includes('x') && existsSync(file)) throw failure(20, 'open', toPath(file))
  else if (text.startsWith('w') || !existsSync(file)) writeFileSync(file, '')
  const fd = nextFd++
  open.set(fd, { path: at, position: 0, append: text.startsWith('a') })
  return fd
}
const closeSync = fd => { if (!open.delete(fd) && fd > 2) throw failure(8, 'close') }
function readSync(fd, buffer, offset = 0, length = buffer.byteLength - offset, position = null) {
  if (typeof offset === 'object' && offset !== null) ({ offset = 0, length = buffer.byteLength - offset, position = null } = offset)
  if (fd === 0) {
    const bytes = native.read(0, length)
    buffer.set(new Uint8Array(bytes), offset)
    return bytes.byteLength
  }
  const entry = open.get(fd)
  if (!entry) throw failure(8, 'read')
  const all = new Uint8Array(native.read(entry.path))
  const at = position ?? entry.position
  const piece = all.subarray(at, at + length)
  new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).set(piece, offset)
  if (position === null) entry.position += piece.length
  return piece.length
}
function writeSync(fd, data, a, b, c) {
  const { Buffer } = load('buffer')
  let bytes, position = null
  if (typeof data === 'string') { bytes = Buffer.from(data, b ?? 'utf8'); position = a ?? null }
  else { const offset = a ?? 0; bytes = new Uint8Array(data.buffer, data.byteOffset + offset, b ?? data.byteLength - offset); position = c ?? null }
  if (fd === 1 || fd === 2) { native.write(fd, bytes); return bytes.length }
  const entry = open.get(fd)
  if (!entry) throw failure(8, 'write')
  const old = new Uint8Array(native.read(entry.path))
  const at = entry.append ? old.length : position ?? entry.position
  const next = new Uint8Array(Math.max(old.length, at + bytes.length))
  next.set(old)
  next.set(bytes, at)
  const rc = native.write(entry.path, next, 0)
  if (rc) throw failure(-rc, 'write')
  if (position === null) entry.position = at + bytes.length
  return bytes.length
}
function globSync(patterns, options = {}) {
  const { toRegExp } = load('glob')
  const tests = [patterns].flat().map(toRegExp)
  const cwd = options.cwd ? toPath(options.cwd) : '.'
  const out = []
  const walk = (dir, under) => {
    for (const name of list(dir)) {
      if (name === 'node_modules') continue
      const at = under + name
      if (tests.some(t => t.test(at))) out.push(at)
      if ((native.stat(path.resolve(path.join(dir, name)), false)[0] & 0o170000) === 0o040000) walk(path.join(dir, name), at + '/')
    }
  }
  walk(cwd, '')
  return out.sort()
}
function createReadStream(file, options) {
  const { EventEmitter } = load('events')
  const stream = new EventEmitter()
  let encoding = encodingOf(options), started = false, data
  const start = () => {
    if (started) return
    started = true
    setImmediate(() => {
      try { data = readFileSync(file, encoding ? { encoding } : undefined) } catch (error) { stream.emit('error', error); return }
      stream.emit('open')
      if (data.length) stream.emit('data', data)
      stream.emit('end')
      stream.emit('close')
    })
  }
  stream.setEncoding = e => { encoding = e; return stream }
  stream.listenerAdded = start
  stream.pipe = target => { stream.on('data', chunk => target.write(chunk)); stream.on('end', () => { if (target.fd !== 1 && target.fd !== 2) target.end() }); return target }
  stream[Symbol.asyncIterator] = () => EventEmitter.queue((push, end, fail) => { stream.on('error', fail); stream.on('end', end); stream.on('data', push) })
  start()
  return stream
}
function createWriteStream(file, options) {
  const { EventEmitter } = load('events')
  const stream = new EventEmitter()
  writeFileSync(file, '', { flag: options?.flags ?? 'w' })
  let ended = false
  stream.write = (chunk, encoding, callback) => {
    appendFileSync(file, chunk, typeof encoding === 'string' ? encoding : undefined)
    const done = typeof encoding === 'function' ? encoding : callback
    if (done) process.nextTick(done)
    return true
  }
  stream.end = (chunk, encoding, callback) => {
    if (chunk !== undefined && typeof chunk !== 'function') stream.write(chunk, typeof encoding === 'string' ? encoding : undefined)
    const done = [chunk, encoding, callback].find(f => typeof f === 'function')
    if (!ended) {
      ended = true
      setImmediate(() => { stream.emit('finish'); stream.emit('close'); done?.() })
    }
    return stream
  }
  return stream
}

const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, COPYFILE_EXCL: 1 }
const sync = { accessSync, appendFileSync, chmodSync, closeSync, copyFileSync, cpSync, existsSync, fstatSync, globSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync,
  symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync, writeSync }
const promises = { constants }
const callbacks = {}
for (const [name, fn] of Object.entries(sync)) {
  const base = name.slice(0, -4)
  if (base === 'exists') continue
  callbacks[base] = (...args) => {
    const done = args.pop()
    if (typeof done !== 'function') throw Object.assign(new TypeError('The "cb" argument must be of type function'), { code: 'ERR_INVALID_ARG_TYPE' })
    let result, error = null
    try { result = fn(...args) } catch (thrown) { error = thrown }
    setImmediate(() => error ? done(error) : done(null, result))
  }
  // Settled after a turn of the loop, as a threadpool's answer is: ticks and other promises go first.
  promises[base] = (...args) => new Promise((resolve, reject) => {
    let result, error
    try { result = fn(...args) } catch (thrown) { error = thrown }
    setImmediate(() => error ? reject(error) : resolve(result))
  })
}
callbacks.exists = (file, done) => setImmediate(done, existsSync(file))
promises.open = async (file, flags) => {
  const fd = openSync(file, flags)
  return {
    fd,
    close: async () => closeSync(fd),
    readFile: async options => readFileSync(fd, options),
    writeFile: async (data, options) => writeFileSync(fd, data, options),
    appendFile: async (data, options) => writeFileSync(fd, data, options),
    write: async (data, ...rest) => ({ bytesWritten: writeSync(fd, data, ...rest), buffer: data }),
    read: async (buffer, ...rest) => ({ bytesRead: readSync(fd, buffer, ...rest), buffer }),
    stat: async () => fstatSync(fd),
  }
}
promises.glob = (patterns, options) => {
  const found = globSync(patterns, options)
  return (async function* () { yield* found })()
}
Object.assign(exports, callbacks, sync, { promises, constants, createReadStream, createWriteStream, Stats, Dirent,
  chdir(dir) {
    const at = path.resolve(toPath(dir))
    if (!statSync(at).isDirectory()) throw failure(54, 'chdir', toPath(dir))
    process.env.PWD = at
  },
})
