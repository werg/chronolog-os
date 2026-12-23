// SPDX-License-Identifier: MIT
// process.stdin, process.stdout and process.stderr.
const { EventEmitter } = load('events')

class Output extends EventEmitter {
  constructor(fd) {
    super()
    this.fd = fd
    this.writable = true
    this.isTTY = false
    this.columns = 80
    this.rows = 24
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
    this.isTTY = false
    this.flowing = null
    this.ended = false
    this.encoding = null
    this.decoder = null
  }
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
  setRawMode() { return this }
  /** One chunk as it arrives, or null at the end. */
  next() {
    const bytes = native.read(0, 65536)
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
internal.poll = () => input && input.flowing && !input.ended ? [() => input.deliver()] : []

const colorless = { getColorDepth: () => 1, hasColors: () => false, getWindowSize: () => [80, 24], clearLine: () => true, cursorTo: () => true, moveCursor: () => true, clearScreenDown: () => true, ref() { return this }, unref() { return this }, destroy() { return this }, cork() {}, uncork() {} }
Object.assign(Output.prototype, colorless)
exports.tty = { isatty: () => false, ReadStream: Input, WriteStream: Output }
Object.defineProperties(exports, {
  stdin: { enumerable: true, get: () => input ??= new Input() },
  stdout: { enumerable: true, value: new Output(1) },
  stderr: { enumerable: true, value: new Output(2) },
})
