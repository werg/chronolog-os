// SPDX-License-Identifier: MIT
// process.stdin, process.stdout and process.stderr.
const { EventEmitter } = load('events')

class Output extends EventEmitter {
  constructor(fd) {
    super()
    this.fd = fd
    this.writable = true
    this.isTTY = native.isatty(fd)
    ;[this.columns, this.rows] = this.isTTY && native.tty() || [80, 24]
  }
  write(chunk, encoding, callback) {
    const failed = native.write(this.fd, typeof chunk === 'string' && typeof encoding === 'string' && encoding !== 'utf8' && encoding !== 'utf-8'
      ? load('buffer').Buffer.from(chunk, encoding) : chunk)
    const done = typeof encoding === 'function' ? encoding : callback
    if (done) process.nextTick(done, failed ? new Error('write failed') : null)
    return true
  }
  end(chunk, encoding, callback) {
    if (chunk !== undefined && typeof chunk !== 'function') this.write(chunk, encoding)
    const done = [chunk, encoding, callback].find(f => typeof f === 'function')
    if (done) process.nextTick(done)
    return this
  }
}

class Input extends EventEmitter {
  constructor() {
    super()
    this.fd = 0
    this.readable = true
    this.isRaw = false
    this.flowing = null
    this.ended = false
    this.encoding = null
    this.decoder = null
  }
  /** Asked for only where the program does: that may end a run (native.isatty). */
  get isTTY() { return this.tty ??= native.isatty(0) }
  set isTTY(tty) { this.tty = tty }
  setEncoding(encoding) {
    this.encoding = encoding
    this.decoder = new (load('string_decoder').StringDecoder)(encoding)
    return this
  }
  listenerAdded(name) {
    if (name === 'data' && this.flowing === null) this.resume()
    if ((name === 'end' || name === 'readable') && this.flowing !== false) this.resume()
  }
  resume() { this.flowing = true; return this }
  pause() { this.flowing = false; return this }
  ref() { return this }
  unref() { this.flowing = false; return this }
  /** Whether each key comes as it is typed, and Ctrl-C as a key; else whole lines, which the terminal edits. */
  setRawMode(raw) {
    if (this.isTTY) native.tty(this.isRaw = Boolean(raw))
    return this
  }
  /** One chunk as it arrives, null at the end, or undefined where a signal ended the wait. */
  next() {
    const bytes = native.read(0, 65536)
    if (bytes === -27) return void internal.signalled()
    if (typeof bytes === 'number' || !bytes.byteLength) return null
    const { Buffer } = load('buffer')
    const chunk = Buffer.from(bytes)
    if (!this.decoder) return chunk
    return this.decoder.write(chunk) || this.next()
  }
  deliver() {
    if (this.ended || !this.flowing) return
    const chunk = this.pending ?? this.next()
    this.pending = undefined
    if (chunk === undefined) return
    if (chunk !== null) {
      if (this.listenerCount('readable')) { this.pending = chunk; this.emit('readable') } else this.emit('data', chunk)
      return
    }
    this.ended = true
    if (this.listenerCount('readable')) this.emit('readable')
    this.emit('end')
    this.emit('close')
  }
  read() {
    if (this.ended) return null
    const chunk = this.pending ?? this.next()
    this.pending = undefined
    return chunk
  }
  pipe(target) {
    this.on('data', chunk => target.write(chunk))
    this.on('end', () => { if (target.fd !== 1 && target.fd !== 2) target.end() })
    return target
  }
  [Symbol.asyncIterator]() {
    return EventEmitter.queue((push, end) => {
      this.on('data', push)
      this.once('end', end)
    }, () => this.pause())
  }
}

let input
internal.poll = () => {
  if (!input?.flowing || input.ended) return []
  const ms = input.isTTY ? internal.idle() : Infinity
  // At a terminal the timers go on while nobody types
  const ready = ms === Infinity ? 1 : native.ready(ms)
  return ready === -27 ? [internal.signalled] : ready ? [() => input.deliver()] : []
}
/** Whether the program still reads its input. */
internal.reads = () => Boolean(input?.flowing && !input.ended)

Object.assign(Output.prototype, {
  getColorDepth() { return this.isTTY ? 8 : 1 }, hasColors(count = 16) { return this.isTTY && (typeof count === 'number' ? count : 16) <= 256 },
  getWindowSize() { return [this.columns, this.rows] },
  ref() { return this }, unref() { return this }, destroy() { return this }, cork() {}, uncork() {},
})
for (const name of ['clearLine', 'cursorTo', 'moveCursor', 'clearScreenDown']) Output.prototype[name] = function (...args) { return load('readline')[name](this, ...args) }
exports.tty = { isatty: fd => native.isatty(fd), ReadStream: Input, WriteStream: Output }
/** The terminal has another size. */
exports.resized = () => {
  for (const stream of [exports.stdout, exports.stderr]) {
    if (!stream.isTTY) continue
    ;[stream.columns, stream.rows] = native.tty()
    stream.emit('resize')
  }
}
Object.defineProperties(exports, {
  stdin: { enumerable: true, get: () => input ??= new Input() },
  stdout: { enumerable: true, value: new Output(1) },
  stderr: { enumerable: true, value: new Output(2) },
})
