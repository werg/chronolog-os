// SPDX-License-Identifier: MIT
// node:readline and node:readline/promises. On a terminal the terminal edits the line, and a program gets
// it whole; with `terminal: true` or a keypress listener in raw mode it gets each key, as in Node.
const { EventEmitter } = load('events')

// ----- keys -----
const ENDS = { A: 'up', B: 'down', C: 'right', D: 'left', E: 'clear', F: 'end', H: 'home', P: 'f1', Q: 'f2', R: 'f3', S: 'f4', Z: 'tab' }
const NUMBERS = { 1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown', 7: 'home', 8: 'end', 11: 'f1', 12: 'f2', 13: 'f3', 14: 'f4',
  15: 'f5', 17: 'f6', 18: 'f7', 19: 'f8', 20: 'f9', 21: 'f10', 23: 'f11', 24: 'f12' }
const PLAIN = { '\r': 'return', '\n': 'enter', '\t': 'tab', '\b': 'backspace', '\x7f': 'backspace', '\x1b': 'escape', ' ': 'space' }
/** The keys in what the terminal sent, each as [its text, how Node describes it]. */
function* keys(text) {
  for (const [sequence, escape, numbers, end, one] of text.matchAll(/(\x1b{1,2}(?:\[\[?|O))([\d;]*)([A-Za-z~^$])|(\x1b?[^])/gu)) {
    const key = { sequence, name: undefined, ctrl: false, meta: false, shift: false }
    if (escape) {
      const [number, held = 1] = numbers.split(';').map(Number)
      key.code = escape.replace(/^\x1b+/, '') + (end === '~' ? number : '') + end
      key.name = end === '~' || end === '^' || end === '$' ? NUMBERS[number] : ENDS[end]
      const bits = held - 1
      key.shift = Boolean(bits & 1) || end === 'Z' || end === '$'
      key.meta = Boolean(bits & 10) || escape.startsWith('\x1b\x1b')
      key.ctrl = Boolean(bits & 4) || end === '^'
      yield [undefined, key]
      continue
    }
    const c = one.length > 1 && one[0] === '\x1b' ? one.slice(1) : one
    key.meta = c !== one || c === '\x1b'
    if (PLAIN[c]) key.name = PLAIN[c]
    else if (/^\d$/.test(c)) key.name = c
    else if (/^[A-Za-z]$/.test(c)) { key.name = c.toLowerCase(); key.shift = c !== key.name } else if (c < ' ') {
      key.name = String.fromCharCode(c.charCodeAt(0) + 96)
      key.ctrl = true
    }
    yield [key.meta ? undefined : c, key]
  }
}
const emitting = new WeakSet()
/** Whoever listens to `keypress` on this stream hears of each key. */
function emitKeypressEvents(stream) {
  if (emitting.has(stream)) return
  emitting.add(stream)
  const read = chunk => {
    if (stream.listenerCount('keypress')) for (const [text, key] of keys(String(chunk))) stream.emit('keypress', text, key)
    else { stream.removeListener('data', read); stream.on('newListener', begin) }
  }
  const begin = name => { if (name === 'keypress') { stream.removeListener('newListener', begin); stream.on('data', read) } }
  if (stream.listenerCount('keypress')) stream.on('data', read); else stream.on('newListener', begin)
}

// ----- the screen -----
const send = (stream, text, done) => {
  if (stream === null || stream === undefined) { if (typeof done === 'function') process.nextTick(done); return true }
  return stream.write(text, typeof done === 'function' ? done : undefined)
}
const cursorTo = (stream, x, y, done) => send(stream, typeof y === 'number' ? `\x1b[${y + 1};${x + 1}H` : `\x1b[${x + 1}G`, typeof y === 'function' ? y : done)
const moveCursor = (stream, dx, dy, done) => send(stream, (dx < 0 ? `\x1b[${-dx}D` : dx > 0 ? `\x1b[${dx}C` : '') + (dy < 0 ? `\x1b[${-dy}A` : dy > 0 ? `\x1b[${dy}B` : ''), done)
const clearLine = (stream, side, done) => send(stream, side < 0 ? '\x1b[1K' : side > 0 ? '\x1b[0K' : '\x1b[2K', done)
const clearScreenDown = (stream, done) => send(stream, '\x1b[0J', done)

// ----- lines -----
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u
class Interface extends EventEmitter {
  constructor(input, output, completer, terminal) {
    super()
    let options = { input, output, completer, terminal }
    if (input && !input.on) options = input
    ;({ input, output } = options)
    this.input = input
    this.output = output
    this._prompt = options.prompt ?? '> '
    this.completer = options.completer
    this.terminal = Boolean(options.terminal ?? output?.isTTY)
    this.closed = false
    this.line = ''
    this.cursor = 0
    this.history = [...options.history ?? []]
    this.historySize = options.historySize ?? 30
    this.historyIndex = -1
    this.questions = []
    options.signal?.addEventListener('abort', () => this.close(), { once: true })
    // Key by key only where that was asked for: the terminal itself edits a line well, and hands on all of it at once
    this.keyed = options.terminal === true && typeof input.setRawMode === 'function'
    if (this.keyed) {
      this.onKey = (text, key) => { if (!this.closed) this._ttyWrite(text, key) }
      emitKeypressEvents(input)
      input.on('keypress', this.onKey)
      input.setRawMode(true)
    } else {
      let rest = '', ended = ''
      const decoder = new (load('string_decoder').StringDecoder)('utf8')
      this.onData = chunk => {
        let text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
        if (ended === '\r' && text[0] === '\n') text = text.slice(1)
        if (text) ended = text.at(-1)
        const lines = (rest + text).split(/\r\n|\n|\r/)
        rest = lines.pop()
        for (const line of lines) this.deliver(line)
      }
      input.on('data', this.onData)
      this.last = () => { if (rest) this.deliver(rest); rest = '' }
    }
    this.onEnd = () => { this.last?.(); this.close() }
    input.on('end', this.onEnd)
    input.resume?.()
  }
  listenerAdded(name) {
    if (name !== 'SIGINT' || this.keyed || !this.input.isTTY) return
    // The terminal turns Ctrl-C into a signal, which is this interface's while somebody here listens
    internal.watch('SIGINT')
    const before = internal.interrupted
    internal.interrupted ??= () => {
      if (this.closed) { internal.interrupted = before; return false }
      return this.emit('SIGINT')
    }
  }
  deliver(line) {
    if (this.closed) return
    const question = this.questions.shift()
    if (question) question(line)
    else this.emit('line', line)
  }
  question(text, options, done) {
    done = typeof options === 'function' ? options : done
    if (this.closed) throw Object.assign(new Error('readline was closed'), { code: 'ERR_USE_AFTER_CLOSE' })
    this.questions.push(done)
    if (this.keyed) { this.asked = text; this._refreshLine() } else this.output?.write(text)
  }
  setPrompt(prompt) { this._prompt = prompt }
  getPrompt() { return this._prompt }
  prompt(keep) {
    if (!this.keyed) return void this.output?.write(this._prompt)
    if (!keep) this.cursor = 0
    this._refreshLine()
  }
  write(text, key) {
    if (this.closed) throw Object.assign(new Error('readline was closed'), { code: 'ERR_USE_AFTER_CLOSE' })
    if (!this.keyed) { if (text) this.onData(String(text)) } else if (key) this._ttyWrite(text, key); else for (const [one, found] of keys(String(text))) this._ttyWrite(one, found)
  }
  pause() { if (!this.paused) { this.paused = true; this.input.pause?.(); this.emit('pause') } return this }
  resume() { if (this.paused) { this.paused = false; this.input.resume?.(); this.emit('resume') } return this }
  close() {
    if (this.closed) return
    this.pause()
    if (this.keyed) { this.input.removeListener('keypress', this.onKey); this.input.setRawMode(false) } else this.input.removeListener('data', this.onData)
    this.input.removeListener('end', this.onEnd)
    this.closed = true
    this.emit('close')
  }
  [Symbol.dispose ?? Symbol.for('nodejs.dispose')]() { this.close() }
  [Symbol.asyncIterator]() {
    return this.iterator ??= EventEmitter.queue((push, end) => { this.on('line', push); this.on('close', end) })
  }

  // ----- a line edited key by key -----
  /** Where on the screen the end of `text` is, from where it begins. */
  _position(text) {
    const columns = this.output?.columns || Infinity
    let rows = 0, cols = 0
    for (const c of load('util').stripVTControlCharacters(text)) {
      if (c === '\n') { rows++; cols = 0; continue }
      const width = c < ' ' ? 0 : WIDE.test(c) ? 2 : 1
      if (cols + width > columns) { rows++; cols = 0 }
      cols += width
      if (cols >= columns) { rows += Math.floor(cols / columns); cols %= columns }
    }
    return { rows, cols }
  }
  getCursorPos() { return this._position((this.asked ?? this._prompt) + this.line.slice(0, this.cursor)) }
  _refreshLine() {
    const all = (this.asked ?? this._prompt) + this.line, end = this._position(all), at = this.getCursorPos()
    if (this.row) moveCursor(this.output, 0, -this.row)
    cursorTo(this.output, 0)
    clearScreenDown(this.output)
    this.output?.write(all)
    if (end.cols === 0 && end.rows) this.output?.write(' ')
    cursorTo(this.output, at.cols)
    if (end.rows > at.rows) moveCursor(this.output, 0, at.rows - end.rows)
    this.row = at.rows
  }
  clearLine() {
    this.cursor = this.line.length
    this._refreshLine()
    this.output?.write('\r\n')
    this.line = ''; this.cursor = 0; this.row = 0
  }
  _put(line, cursor) { this.line = line; this.cursor = cursor; this._refreshLine() }
  _past(step) {
    const index = this.historyIndex + step
    if (index < -1 || index >= this.history.length) return
    if (this.historyIndex === -1) this.unsent = this.line
    this.historyIndex = index
    const line = index < 0 ? this.unsent : this.history[index]
    this._put(line, line.length)
  }
  async _complete() {
    const before = this.line.slice(0, this.cursor)
    const [found, typed] = await (this.completer.length > 1 ? new Promise((resolve, reject) => { this.completer(before, (error, result) => { if (error) reject(error); else resolve(result) }) }) : this.completer(before))
    if (!found?.length || before !== this.line.slice(0, this.cursor)) return
    let common = found[0]
    for (const one of found) while (!one.startsWith(common)) common = common.slice(0, -1)
    if (common.length > typed.length) this._put(before.slice(0, before.length - typed.length) + common + this.line.slice(this.cursor), this.cursor - typed.length + common.length)
    else if (found.length > 1) { this.output?.write('\r\n' + found.join('  ') + '\r\n'); this.row = 0; this._refreshLine() }
  }
  _ttyWrite(text, key = {}) {
    const { line, cursor } = this
    const back = cursor - (/[\ud800-\udbff][\udc00-\udfff]$/.test(line.slice(0, cursor)) ? 2 : cursor && 1)
    const on = cursor + (line.codePointAt(cursor) > 0xffff ? 2 : cursor < line.length ? 1 : 0)
    const wordBack = line.slice(0, cursor).search(/\S+\s*$/), wordOn = cursor + /^\s*\S*/.exec(line.slice(cursor))[0].length
    const name = (key.ctrl ? 'ctrl-' : key.meta ? 'meta-' : '') + key.name
    switch (name) {
      case 'ctrl-c': if (!this.emit('SIGINT')) this.close(); return
      case 'ctrl-d': if (!line) return this.close(); return this._put(line.slice(0, cursor) + line.slice(on), cursor)
      case 'delete': return this._put(line.slice(0, cursor) + line.slice(on), cursor)
      case 'backspace': case 'ctrl-h': return this._put(line.slice(0, back) + line.slice(cursor), back)
      case 'ctrl-u': return this._put(line.slice(cursor), 0)
      case 'ctrl-k': return this._put(line.slice(0, cursor), cursor)
      case 'ctrl-w': case 'ctrl-backspace': case 'meta-backspace': return this._put(line.slice(0, Math.max(0, wordBack)) + line.slice(cursor), Math.max(0, wordBack))
      case 'meta-d': return this._put(line.slice(0, cursor) + line.slice(wordOn), cursor)
      case 'ctrl-a': case 'home': return this._put(line, 0)
      case 'ctrl-e': case 'end': return this._put(line, line.length)
      case 'ctrl-b': case 'left': return this._put(line, back)
      case 'ctrl-f': case 'right': return this._put(line, on)
      case 'ctrl-left': case 'meta-b': return this._put(line, Math.max(0, wordBack))
      case 'ctrl-right': case 'meta-f': return this._put(line, wordOn)
      case 'ctrl-l': cursorTo(this.output, 0, 0); clearScreenDown(this.output); this.row = 0; return this._refreshLine()
      case 'ctrl-p': case 'up': return this._past(1)
      case 'ctrl-n': case 'down': return this._past(-1)
      case 'return': case 'enter': {
        this.clearLine()
        if (line.trim() && this.history[0] !== line) { this.history.unshift(line); this.history.length = Math.min(this.history.length, this.historySize); this.emit('history', this.history) }
        this.historyIndex = -1
        this.asked = undefined
        return this.deliver(line)
      }
      case 'tab': if (this.completer) return void this._complete().catch(error => process.nextTick(() => { throw error }))
    }
    if (typeof text === 'string' && !key.ctrl && !key.meta && (text >= ' ' || text === '\t')) this._put(line.slice(0, cursor) + text + line.slice(cursor), cursor + text.length)
  }
}
const createInterface = (...args) => {
  const rl = new Interface(...args)
  // Lines read before the first iteration are not lost: the iterator listens from the start.
  setImmediate(() => {})
  return rl
}
class PromiseInterface extends Interface {
  question(text, options) {
    return new Promise((resolve, reject) => {
      const signal = options?.signal
      const abort = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', cause: signal.reason }))
      if (signal?.aborted) return abort()
      super.question(text, resolve)
      signal?.addEventListener('abort', () => { this.questions = this.questions.filter(done => done !== resolve); abort() }, { once: true })
    })
  }
}
Object.assign(exports, {
  createInterface, Interface, cursorTo, moveCursor, clearLine, clearScreenDown, emitKeypressEvents,
  promises: { createInterface: (...args) => new PromiseInterface(...args), Interface: PromiseInterface },
})
