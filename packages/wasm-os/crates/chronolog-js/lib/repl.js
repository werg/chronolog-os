// SPDX-License-Identifier: MIT
// node:repl, and what `node` alone is on a terminal: one entry at a time, its value shown as Node shows it.
const process = globalThis.process
const { EventEmitter } = load('events')
const { inspect } = load('inspect')

/** Whether `source` stops inside a bracket, a template or a comment: the rest is on the next lines. */
function unfinished(source) {
  const open = []
  let last = '' // the last character that counts, which says whether a / divides
  for (let i = 0; i < source.length; i++) {
    const c = source[i], next = source[i + 1]
    if (open.at(-1) === '`') {
      if (c === '\\') i++
      else if (c === '`') { open.pop(); last = c } else if (c === '$' && next === '{') { open.push('${'); i++; last = '{' }
      continue
    }
    if (/\s/.test(c)) continue
    if (c === '/' && next === '/') { while (i < source.length && source[i] !== '\n') i++; continue }
    if (c === '/' && next === '*') {
      i = source.indexOf('*/', i + 2) + 1
      if (!i) return true
      continue
    }
    if (c === '"' || c === "'") {
      for (i++; i < source.length && source[i] !== c && source[i] !== '\n'; i++) if (source[i] === '\\') i++
      if (i >= source.length) return source.endsWith('\\')
    } else if (c === '/' && (!last || '(,=:[!&|?{};+-*%<>~^'.includes(last) || /\b(return|typeof|case|in|of|void|delete)\s*$/.test(source.slice(0, i)))) {
      for (let set = false; ++i < source.length && source[i] !== '\n' && (set || source[i] !== '/');) {
        if (source[i] === '\\') i++
        else if (source[i] === '[') set = true
        else if (source[i] === ']') set = false
      }
    } else if (c === '`') open.push(c)
    else if ('([{'.includes(c)) open.push(c)
    else if (')]}'.includes(c)) open.pop()
    last = c
  }
  return open.length > 0 || last !== '' && '=,.&|?:*%^<~!'.includes(last) || /[^+]\+$|[^-]-$/.test(source.trimEnd())
}

const stopped = () => new Error('Script execution was interrupted by `SIGINT`')
const HELP = `.break    Leave an entry of several lines
.clear    Alias for .break
.exit     Exit the prompt
.help     Print this help message
.load     Load JS from a file into the prompt

Press Ctrl+C to abort the current expression, Ctrl+D to exit the prompt
`

class REPLServer extends EventEmitter {
  constructor(options = {}) {
    super()
    if (typeof options === 'string') options = { prompt: options }
    this.options = options
    this.input = options.input ?? process.stdin
    this.output = options.output ?? process.stdout
    this.context = globalThis
    this.commands = {}
    this.entry = ''
    this.lines = []
    this._prompt = options.prompt ?? '> '
    this.writer = options.writer ?? inspect
    const { Interface } = load('readline')
    this.rl = new Interface(this.input, this.output)
    this.rl.on('line', line => { this.lines.push(line); this.next() })
    this.rl.on('close', () => { if (!this.closed) { this.ended = true; this.next() } })
    if (!options.eval) this.names()
    this.displayPrompt()
  }
  /** The next line, once the one before has all its output. */
  next() {
    if (this.busy) return
    if (this.lines.length) { this.busy = true; this.line(this.lines.shift()) } else if (this.ended) this.close()
  }
  /** A line is done. What its promises still say comes before the prompt. */
  done() {
    setImmediate(() => {
      this.busy = false
      if (this.ended && !this.lines.length) return this.close()
      this.displayPrompt()
      this.next()
    })
  }
  names() {
    for (const [name, key] of [['_', 'last'], ['_error', 'lastError']]) {
      Object.defineProperty(globalThis, name, { configurable: true, get: () => this[key],
        set: value => { Object.defineProperty(globalThis, name, { configurable: true, enumerable: true, writable: true, value }) } })
    }
  }
  setPrompt(prompt) { this._prompt = prompt }
  getPrompt() { return this._prompt }
  defineCommand(name, command) { this.commands[name] = typeof command === 'function' ? { action: command } : command }
  displayPrompt() { if (!this.closed) this.output.write(this.entry ? '... ' : this._prompt) }
  clearBufferedCommand() { this.entry = '' }
  line(line) {
    if (!this.entry && /^\s*\.[a-z]/.test(line)) return this.command(line.trim())
    const source = this.entry + line
    if (!source.trim()) { this.entry = ''; return this.done() }
    if (this.options.eval) return this.custom(source + '\n')
    this.run(source)
  }
  custom(source) {
    this.options.eval.call(this, source, this.context, 'REPL', (error, value) => {
      if (error instanceof exports.Recoverable) this.entry = source
      else if (error) this.failed(error)
      else this.show(value)
      this.done()
    })
  }
  command(line) {
    const [, name, rest] = /^\.(\w+)\s*(.*)$/.exec(line) ?? []
    if (this.commands[name]) { this.busy = false; return this.commands[name].action.call(this, rest) }
    if (name === 'exit') return this.close()
    if (name === 'help') this.output.write(HELP)
    else if (name === 'load') {
      let source
      try { source = load('fs').readFileSync(rest, 'utf8') } catch { this.output.write(`Failed to load: ${rest}\n`) }
      if (source !== undefined) return this.run(source, true)
    } else if (name !== 'break' && name !== 'clear') this.output.write('Invalid REPL keyword\n')
    this.done()
  }
  /** Run one entry, or read on where it is not finished. */
  run(source, whole = false) {
    this.entry = ''
    // As in Node's prompt, a name may be declared again
    const code = source.replace(/^(\s*)(?:const|let)\b(?!\s*=)/, '$1var').replace(/^(\s*)class\s+([\w$]+)/, '$1var $2 = class $2')
    const attempts = /^\s*\{/.test(code) && !/;\s*$/.test(code) ? [`(${code}\n)`, code] : [code]
    let wrong
    for (const attempt of attempts) {
      wrong = undefined
      try { native.checkScript(attempt, 'REPL') } catch (error) { wrong = error }
      if (!wrong) return this.evaluate(attempt, false)
    }
    if (/\bawait\b/.test(code)) {
      for (const attempt of attempts) {
        const checked = native.evaluate(attempt, 'REPL', true, true)
        if (!('error' in checked)) return this.evaluate(attempt, true)
        wrong = checked.error
      }
    }
    if (!whole && unfinished(source)) this.entry = source + '\n'
    else this.failed(wrong)
    this.done()
  }
  evaluate(code, waits) {
    const result = native.evaluate(code, 'REPL', waits, false)
    if (!waits || 'error' in result) {
      if ('error' in result) this.failed(result.error)
      else this.show(result.value)
      return this.done()
    }
    // The next entry is read once this one has its value
    const entry = this.waiting = {}
    this.rl.pause()
    const done = show => value => { if (this.waiting === entry) { this.waiting = undefined; show(value); this.rl.resume(); this.done() } }
    result.value.then(done(({ value }) => this.show(value)), done(error => this.failed(error)))
  }
  show(value) {
    this.last = value
    if (value !== undefined || !this.options.ignoreUndefined) this.output.write(this.writer(value) + '\n')
  }
  failed(error) {
    this.lastError = error
    if (error?.name === 'InternalError' && error.message === 'interrupted') error = stopped()
    let text
    try { text = inspect(error) } catch { text = String(error) }
    // The lines of the prompt itself say nothing about the entry
    if (error instanceof Error) text = text.replace(/\n\s+at (?:.*\bnode:|native|<eval>).*?(?= \{$|$)/gm, '')
    // An error without a stack is shown in brackets where it is a part of something
    if (error instanceof Error) text = text.replace(/^\[(.*?)\](?=$|\n| \{)/s, '$1')
    this.output.write('Uncaught ' + text + '\n')
  }
  /** Ctrl-C: the entry so far and the lines after it are dropped, and what it waits for no longer holds the prompt. */
  interrupt(why) {
    const idle = !this.entry && !this.waiting
    if (this.busy && idle) return void (this.lines = [])
    if (this.waiting) this.failed(why ? new Error(why) : stopped())
    else this.output.write((idle ? '\n(To exit, press Ctrl+D or type .exit)' : '') + '\n')
    this.entry = ''
    this.lines = []
    if (this.waiting) { this.waiting = undefined; this.busy = false; this.rl.resume() }
    this.displayPrompt()
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.rl.close()
    this.emit('exit')
  }
}

/** The prompt of `node` alone. */
function terminal() {
  process.stdout.write(`Welcome to Node.js ${process.version}.\nType ".help" for more information.\n`)
  internal.watch('SIGINT', true)
  const server = new REPLServer()
  process.setUncaughtExceptionCaptureCallback(error => {
    // One of a timer comes while the prompt waits
    if (!server.busy) server.output.write('\n')
    server.failed(error)
    if (!server.busy) server.displayPrompt()
  })
  internal.interrupted = () => {
    if (Object.hasOwn(process, '_events') && process.listenerCount('SIGINT')) return false
    server.interrupt()
    return true
  }
  process.on('beforeExit', () => { if (server.waiting) server.interrupt('Nothing is left that could settle this promise') })
  server.on('exit', () => {
    // Ctrl-D leaves the cursor behind the prompt
    if (server.ended && server.input.isTTY) process.stdout.write('\n')
    process.exit()
  })
}
Object.assign(exports, { start: options => new REPLServer(options), REPLServer, terminal, writer: inspect, builtinModules: [], Recoverable: class Recoverable extends SyntaxError {}, REPL_MODE_SLOPPY: Symbol('repl-sloppy'), REPL_MODE_STRICT: Symbol('repl-strict') })
