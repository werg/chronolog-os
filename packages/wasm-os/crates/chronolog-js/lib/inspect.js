// SPDX-License-Identifier: MIT
// util.inspect and util.format as Node writes them: the same quoting, line breaking and grouping.
const custom = Symbol.for('nodejs.util.inspect.custom')
const BREAK = 80, COMPACT = 3
const toString = Object.prototype.toString
const IDENTIFIER = /^[A-Za-z_][A-Za-z_0-9]*$/

const escapes = { '\b': '\\b', '\t': '\\t', '\n': '\\n', '\f': '\\f', '\r': '\\r', '\\': '\\\\', "'": "\\'" }
function quote(text) {
  let mark = "'"
  if (text.includes("'")) {
    if (!text.includes('"')) mark = '"'
    else if (!text.includes('`') && !text.includes('${')) mark = '`'
  }
  const escaped = text.replace(/[\x00-\x1f\x7f-\x9f\\']|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, c => {
    if (c === "'" && mark !== "'") return c
    if (Object.hasOwn(escapes, c)) return escapes[c]
    const code = c.charCodeAt(0)
    return code > 0xff ? '\\u' + code.toString(16) : '\\x' + code.toString(16).padStart(2, '0').toUpperCase()
  })
  return mark + escaped + mark
}
const keyText = key => typeof key === 'symbol' ? `[${key.toString()}]` : IDENTIFIER.test(key) ? key : quote(key)

const className = object => {
  for (let o = object, first = true; o !== null; o = Object.getPrototypeOf(o), first = false) {
    const d = Object.getOwnPropertyDescriptor(o, 'constructor')
    if (d && typeof d.value === 'function' && d.value.name !== '') return d.value.name
  }
  return null
}

function functionLabel(fn) {
  const source = Function.prototype.toString.call(fn)
  if (source.startsWith('class') && /^class\b/.test(source)) {
    const parent = Object.getPrototypeOf(fn)
    let label = `class ${Object.hasOwn(fn, 'name') && fn.name || '(anonymous)'}`
    if (parent !== Function.prototype && parent !== null) label += ` extends ${parent.name || '(anonymous)'}`
    return `[${label}]`
  }
  const type = /^async\s*(function)?\s*\*/.test(source) ? 'AsyncGeneratorFunction' : /^(async\b)/.test(source) ? 'AsyncFunction'
    : /^(function\s*)?\*/.test(source) || /^function\s*\*/.test(source) ? 'GeneratorFunction' : 'Function'
  return fn.name ? `[${type}: ${fn.name}]` : `[${type} (anonymous)]`
}

function errorStack(error) {
  const name = error.name ?? 'Error', message = error.message ?? ''
  const header = message ? `${name}: ${message}` : String(name)
  // The runtime's own frames say nothing about the program.
  const frames = typeof error.stack === 'string' ? error.stack.replace(/\n+$/, '').split('\n').filter(line => !/\((node:[^)]*|native)\)$/.test(line)).join('\n') : ''
  if (!frames) return `[${header}]`
  if (frames.startsWith(header) || /^[A-Za-z]*Error\b/.test(frames)) return frames
  const constructor = className(error)
  const shown = constructor && constructor !== name && !header.startsWith(constructor) ? `${constructor} [${String(name)}]${message ? ': ' + message : ''}` : header
  return shown + '\n' + frames
}

function primitive(value, ctx) {
  if (typeof value === 'string') {
    if (ctx.indent + value.length + 4 > BREAK && value.length > 16 && value.slice(0, -1).includes('\n')) {
      return value.split(/(?<=\n)/).map(line => quote(line)).join(` +\n${' '.repeat(ctx.indent + 2)}`)
    }
    return quote(value)
  }
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value)
  if (typeof value === 'bigint') return value + 'n'
  if (typeof value === 'symbol') return value.toString()
  return String(value)
}

function value(v, ctx, depth, typed) {
  if (v === null) return 'null'
  if (typeof v !== 'object' && typeof v !== 'function') return primitive(v, ctx)
  const own = v[custom]
  if (typeof own === 'function' && own !== inspect) {
    const out = own.call(v, ctx.depth - depth, { ...ctx.options, depth: ctx.depth - depth }, inspect)
    if (out !== v) return typeof out === 'string' ? out.replaceAll('\n', '\n' + ' '.repeat(ctx.indent)) : value(out, ctx, depth)
  }
  if (ctx.seen.includes(v)) {
    ctx.circular ??= new Map()
    let n = ctx.circular.get(v)
    if (n === undefined) ctx.circular.set(v, n = ctx.circular.size + 1)
    return `[Circular *${n}]`
  }
  return object(v, ctx, depth)
}

function object(v, ctx, depth) {
  let constructor = className(v)
  const tag = typeof v[Symbol.toStringTag] === 'string' ? v[Symbol.toStringTag] : ''
  let keys = Object.keys(v)
  for (const symbol of Object.getOwnPropertySymbols(v)) if (Object.prototype.propertyIsEnumerable.call(v, symbol)) keys.push(symbol)
  if (ctx.hidden) keys = Reflect.ownKeys(v)
  const prefix = (name, size = '') => {
    let text = constructor === null ? `[${name}${size}: null prototype]` : constructor + size
    if (tag && tag !== constructor) text += ` [${tag}]`
    return text + ' '
  }
  let base = '', braces = ['{', '}'], entries = () => [], kind = 'object'
  const type = toString.call(v).slice(8, -1)
  const inner = () => depth + 1

  if (Array.isArray(v)) {
    keys = keys.filter(k => typeof k === 'symbol' || !/^(0|[1-9][0-9]*)$/.test(k))
    braces = [(constructor === 'Array' && !tag ? '' : prefix('Array', `(${v.length})`)) + '[', ']']
    kind = 'array'
    entries = () => {
      const out = []
      let shown = 0, i = 0
      for (; i < v.length && out.length < ctx.maxArray; i++) {
        const d = Object.getOwnPropertyDescriptor(v, i)
        if (d === undefined) {
          let gap = 1
          while (i + 1 < v.length && !Object.hasOwn(v, i + 1)) { gap++; i++ }
          out.push(`<${gap} empty item${gap > 1 ? 's' : ''}>`)
        } else out.push(property(v, i, ctx, inner(), d, true))
        shown = i + 1
      }
      if (shown < v.length) out.push(`... ${v.length - shown} more item${v.length - shown > 1 ? 's' : ''}`)
      return out
    }
    if (!v.length && !keys.length) return braces[0] + ']'
  } else if (type === 'Map' || type === 'Set') {
    braces = [prefix(type, `(${v.size})`) + '{', '}']
    entries = () => {
      const out = []
      ctx.indent += 2
      for (const item of v) {
        if (out.length >= ctx.maxArray) { out.push(`... ${v.size - out.length} more items`); break }
        out.push(type === 'Map' ? `${value(item[0], ctx, inner())} => ${value(item[1], ctx, inner())}` : value(item, ctx, inner()))
      }
      ctx.indent -= 2
      return out
    }
    if (!v.size && !keys.length) return braces[0] + '}'
  } else if (type === 'MapIterator' || type === 'SetIterator' || type === 'Array Iterator') {
    return `Object [${tag || type}] {  }`
  } else if (type === 'WeakMap' || type === 'WeakSet') {
    braces = [prefix(type) + '{', '}']
    entries = () => ['<items unknown>']
  } else if (ArrayBuffer.isView(v) && type !== 'DataView') {
    if (constructor === 'Buffer') {
      const hex = Array.from(v.subarray(0, 50), b => b.toString(16).padStart(2, '0')).join(' ')
      return `<Buffer ${hex}${v.length > 50 ? ` ... ${v.length - 50} more byte${v.length > 51 ? 's' : ''}` : ''}>`
    }
    keys = keys.filter(k => typeof k === 'symbol' || !/^(0|[1-9][0-9]*)$/.test(k))
    braces = [prefix(type, `(${v.length})`) + '[', ']']
    kind = 'array'
    entries = () => {
      const out = Array.from(v.subarray(0, ctx.maxArray), n => primitive(n, ctx))
      if (v.length > out.length) out.push(`... ${v.length - out.length} more items`)
      return out
    }
    if (!v.length && !keys.length) return braces[0] + ']'
  } else if (type === 'ArrayBuffer') {
    braces = [prefix(type) + '{', '}']
    keys = ['byteLength', ...keys]
    entries = () => [`[Uint8Contents]: <${Array.from(new Uint8Array(v, 0, Math.min(v.byteLength, 50)), b => b.toString(16).padStart(2, '0')).join(' ')}>`]
  } else if (type === 'Promise' && native.promise(v)) {
    const [state, result] = native.promise(v)
    braces = [prefix(type) + '{', '}']
    entries = () => {
      if (state === 0) return ['<pending>']
      ctx.indent += 2
      const text = value(result, ctx, inner())
      ctx.indent -= 2
      return [state === 2 ? `<rejected> ${text}` : text]
    }
  } else if (typeof v === 'function') {
    base = functionLabel(v)
    keys = keys.filter(k => k !== 'prototype')
    if (!keys.length) return base
  } else if (v instanceof Error || type === 'Error') {
    base = errorStack(v)
    keys = keys.filter(k => k !== 'stack' && k !== 'message')
    if (v.cause !== undefined && !keys.includes('cause')) keys.push('cause')
    if (v.errors !== undefined && Array.isArray(v.errors) && !keys.includes('errors')) keys.push('errors')
    if (ctx.indent) base = base.replaceAll('\n', '\n' + ' '.repeat(ctx.indent))
    if (!keys.length) return base
  } else if (type === 'RegExp') {
    base = RegExp.prototype.toString.call(v)
    keys = keys.filter(k => k !== 'lastIndex')
    if (!keys.length) return base
  } else if (type === 'Date') {
    base = Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString()
    if (!keys.length) return base
  } else if ((type === 'Number' || type === 'String' || type === 'Boolean' || type === 'BigInt' || type === 'Symbol') && typeof v.valueOf() !== 'object') {
    base = `[${type}: ${primitive(v.valueOf(), ctx)}]`
    if (type === 'String') keys = keys.filter(k => typeof k === 'symbol' || !/^\d+$/.test(k))
    if (!keys.length) return base
  } else {
    braces = ['{', '}']
    if (constructor !== 'Object' || tag) braces[0] = prefix('Object') + '{'
    if (!keys.length) return braces[0] + '}'
  }

  if (depth > ctx.depth) return `[${constructor ?? 'Object: null prototype'}]`

  ctx.seen.push(v)
  ctx.current = depth + 1
  let output = entries()
  for (const key of keys) output.push(property(v, key, ctx, inner(), Object.getOwnPropertyDescriptor(v, key) ?? { value: v[key], enumerable: key !== 'byteLength' }, false))
  ctx.seen.pop()

  if (ctx.circular?.has(v)) {
    const reference = `<ref *${ctx.circular.get(v)}>`
    base = base ? `${reference} ${base}` : reference
  }
  if (ctx.sorted) output.sort()
  return reduce(output, ctx, base, braces, kind, depth + 1, v)
}

function property(holder, key, ctx, depth, descriptor, element) {
  let text
  if (descriptor.get || descriptor.set) text = descriptor.get ? descriptor.set ? '[Getter/Setter]' : '[Getter]' : '[Setter]'
  else {
    ctx.indent += 2
    text = value(descriptor.value, ctx, depth)
    ctx.indent -= 2
  }
  if (element) return text
  const name = descriptor.enumerable === false ? `[${String(key)}]` : keyText(key)
  return `${name}: ${text}`
}

const fits = (output, start, base) => {
  let total = output.length + start
  if (total + output.length > BREAK) return false
  for (const entry of output) {
    total += entry.length
    if (total > BREAK) return false
  }
  return base === '' || !base.includes('\n')
}

/** Long arrays in columns. */
function group(output, ctx, items) {
  let total = 0, longest = 0
  const shown = items.length > ctx.maxArray ? output.length - 1 : output.length
  const lengths = []
  for (let i = 0; i < shown; i++) {
    const length = output[i].length
    lengths.push(length)
    if (longest < length) longest = length
    total += length + 2
  }
  const width = longest + 2
  if (!(width * 3 + ctx.indent < BREAK && (total / width > 5 || longest <= 6))) return output
  const bias = Math.sqrt(width - total / output.length)
  const biased = Math.max(width - 3 - bias, 1)
  const columns = Math.min(Math.round(Math.sqrt(2.5 * biased * shown) / biased), Math.floor((BREAK - ctx.indent) / width), COMPACT * 4, 15)
  if (columns <= 1) return output
  const widths = []
  for (let i = 0; i < columns; i++) {
    let line = 0
    for (let j = i; j < shown; j += columns) if (lengths[j] > line) line = lengths[j]
    widths.push(line + 2)
  }
  let pad = 'padStart'
  for (let i = 0; i < shown; i++) {
    if (typeof items[i] !== 'number' && typeof items[i] !== 'bigint') { pad = 'padEnd'; break }
  }
  const rows = []
  for (let i = 0; i < shown; i += columns) {
    const max = Math.min(i + columns, shown)
    let row = '', j = i
    for (; j < max - 1; j++) row += `${output[j]}, `[pad](widths[j - i], ' ')
    row += pad === 'padStart' ? output[j].padStart(widths[j - i] - 2, ' ') : output[j]
    rows.push(row)
  }
  if (shown < output.length) rows.push(output[shown])
  return rows
}

function reduce(output, ctx, base, braces, kind, depth, v) {
  const count = output.length
  if (kind === 'array' && output.length > 6) output = group(output, ctx, v)
  if (ctx.current - depth < COMPACT && count === output.length) {
    const start = output.length + ctx.indent + braces[0].length + base.length + 10
    if (fits(output, start, base)) {
      const joined = output.join(', ')
      if (!joined.includes('\n')) return `${base ? base + ' ' : ''}${braces[0]} ${joined} ${braces[1]}`
    }
  }
  const newline = '\n' + ' '.repeat(ctx.indent)
  return `${base ? base + ' ' : ''}${braces[0]}${newline}  ${output.join(`,${newline}  `)}${newline}${braces[1]}`
}

function inspect(v, options) {
  if (typeof options !== 'object' || options === null) options = {}
  const ctx = {
    seen: [], indent: 0, current: 0, circular: null, options,
    depth: options.depth === null ? Infinity : options.depth ?? 2,
    maxArray: options.maxArrayLength === null ? Infinity : options.maxArrayLength ?? 100,
    hidden: !!options.showHidden, sorted: !!options.sorted,
  }
  return value(v, ctx, 0)
}
inspect.custom = custom
inspect.defaultOptions = { depth: 2, maxArrayLength: 100 }

const plainError = v => v instanceof Error
function format(...args) {
  const first = args[0]
  let text = '', at = 0, join = ''
  if (typeof first === 'string') {
    if (args.length === 1) return first
    let last = 0
    at = 1
    for (let i = 0; i < first.length - 1; i++) {
      if (first[i] !== '%') continue
      const spec = first[i + 1]
      let piece
      if (spec === '%') piece = '%'
      else if (!'sdifjoOc'.includes(spec) || at >= args.length) continue
      else {
        const arg = args[at++]
        if (spec === 's') {
          piece = typeof arg === 'string' ? arg
            : typeof arg === 'number' ? primitive(arg, {}) : typeof arg === 'bigint' ? arg + 'n'
            : typeof arg !== 'object' && typeof arg !== 'function' || arg === null ? String(arg)
            : plainError(arg) || typeof arg.toString === 'function' && arg.toString !== Object.prototype.toString && arg.toString !== Array.prototype.toString && !Array.isArray(arg) && className(arg) !== 'Object' && Object.hasOwn(Object.getPrototypeOf(arg) ?? {}, 'toString')
              ? String(arg) : inspect(arg, { depth: 0 })
        } else if (spec === 'd' || spec === 'i') {
          if (typeof arg === 'bigint') piece = arg + 'n'
          else piece = typeof arg === 'symbol' ? 'NaN' : primitive(spec === 'i' ? Number.parseInt(arg) : Number(arg), {})
        } else if (spec === 'f') piece = typeof arg === 'symbol' ? 'NaN' : primitive(Number.parseFloat(arg), {})
        else if (spec === 'j') {
          try { piece = JSON.stringify(arg) } catch (error) {
            if (!String(error.message).includes('circular')) throw error
            piece = '[Circular]'
          }
        } else if (spec === 'o') piece = inspect(arg, { showHidden: true, depth: 4 })
        else if (spec === 'O') piece = inspect(arg)
        else piece = ''
      }
      text += first.slice(last, i) + piece
      last = i + 2
      i++
    }
    text += first.slice(last)
    join = ' '
  }
  for (; at < args.length; at++) {
    const arg = args[at]
    text += join + (typeof arg === 'string' ? arg : inspect(arg))
    join = ' '
  }
  return text
}
Object.assign(exports, { inspect, format })
