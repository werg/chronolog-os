// SPDX-License-Identifier: MIT
// node:readline and node:readline/promises.
const { EventEmitter } = load('events')
class Interface extends EventEmitter {
  constructor(input, output, terminal) {
    super()
    if (input && !input.on) ({ input, output, prompt: this._prompt } = input)
    this.input = input
    this.output = output
    this._prompt ??= '> '
    this.closed = false
    this.line = ''
    this.questions = []
    let rest = ''
    this.onData = chunk => {
      rest += typeof chunk === 'string' ? chunk : chunk.toString()
      const lines = rest.split(/\r?\n/)
      rest = lines.pop()
      for (const line of lines) this.deliver(line)
    }
    this.onEnd = () => { if (rest) this.deliver(rest); rest = ''; this.close() }
    input.on('data', this.onData)
    input.on('end', this.onEnd)
  }
  deliver(line) {
    if (this.closed) return
    const question = this.questions.shift()
    if (question) question(line)
    else this.emit('line', line)
  }
  question(text, options, done) {
    done = typeof options === 'function' ? options : done
    this.output?.write(text)
    this.questions.push(done)
  }
  setPrompt(prompt) { this._prompt = prompt }
  prompt() { this.output?.write(this._prompt) }
  write(text) { this.output?.write(text) }
  pause() { this.input.pause?.(); return this }
  resume() { this.input.resume?.(); return this }
  close() {
    if (this.closed) return
    this.closed = true
    this.input.removeListener('data', this.onData)
    this.input.removeListener('end', this.onEnd)
    this.input.pause?.()
    this.emit('close')
  }
  [Symbol.asyncIterator]() {
    return this.iterator ??= EventEmitter.queue((push, end) => { this.on('line', push); this.on('close', end) })
  }
}
const createInterface = (input, output) => {
  const rl = new Interface(input, output)
  // Lines read before the first iteration are not lost: the iterator listens from the start.
  setImmediate(() => {})
  return rl
}
class PromiseInterface extends Interface {
  question(text) { return new Promise(resolve => super.question(text, resolve)) }
}
Object.assign(exports, {
  createInterface, Interface,
  cursorTo: () => true, moveCursor: () => true, clearLine: () => true, clearScreenDown: () => true, emitKeypressEvents: () => {},
  promises: { createInterface: (input, output) => new PromiseInterface(input, output), Interface: PromiseInterface },
})
