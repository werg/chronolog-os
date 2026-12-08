//! Lightweight zero-dependency ANSI/VT100 terminal screen buffer for Linux-on-Chronolog PTY streams.
//! Supports CSI cursor positioning, clear screen (`\x1b[2J`), erase-to-EOL (`\x1b[K`),
//! carriage return / newline / backspace, scrollback, and `SIGWINCH` geometry updates.

export class AnsiTerminalBuffer {
  constructor({ cols = 80, rows = 24, maxScrollback = 500 } = {}) {
    this.cols = cols
    this.rows = rows
    this.maxScrollback = maxScrollback
    this.scrollback = []
    this.lines = Array.from({ length: rows }, () => '')
    this.row = 0
    this.col = 0
    this._escBuf = null
  }

  resize(cols, rows) {
    this.cols = Math.max(10, cols | 0)
    this.rows = Math.max(4, rows | 0)
    while (this.lines.length < this.rows) this.lines.push('')
    if (this.lines.length > this.rows) this.lines.length = this.rows
    this.row = Math.min(this.row, this.rows - 1)
    this.col = Math.min(this.col, this.cols - 1)
  }

  _newline() {
    this.col = 0
    if (this.row + 1 < this.rows) {
      this.row += 1
    } else {
      const top = this.lines.shift()
      this.scrollback.push(top ?? '')
      if (this.scrollback.length > this.maxScrollback) this.scrollback.shift()
      this.lines.push('')
    }
  }

  _putChar(ch) {
    let line = this.lines[this.row] ?? ''
    if (this.col > line.length) line += ' '.repeat(this.col - line.length)
    line = line.slice(0, this.col) + ch + line.slice(this.col + 1)
    this.lines[this.row] = line
    this.col += 1
    if (this.col >= this.cols) this._newline()
  }

  _handleCsi(seq) {
    const cmd = seq[seq.length - 1]
    const params = seq.slice(0, -1).split(';').map(p => (p === '' ? 0 : Number.parseInt(p, 10) || 0))
    if (cmd === 'J' && (params[0] === 2 || params[0] === 3)) {
      this.lines = Array.from({ length: this.rows }, () => '')
      this.row = 0
      this.col = 0
    } else if (cmd === 'K') {
      const line = this.lines[this.row] ?? ''
      this.lines[this.row] = line.slice(0, this.col)
    } else if (cmd === 'H' || cmd === 'f') {
      this.row = Math.max(0, Math.min(this.rows - 1, (params[0] || 1) - 1))
      this.col = Math.max(0, Math.min(this.cols - 1, (params[1] || 1) - 1))
    } else if (cmd === 'A') {
      this.row = Math.max(0, this.row - Math.max(1, params[0] || 1))
    } else if (cmd === 'B') {
      this.row = Math.min(this.rows - 1, this.row + Math.max(1, params[0] || 1))
    } else if (cmd === 'C') {
      this.col = Math.min(this.cols - 1, this.col + Math.max(1, params[0] || 1))
    } else if (cmd === 'D') {
      this.col = Math.max(0, this.col - Math.max(1, params[0] || 1))
    }
  }

  write(text) {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (this._escBuf !== null) {
        this._escBuf += ch
        if (this._escBuf === '[') continue
        if (this._escBuf.startsWith('[')) {
          const code = ch.charCodeAt(0)
          if (code >= 0x40 && code <= 0x7e) {
            this._handleCsi(this._escBuf.slice(1))
            this._escBuf = null
          }
        } else {
          this._escBuf = null
        }
        continue
      }
      if (ch === '\x1b') {
        this._escBuf = ''
      } else if (ch === '\r') {
        this.col = 0
      } else if (ch === '\n') {
        this._newline()
      } else if (ch === '\b' || ch === '\x7f') {
        if (this.col > 0) this.col -= 1
      } else if (ch.charCodeAt(0) >= 0x20) {
        this._putChar(ch)
      }
    }
  }

  renderText() {
    const active = this.lines.slice()
    while (active.length > 1 && active[active.length - 1] === '') active.pop()
    return [...this.scrollback.slice(-40), ...active].join('\n')
  }
}

/** Encode control keystrokes (`Ctrl-C`, `Ctrl-D`, `Enter`) for guest Linux TTY stdin. */
export function encodeKeystroke(key, { ctrl = false } = {}) {
  if (ctrl) {
    const upper = key.toUpperCase()
    if (upper === 'C') return '\x03'
    if (upper === 'D') return '\x04'
    if (upper === 'L') return '\x0c'
  }
  if (key === 'Enter') return '\n'
  if (key === 'Backspace') return '\x7f'
  return key.length === 1 ? key : ''
}
