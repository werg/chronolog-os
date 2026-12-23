// SPDX-License-Identifier: MIT
// node:child_process. A child runs to its end inside the spawn: its input is given whole and its
// output is read from files afterwards, so the streaming forms deliver it all at once.
const fs = load('fs')
const path = load('path')
const process = globalThis.process
const DIRS = ['/pkg/', '/bin/', '/usr/bin/', '/usr/local/bin/']
const ERRNO = { 2: 'EACCES', 44: 'ENOENT', 45: 'ENOEXEC', 54: 'ENOTDIR', 31: 'EISDIR', 6: 'EAGAIN', 1: 'E2BIG' }
const SIGNALS = { 1: 'SIGHUP', 2: 'SIGINT', 9: 'SIGKILL', 11: 'SIGSEGV', 13: 'SIGPIPE', 15: 'SIGTERM', 24: 'SIGXCPU' }
let made = 0

/** The host's name for a command: a package's command by its name, else the program file's path. */
function commandPath(command, cwd) {
  if (!command.includes('/')) return '/pkg/' + command
  for (const dir of DIRS) if (command.startsWith(dir) && !command.slice(dir.length).includes('/')) return '/pkg/' + command.slice(dir.length)
  return path.resolve(cwd, command)
}
const block = list => list.map(s => String(s) + '\0').join('')

function run(file, args, options, stdio) {
  const cwd = path.resolve(options.cwd ? load('url').toPath(options.cwd) : process.cwd())
  const env = { ...(options.env ?? process.env), PWD: cwd }
  const entries = Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`)
  const base = `/tmp/.node-child-${process.pid}-${Date.now().toString(36)}-${++made}`
  const temporary = []
  const file_ = suffix => { const at = base + suffix; temporary.push(at); return at }
  try {
    if (!fs.existsSync('/tmp')) fs.mkdirSync('/tmp', { recursive: true })
    let input = null
    if (options.input !== undefined || stdio[0] === 'pipe') {
      input = file_('.in')
      fs.writeFileSync(input, options.input ?? '')
    }
    const captured = [null, null, null]
    for (const fd of [1, 2]) if (stdio[fd] !== 'inherit') { captured[fd] = file_('.' + fd); fs.writeFileSync(captured[fd], '') }
    const argv = [options.argv0 ?? file, ...args]
    let program = commandPath(file, cwd)
    let result = native.spawn(program, block(argv), block(entries), cwd, [input, captured[1], captured[2]])
    // A command the shell has built in, such as git or ls, is no program: the shell runs it.
    if (result === -44 && program.startsWith('/pkg/')) {
      const name = program.slice(5)
      const shell = (script, rest, streams) => native.spawn('/pkg/sh', block(['sh', '-c', script, name, ...rest]), block(entries), cwd, streams)
      const known = shell('command -v "$0" >/dev/null', [], [null, null, null])
      if (typeof known !== 'number' && known[0] === 0) result = shell('"$0" "$@"', args, [input, captured[1], captured[2]])
    }
    if (result === -45) { // A script: its `#!` line names the interpreter.
      const line = /^#!\s*(\S+)[ \t]*(.*)/.exec(fs.readFileSync(program, 'utf8'))
      if (line) {
        program = commandPath(line[1], cwd)
        result = native.spawn(program, block([line[1], ...(line[2] ? [line[2].trim()] : []), commandPath(file, cwd), ...args]), block(entries), cwd, [input, captured[1], captured[2]])
      }
    }
    if (typeof result === 'number') {
      const code = ERRNO[-result] ?? 'EIO'
      return { error: Object.assign(new Error(`spawnSync ${file} ${code}`), { errno: result, code, syscall: `spawnSync ${file}`, path: file, spawnargs: args }), status: null, signal: null, stdout: null, stderr: null, output: null, pid: 0 }
    }
    const [wait, pid] = result
    const signal = wait & 0x7f
    const read = fd => captured[fd] && stdio[fd] !== 'ignore' ? fs.readFileSync(captured[fd]) : null
    const stdout = read(1), stderr = read(2)
    return { pid, status: signal ? null : wait >> 8 & 0xff, signal: signal ? SIGNALS[signal] ?? 'SIG' + signal : null, stdout, stderr }
  } finally {
    for (const at of temporary) fs.rmSync(at, { force: true })
  }
}

const stdioOf = (options, fallback) => {
  const s = options.stdio ?? fallback
  const list = typeof s === 'string' ? [s, s, s] : [...s]
  return [0, 1, 2].map(i => list[i] === 'inherit' || list[i] === 'ignore' ? list[i] : typeof list[i] === 'number' ? 'inherit' : options.stdio && list[i] === 'pipe' && i === 0 ? 'pipe' : i === 0 ? null : 'pipe')
}
function normalize(args, options) {
  if (!Array.isArray(args)) { options = args; args = [] }
  return [args ?? [], options ?? {}]
}
function shellCommand(file, args, options) {
  if (!options.shell) return [file, args]
  return [typeof options.shell === 'string' ? options.shell : '/pkg/sh', ['-c', [file, ...args].join(' ')]]
}
const decoded = (result, encoding) => {
  if (encoding && encoding !== 'buffer') {
    for (const key of ['stdout', 'stderr']) if (result[key] !== null) result[key] = result[key].toString(encoding)
  }
  result.output = [null, result.stdout, result.stderr]
  return result
}
function spawnSync(file, args, options) {
  ;[args, options] = normalize(args, options)
  const [program, argv] = shellCommand(file, args, options)
  return decoded(run(program, argv, options, stdioOf(options, 'pipe')), options.encoding)
}
function execFileSync(file, args, options) {
  ;[args, options] = normalize(args, options)
  const [program, argv] = shellCommand(file, args, options)
  const result = run(program, argv, options, stdioOf(options, 'pipe'))
  // Without a stdio option the child's errors show here as well as in the thrown error.
  if (!options.stdio && result.stderr?.length) native.write(2, result.stderr)
  decoded(result, options.encoding)
  if (result.error) throw result.error
  if (result.status !== 0) {
    const command = [options.shell ? args.join(' ') : file, ...(options.shell ? [] : args)].join(' ').trim()
    throw Object.assign(new Error(`Command failed: ${command}${result.stderr?.length ? '\n' + result.stderr : ''}`), result)
  }
  return result.stdout
}
const execSync = (command, options = {}) => execFileSync('/pkg/sh', ['-c', command], { ...options, shell: false })

function start(file, args, options, command) {
  const { EventEmitter } = load('events')
  const child = new ChildProcess()
  const stdio = stdioOf(options, 'pipe')
  const written = []
  const stream = () => {
    const out = new EventEmitter()
    let encoding = null
    out.setEncoding = e => { encoding = e; return out }
    out.deliver = data => {
      if (data?.length) out.emit('data', encoding ? data.toString(encoding) : data)
      out.emit('end')
      out.emit('close')
    }
    out.pipe = target => { out.on('data', chunk => target.write(chunk)); return target }
    out[Symbol.asyncIterator] = () => EventEmitter.queue((push, end) => { out.on('data', push); out.on('end', end) })
    return out
  }
  child.stdin = stdio[0] === 'inherit' || stdio[0] === 'ignore' ? null : Object.assign(new EventEmitter(), {
    write(chunk, encoding, done) { written.push(load('buffer').Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined)); (typeof encoding === 'function' ? encoding : done)?.(); return true },
    end(chunk, encoding) { if (chunk !== undefined && typeof chunk !== 'function') this.write(chunk, encoding); return this },
  })
  child.stdout = stdio[1] === 'pipe' ? stream() : null
  child.stderr = stdio[2] === 'pipe' ? stream() : null
  child.exitCode = null
  child.signalCode = null
  child.killed = false
  child.spawnargs = [file, ...args]
  child.kill = () => { child.killed = true; return true }
  child.unref = child.ref = () => {}
  setImmediate(() => {
    const result = run(file, args, { ...options, input: written.length ? load('buffer').Buffer.concat(written) : '' }, stdio)
    if (result.error) {
      result.error.syscall = `spawn ${file}`
      result.error.message = `spawn ${file} ${result.error.code}`
      child.emit('error', result.error)
      child.emit('close', result.error.errno, null)
      return
    }
    child.pid = result.pid
    child.emit('spawn')
    child.stdout?.deliver(result.stdout)
    child.stderr?.deliver(result.stderr)
    child.exitCode = result.status
    child.signalCode = result.signal
    child.emit('exit', result.status, result.signal)
    child.emit('close', result.status, result.signal)
    command?.(result)
  })
  return child
}
function spawn(file, args, options) {
  ;[args, options] = normalize(args, options)
  const [program, argv] = shellCommand(file, args, options)
  return start(program, argv, options)
}
function execFile(file, args, options, done) {
  if (typeof args === 'function') { done = args; args = []; options = {} }
  else if (typeof options === 'function') { done = options; options = {} }
  ;[args, options] = normalize(args, options)
  if (typeof args === 'function') { done = args; args = [] }
  const [program, argv] = shellCommand(file, args, options)
  const encoding = options.encoding === undefined ? 'utf8' : options.encoding
  return start(program, argv, options, done && (result => {
    decoded(result, encoding)
    let error = null
    if (result.status !== 0) {
      error = Object.assign(new Error(`Command failed: ${[file, ...args].join(' ')}\n${result.stderr}`), { code: result.status, killed: false, signal: result.signal, cmd: [file, ...args].join(' ') })
    }
    done(error, result.stdout, result.stderr)
  }))
}
function exec(command, options, done) {
  if (typeof options === 'function') { done = options; options = {} }
  const report = done && ((error, stdout, stderr) => {
    if (error) { error.cmd = command; error.message = `Command failed: ${command}\n${stderr}` }
    done(error, stdout, stderr)
  })
  return execFile('/pkg/sh', ['-c', command], { ...options }, report)
}
const custom = Symbol.for('nodejs.util.promisify.custom')
for (const fn of [exec, execFile]) {
  fn[custom] = (...args) => new Promise((resolve, reject) => {
    fn(...args, (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }))
  })
}
/** Runs a module in a node of its own. There is no channel between the two while they run. */
function fork(file, args, options) {
  ;[args, options] = normalize(args, options)
  const child = spawn(options.execPath ?? 'node', [...(options.execArgv ?? []), file, ...args], { ...options, stdio: options.silent ? 'pipe' : options.stdio ?? 'inherit', env: { ...(options.env ?? process.env) } })
  child.connected = false
  child.send = (_message, ...rest) => { const done = rest.findLast(a => typeof a === 'function'), error = Object.assign(new Error('Channel closed: this sandbox runs a child to its end inside the spawn, so messages cannot pass'), { code: 'ERR_IPC_CHANNEL_CLOSED' }); process.nextTick(() => done ? done(error) : child.emit('error', error)); return false }
  child.disconnect = () => {}
  return child
}
class ChildProcess extends load('events').EventEmitter {}
Object.assign(exports, { ChildProcess, fork, spawnSync, execFileSync, execSync, spawn, exec, execFile })
