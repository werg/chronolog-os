// SPDX-License-Identifier: MIT
// Deterministic JavaScript-to-WebAssembly compiler (`chronolog.jit` / `node:jit`).
//
// Two-tier Wasm JIT invoked directly from QuickJS-NG's `JS_CallInternal` once a function has run
// 16,384 calls or 4,096 rounds of its loops (`jit_calls`, `jit_loops`); CHRONOLOG_JIT=eager: at its third call
// (zero source rewriting, 100% JS function identity preserved):
//   - Tier 1 (Unboxed Fast Kernel): compiles numeric (`f64`/`i32`) and TypedArray
//     (`Uint8Array`, `Int32Array`, `Uint32Array`, `Float32Array`, `Float64Array`)
//     functions with loops, Math, and recursion (up to a depth) to register-only Wasm;
//     where it cannot go on it takes back its stores and the original bytecode runs.
//   - Tier 2 (General Dynamic QuickJS Bytecode Kernel): compiles arbitrary QuickJS
//     bytecode CFGs (objects, strings, arrays, methods, closures, globals, calls)
//     directly to Wasm with inline `JS_TAG_INT` fast-paths and exact JSValue
//     refcounting + exception propagation via exported QuickJS C-API helpers. By itself only for
//     functions with 16,384 rounds of loops: others gain nothing. `compileBytecode(fn)` asks for it.
//
// A compiled function gives exactly what the interpreter gives, or it is not compiled by that tier.
// Compiled LLVM `dylink.0` `.so` side modules are in `/tmp` only while they are loaded (graceful
// fallback if `/tmp` is unwritable).

'use strict'

const I32 = 0x7f, I64 = 0x7e, F64 = 0x7c, FUNCREF = 0x70, VOID = 0x40
const TYPED_KINDS = {
  Uint8Array: 0, Int32Array: 1, Uint32Array: 2, Float32Array: 3, Float64Array: 4,
}
const TY_F64 = 'f64', TY_BOOL = 'bool'
const TY_U8 = 'Uint8Array', TY_I32A = 'Int32Array', TY_U32A = 'Uint32Array'
const TY_F32A = 'Float32Array', TY_F64A = 'Float64Array'
const isTypedArray = t => Object.hasOwn(TYPED_KINDS, t)

// QuickJS wasm32 NaN-boxed JSValue tag constants (upper 32 bits of uint64_t):
const JS_NULL_HI = 2
const JS_UNDEF_HI = 3
const JS_UNINIT_HI = 4
const JS_EXC_HI = 6
const MAX_TIER1_DEPTH = 4096

// --- Wasm binary encoder ----------------------------------------------------

function uleb(n) {
  const out = []
  let v = n >>> 0
  do {
    let b = v & 0x7f
    v >>>= 7
    if (v) b |= 0x80
    out.push(b)
  } while (v)
  return out
}

function sleb(n) {
  const out = []
  let v = n | 0
  for (;;) {
    const b = v & 0x7f
    v >>= 7
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      out.push(b)
      return out
    }
    out.push(b | 0x80)
  }
}

function sleb64(lo, hi) {
  // Encode 64-bit signed integer given as (lo: uint32, hi: int32)
  let v = (BigInt(hi | 0) << 32n) | BigInt(lo >>> 0)
  const out = []
  for (;;) {
    const b = Number(v & 0x7fn)
    v >>= 7n
    if ((v === 0n && (b & 0x40) === 0) || (v === -1n && (b & 0x40) !== 0)) {
      out.push(b)
      return out
    }
    out.push(b | 0x80)
  }
}

function strBytes(s) {
  const b = new Uint8Array(native.encode(s))
  return [...uleb(b.length), ...b]
}

function vec(items) {
  const out = uleb(items.length)
  for (const it of items) for (let i = 0; i < it.length; i++) out.push(it[i])
  return out
}

function section(id, body) {
  return [id, ...uleb(body.length), ...body]
}

const f64Buf = new ArrayBuffer(8)
const f64View = new DataView(f64Buf)
const f64U8 = new Uint8Array(f64Buf)
function f64Bytes(val) {
  f64View.setFloat64(0, val, true)
  return [f64U8[0], f64U8[1], f64U8[2], f64U8[3], f64U8[4], f64U8[5], f64U8[6], f64U8[7]]
}

class WasmSideBuilder {
  constructor() {
    this.types = []
    this.typeMap = new Map()
    this.imports = []
    this.numFuncImports = 0
    this.numGlobalImports = 0
    this.funcTypes = []
    this.funcBodies = []
    this.globals = []
    this.exports = []
  }

  addType(params, results) {
    const key = params.join(',') + '>' + results.join(',')
    let idx = this.typeMap.get(key)
    if (idx === undefined) {
      idx = this.types.length
      this.types.push({ params, results })
      this.typeMap.set(key, idx)
    }
    return idx
  }

  importMemory() {
    this.imports.push([...strBytes('env'), ...strBytes('memory'), 0x02, 0x00, 0x00])
  }

  importTable() {
    this.imports.push([...strBytes('env'), ...strBytes('__indirect_function_table'), 0x01, FUNCREF, 0x00, 0x00])
  }

  importGlobal(mod, name, vt, mut) {
    const idx = this.numGlobalImports++
    this.imports.push([...strBytes(mod), ...strBytes(name), 0x03, vt, mut ? 1 : 0])
    return idx
  }

  importFunc(mod, name, params, results) {
    const ty = this.addType(params, results)
    const idx = this.numFuncImports++
    this.imports.push([...strBytes(mod), ...strBytes(name), 0x00, ...uleb(ty)])
    return idx
  }

  addGlobal(vt, mut, init) {
    const idx = this.numGlobalImports + this.globals.length
    this.globals.push({ vt, mut, init })
    return idx
  }

  reserveFunc(params, results) {
    const ty = this.addType(params, results)
    const idx = this.numFuncImports + this.funcTypes.length
    this.funcTypes.push(ty)
    this.funcBodies.push([])
    return idx
  }

  defineFunc(idx, localsList, code) {
    const groups = []
    for (const ty of localsList) {
      if (groups.length && groups[groups.length - 1][1] === ty) groups[groups.length - 1][0]++
      else groups.push([1, ty])
    }
    const locBytes = vec(groups.map(([c, t]) => [...uleb(c), t]))
    const body = [...locBytes, ...code, 0x0b]
    this.funcBodies[idx - this.numFuncImports] = [...uleb(body.length), ...body]
  }

  exportFunc(name, idx) {
    this.exports.push({ name, idx })
  }

  build(memSize = 16) {
    const alignedMem = Math.max(16, ((memSize + 15) >> 4) << 4)
    const memInfo = [...uleb(alignedMem), ...uleb(4), ...uleb(0), ...uleb(0)]
    const dylink = [...strBytes('dylink.0'), 0x01, ...uleb(memInfo.length), ...memInfo]
    const out = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
    out.push(...section(0, dylink))
    out.push(...section(1, vec(this.types.map(t => [0x60, ...uleb(t.params.length), ...t.params, ...uleb(t.results.length), ...t.results]))))
    out.push(...section(2, vec(this.imports)))
    out.push(...section(3, vec(this.funcTypes.map(t => uleb(t)))))
    if (this.globals.length) {
      out.push(...section(6, vec(this.globals.map(g => [g.vt, g.mut ? 1 : 0, ...g.init, 0x0b]))))
    }
    if (this.exports.length) {
      out.push(...section(7, vec(this.exports.map(e => [...strBytes(e.name), 0x00, ...uleb(e.idx)]))))
    }
    out.push(...section(10, vec(this.funcBodies)))
    return new Uint8Array(out)
  }
}

// --- Compact recursive-descent JS lexer & parser (Tier 1) -------------------

const KEYWORDS = new Set([
  'function', 'return', 'let', 'const', 'var', 'if', 'else', 'for', 'while', 'do',
  'break', 'continue', 'true', 'false', 'undefined', 'NaN', 'Infinity',
])

const TWO_THREE_OPS = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**',
  '<=', '>=', '==', '!=', '&&', '||', '++', '--', '=>',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>',
]

function tokenize(src) {
  const tokens = []
  let i = 0
  let nl = false // whether a line ended since the last token, which may end a statement
  const push = token => { token.nl = nl; nl = false; tokens.push(token) }
  const n = src.length
  if (/<!--|-->/.test(src)) throw new Error('JS_JIT_UNSUPPORTED: HTML-like comment')
  while (i < n) {
    const ch = src[i]
    if (ch === '\n' || ch === '\r') { nl = true; i++; continue }
    if (ch === ' ' || ch === '\t') { i++; continue }
    if (ch === '/' && src[i + 1] === '/') { while (i < n && !/[\n\r\u2028\u2029]/.test(src[i])) i++; continue }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      while (i + 1 < n && !(src[i] === '*' && src[i + 1] === '/')) { if (/[\n\r\u2028\u2029]/.test(src[i])) nl = true; i++ }
      i += 2
      continue
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      const start = i
      if (ch === '0' && /[xXbBoO]/.test(src[i + 1] ?? '')) {
        i += 2
        while (i < n && /[0-9a-fA-F_]/.test(src[i])) i++
      } else {
        while (i < n && /[0-9_]/.test(src[i])) i++
        if (src[i] === '.') { i++; while (i < n && /[0-9_]/.test(src[i])) i++ }
        if (src[i] === 'e' || src[i] === 'E') {
          i++
          if (src[i] === '+' || src[i] === '-') i++
          while (i < n && /[0-9_]/.test(src[i])) i++
        }
      }
      const raw = src.slice(start, i).replace(/_/g, '')
      const v = Number(raw)
      // 1n, 3px and 010 (which is 8) are no such numbers
      if (Number.isNaN(v) || /^0[0-9]/.test(raw) || /[\w$\\]/.test(src[i] ?? '')) throw new Error('JS_JIT_UNSUPPORTED: number ' + raw)
      push({ t: 'num', v })
      continue
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$') {
      const start = i++
      while (i < n && /[a-zA-Z0-9_$]/.test(src[i])) i++
      const word = src.slice(start, i)
      if (word === 'arguments' || word === 'eval') throw new Error('JS_JIT_UNSUPPORTED: ' + word)
      push({ t: KEYWORDS.has(word) ? 'kw' : 'id', v: word })
      continue
    }
    let matched = null
    for (const op of TWO_THREE_OPS) {
      if (src.startsWith(op, i)) { matched = op; break }
    }
    if (matched) {
      push({ t: 'op', v: matched })
      i += matched.length
      continue
    }
    if ('(){}[];,.:?+-*/%&|^~!<>='.includes(ch)) {
      push({ t: 'op', v: ch })
      i++
      continue
    }
    throw new Error('JS_JIT_UNSUPPORTED: unexpected char ' + ch)
  }
  push({ t: 'eof', v: '' })
  return tokens
}

function parseFunction(src) {
  const toks = tokenize(src)
  let pos = 0
  const peek = (k = 0) => toks[pos + k] || { t: 'eof', v: '' }
  const next = () => toks[pos++]
  const eat = v => {
    const tk = peek()
    if (tk.v !== v) throw new Error(`JS_JIT_PARSE: expected '${v}', got '${tk.v}'`)
    return next()
  }
  const maybe = v => (peek().v === v ? (next(), true) : false)
  const endStmt = () => {
    if (maybe(';') || peek().v === '}' || peek().t === 'eof' || peek().nl) return
    throw new Error(`JS_JIT_UNSUPPORTED: '${peek().v}' after a statement`)
  }

  function parseFn() {
    let name = null
    const params = []
    if (peek().t === 'kw' && peek().v === 'function') {
      next()
      if (peek().t === 'id') name = next().v
      eat('(')
      if (!maybe(')')) {
        do {
          const p = next()
          if (p.t !== 'id') throw new Error('JS_JIT_UNSUPPORTED: complex parameter')
          params.push(p.v)
        } while (maybe(','))
        eat(')')
      }
      const body = parseBlock()
      return { name, params, body }
    }
    if (maybe('(')) {
      if (!maybe(')')) {
        do {
          const p = next()
          if (p.t !== 'id') throw new Error('JS_JIT_UNSUPPORTED: complex arrow param')
          params.push(p.v)
        } while (maybe(','))
        eat(')')
      }
    } else if (peek().t === 'id') {
      params.push(next().v)
    }
    eat('=>')
    const body = peek().v === '{' ? parseBlock() : [{ k: 'return', value: parseAssign() }]
    return { name, params, body }
  }

  function parseBlock() {
    eat('{')
    const stmts = []
    while (peek().v !== '}' && peek().t !== 'eof') stmts.push(parseStmt())
    eat('}')
    return stmts
  }

  function parseDeclList() {
    const decls = []
    do {
      const id = next()
      if (id.t !== 'id') throw new Error('JS_JIT_UNSUPPORTED: destructuring')
      const init = maybe('=') ? parseAssign() : null
      decls.push({ name: id.v, init })
    } while (maybe(','))
    return decls
  }

  function parseStmt() {
    const tk = peek()
    if (tk.v === ';') { next(); return { k: 'empty' } }
    if (tk.v === '{') return { k: 'block', body: parseBlock() }
    if (tk.t === 'kw' && (tk.v === 'let' || tk.v === 'const' || tk.v === 'var')) {
      next()
      const decls = parseDeclList()
      endStmt()
      return { k: 'decl', kind: tk.v, decls }
    }
    if (tk.t === 'kw' && tk.v === 'return') {
      next()
      const value = (peek().v === ';' || peek().v === '}' || peek().t === 'eof' || peek().nl) ? null : parseExpr()
      endStmt()
      return { k: 'return', value }
    }
    if (tk.t === 'kw' && tk.v === 'if') {
      next(); eat('('); const test = parseExpr(); eat(')')
      const thenBranch = parseStmt()
      const elseBranch = (peek().t === 'kw' && peek().v === 'else') ? (next(), parseStmt()) : null
      return { k: 'if', test, thenBranch, elseBranch }
    }
    if (tk.t === 'kw' && tk.v === 'while') {
      next(); eat('('); const test = parseExpr(); eat(')')
      const body = parseStmt()
      return { k: 'while', test, body }
    }
    if (tk.t === 'kw' && tk.v === 'do') {
      next()
      const body = parseStmt()
      eat('while'); eat('('); const test = parseExpr(); eat(')'); maybe(';')
      return { k: 'do', test, body }
    }
    if (tk.t === 'kw' && tk.v === 'for') {
      next(); eat('(')
      let init = null
      if (!maybe(';')) {
        if (peek().t === 'kw' && (peek().v === 'let' || peek().v === 'var' || peek().v === 'const')) {
          const kind = next().v
          init = { k: 'decl', kind, decls: parseDeclList() }
        } else {
          init = { k: 'expr', expr: parseExpr() }
        }
        eat(';')
      }
      const test = peek().v === ';' ? null : parseExpr()
      eat(';')
      const update = peek().v === ')' ? null : parseExpr()
      eat(')')
      const body = parseStmt()
      return { k: 'for', init, test, update, body }
    }
    if (tk.t === 'kw' && tk.v === 'break') { next(); endStmt(); return { k: 'break' } }
    if (tk.t === 'kw' && tk.v === 'continue') { next(); endStmt(); return { k: 'continue' } }
    const expr = parseExpr()
    endStmt()
    return { k: 'expr', expr }
  }

  function parseExpr() {
    let e = parseAssign()
    while (maybe(',')) e = { k: 'seq', left: e, right: parseAssign() }
    return e
  }

  const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>='])
  function parseAssign() {
    const left = parseTernary()
    if (ASSIGN_OPS.has(peek().v)) {
      const op = next().v
      const right = parseAssign()
      return { k: 'assign', op, left, right }
    }
    return left
  }

  function parseTernary() {
    const test = parseBin(0)
    if (maybe('?')) {
      const cons = parseAssign()
      eat(':')
      const alt = parseAssign()
      return { k: 'ternary', test, cons, alt }
    }
    return test
  }

  const PRECEDENCE = [
    ['||'], ['&&'], ['|'], ['^'], ['&'],
    ['===', '!==', '==', '!='],
    ['<', '<=', '>', '>='],
    ['<<', '>>', '>>>'],
    ['+', '-'],
    ['*', '/', '%'],
  ]

  function parseBin(level) {
    if (level >= PRECEDENCE.length) return parseUnary()
    let left = parseBin(level + 1)
    const ops = PRECEDENCE[level]
    while (ops.includes(peek().v)) {
      const op = next().v
      const right = parseBin(level + 1)
      left = { k: 'bin', op, left, right }
    }
    return left
  }

  function parseUnary() {
    const v = peek().v
    if (v === '-' || v === '+' || v === '!' || v === '~') {
      next()
      return { k: 'unary', op: v, arg: parseUnary() }
    }
    if (v === '++' || v === '--') {
      next()
      return { k: 'update', op: v, prefix: true, arg: parsePostfix() }
    }
    return parsePostfix()
  }

  function parsePostfix() {
    let e = parsePrimary()
    for (;;) {
      if (maybe('.')) {
        const prop = next()
        if (prop.t !== 'id' && prop.t !== 'kw') throw new Error('JS_JIT_PARSE: expected property')
        e = { k: 'member', obj: e, prop: prop.v }
      } else if (maybe('[')) {
        const idx = parseExpr()
        eat(']')
        e = { k: 'index', obj: e, idx }
      } else if (maybe('(')) {
        const args = []
        if (!maybe(')')) {
          do { args.push(parseAssign()) } while (maybe(','))
          eat(')')
        }
        e = { k: 'call', callee: e, args }
      } else if ((peek().v === '++' || peek().v === '--') && !peek().nl) {
        const op = next().v
        e = { k: 'update', op, prefix: false, arg: e }
      } else {
        break
      }
    }
    return e
  }

  function parsePrimary() {
    const tk = peek()
    if (tk.t === 'num') { next(); return { k: 'num', v: tk.v } }
    if (tk.t === 'kw' && (tk.v === 'true' || tk.v === 'false')) { next(); return { k: 'bool', v: tk.v === 'true' } }
    if (tk.t === 'kw' && tk.v === 'NaN') { next(); return { k: 'num', v: NaN } }
    if (tk.t === 'kw' && tk.v === 'Infinity') { next(); return { k: 'num', v: Infinity } }
    if (tk.t === 'id') { next(); return { k: 'id', name: tk.v } }
    if (maybe('(')) {
      const e = parseExpr()
      eat(')')
      return e
    }
    throw new Error(`JS_JIT_UNSUPPORTED: token '${tk.v}'`)
  }

  const ast = parseFn()
  if (peek().t !== 'eof') throw new Error(`JS_JIT_UNSUPPORTED: '${peek().v}' after the function`)
  if (new Set(ast.params).size !== ast.params.length) throw new Error('JS_JIT_UNSUPPORTED: a parameter twice')
  return ast
}

// --- Tier 1: Unboxed Fast Wasm Kernel ---------------------------------------

const BITWISE_OPS = new Set(['|', '&', '^', '<<', '>>', '>>>'])
const COMPARE_OPS = { '===': 0x61, '==': 0x61, '!==': 0x62, '!=': 0x62, '<': 0x63, '>': 0x64, '<=': 0x65, '>=': 0x66 }
// In the order of the bits js_jit_math takes
const MATH_FNS = ['sqrt', 'abs', 'floor', 'ceil', 'trunc', 'clz32', 'imul', 'min', 'max']

// Every value in a kernel is an f64 whose type, 'num' or 'bool' (0 or 1), is known here. What has no
// such type (a variable that may still be undefined, `x > 0 && y`) is refused and left to Tier 2.
//
// A kernel gives up (`gDeopt`) where the result would be something else: at a read outside an array
// and when it recurses too deep. The call is then interpreted from its start, so what was stored is
// taken back first: js_jit_undo is told of each store after which the kernel can still give up.
function compileAstToWasm(fnAsts, hintsList, guardSelf = false) {
  let refused
  // What a kernel gives another is a number, or else a boolean
  for (const given of ['num', 'bool']) {
    try {
      const passes = fnAsts.map(() => ({}))
      let built = buildKernels(fnAsts, hintsList, guardSelf, given, passes)
      if (built.again) built = buildKernels(fnAsts, hintsList, guardSelf, given, passes)
      if (built.specs.some(s => s.valueUsed && (s.kinds.size !== 1 || !s.kinds.has(given)))) throw new Error('JS_JIT_UNSUPPORTED: type of a call')
      return built
    } catch (error) {
      refused ??= error
      if (!hasInternalCalls(fnAsts.map(a => a.body), { has: () => true })) break
    }
  }
  throw refused
}

function buildKernels(fnAsts, hintsList, guardSelf, given, passes) {
  const m = new WasmSideBuilder()
  m.importMemory()
  m.importTable()
  m.importGlobal('env', '__memory_base', I32, false)
  m.importGlobal('env', '__table_base', I32, false)
  const gSP = m.importGlobal('env', '__stack_pointer', I32, true)

  const imp = {
    argF64: m.importFunc('env', 'js_jit_arg_f64', [I32, I32, I32, I32], [I32]),
    argTyped: m.importFunc('env', 'js_jit_arg_typed', [I32, I32, I32, I32, I32, I32], [I32]),
    retF64: m.importFunc('env', 'js_jit_ret_f64', [I32, F64, I32], []),
    retBool: m.importFunc('env', 'js_jit_ret_bool', [I32, I32, I32], []),
    retUndef: m.importFunc('env', 'js_jit_ret_undef', [I32], []),
    depthRoom: m.importFunc('env', 'js_jit_depth_room', [I32, I32], [I32]),
    namesItself: m.importFunc('env', 'js_jit_names_itself', [I32, I32], [I32]),
    math: m.importFunc('env', 'js_jit_math', [I32, I32, I32], [I32]),
    fmod: m.importFunc('env', 'js_jit_fmod', [F64, F64], [F64]),
    undo: m.importFunc('env', 'js_jit_undo', [I32, I32, I32, I32], [I32]),
    undoEnd: m.importFunc('env', 'js_jit_undo_end', [I32], []),
  }
  imp.toInt32 = emitToInt32(m)

  const globals = {
    sp: gSP,
    deopt: m.addGlobal(I32, true, [0x41, 0x00]), // 0 = ok, 1 = deopt to QuickJS, 2 = deopt, recursed too deep
    depth: m.addGlobal(I32, true, [0x41, 0x00]), // calls that still fit
    ret: m.addGlobal(I32, true, [0x41, 0x00]), // of a kernel with results of several types: which this is
  }

  const fnSpecs = fnAsts.map((ast, idx) => {
    const hints = hintsList[idx] || {}
    const paramTypes = ast.params.map(p => (isTypedArray(hints[p]) ? hints[p] : TY_F64))
    const kernelParams = paramTypes.flatMap(pt => (isTypedArray(pt) ? [I32, I32] : [F64]))
    const kernelIdx = m.reserveFunc(kernelParams, [F64])
    const entryIdx = m.reserveFunc([I32, I32, I32, I32, I32, I32], [])
    return {
      ast, name: ast.name || `fn_${idx}`, paramTypes, retTy: TY_F64, kernelIdx, entryIdx, given, pass: passes[idx],
      kinds: new Set(), valueUsed: false, called: false, calls: new Set(), math: 0, undoes: false, lengths: new Set(),
    }
  })

  const fnByName = new Map(fnSpecs.map(s => [s.name, s]))
  for (const spec of fnSpecs) {
    spec.hasCalls = hasInternalCalls(spec.ast.body, fnByName)
    if (spec.hasCalls) for (const other of fnSpecs) other.called = true
  }

  for (const spec of fnSpecs) emitTier1Kernel(m, spec, fnByName, imp, globals)
  let again = false
  for (const spec of fnSpecs) {
    const mixed = spec.kinds.size > 1
    if (mixed !== !!spec.pass.mixed || spec.logs.some((log, i) => log !== (spec.pass.logs?.[i] ?? true))) again = true
    spec.pass.mixed = mixed
    spec.pass.logs = spec.logs
    spec.retTy = mixed ? 'mixed' : { num: TY_F64, bool: TY_BOOL, undef: 'undefined' }[[...spec.kinds][0] ?? 'undef']
  }
  if (again) return { again, specs: fnSpecs }
  for (const spec of fnSpecs) {
    const all = reachable(spec)
    emitTier1Entry(m, spec, imp, globals, { guardSelf: guardSelf && spec.hasCalls, undoes: all.some(s => s.undoes) })
    m.exportFunc('jit_' + spec.name, spec.entryIdx)
  }

  return { bytes: m.build(16), specs: fnSpecs }
}

/** A kernel and those it calls, however indirectly. */
function reachable(spec) {
  const all = new Set([spec])
  for (const s of all) for (const callee of s.calls) all.add(callee)
  return [...all]
}

/** ToInt32 of what is no int32: the low 32 bits of the integer part, whatever its size. */
function emitToInt32(m) {
  const idx = m.reserveFunc([F64], [I32])
  const code = [], e = (...bs) => { for (const b of bs) code.push(b) }
  const i64c = (lo, hi) => e(0x42, ...sleb64(lo, hi))
  e(0x20, 0, 0x99, 0x44, ...f64Bytes(9223372036854775808), 0x63) // |x| < 2^63
  e(0x04, I32)
  e(0x20, 0, 0xfc, 0x06, 0xa7)
  e(0x05)
  // x is an integer m * 2^s with s = exponent - 1075 >= 11: (low bits of m) << s, 0 from s = 32 on (NaN and the infinities too)
  e(0x20, 0, 0xbd); i64c(52, 0); e(0x88); i64c(0x7ff, 0); e(0x83, 0xa7, 0x41, ...sleb(1075), 0x6b, 0x22, 1)
  e(0x41, 31, 0x4a)
  e(0x04, I32)
  e(0x41, 0)
  e(0x05)
  e(0x20, 0, 0xbd, 0xa7, 0x20, 1, 0x74, 0x22, 2)
  e(0x41, 0, 0x20, 2, 0x6b)
  e(0x20, 0, 0x44, ...f64Bytes(0), 0x64) // positive: as it is
  e(0x1b)
  e(0x0b, 0x0b)
  m.defineFunc(idx, [I32, I32], code)
  return idx
}

/** The names a function's `var`s declare, in all its blocks. */
function varNames(node, names = new Set()) {
  if (Array.isArray(node)) for (const n of node) varNames(n, names)
  else if (node && typeof node === 'object') {
    if (node.k === 'decl' && node.kind === 'var') for (const d of node.decls) names.add(d.name)
    for (const part of [node.body, node.thenBranch, node.elseBranch, node.init]) if (part && typeof part === 'object') varNames(part, names)
  }
  return names
}

function emitTier1Kernel(m, spec, fnByName, imp, globals) {
  const { ast, paramTypes, kernelIdx } = spec
  const code = []
  const unsupported = what => { throw new Error('JS_JIT_UNSUPPORTED: ' + what) }

  // Variables: { idx, ty, kind, declared }, and `len`, `logged` of a typed array
  let scope = { vars: new Map(), parent: null }
  let assigned = new Set() // the variables that surely have a value here
  let dead = false // whether control does not get here
  let paramSlots = 0
  for (let i = 0; i < ast.params.length; i++) {
    const v = { idx: paramSlots++, ty: 'num', kind: 'param', declared: true }
    if (isTypedArray(paramTypes[i])) { v.ty = paramTypes[i]; v.len = paramSlots++ }
    scope.vars.set(ast.params[i], v)
    assigned.add(v)
  }
  const extraLocals = []
  const alloc = (wt = F64) => {
    const idx = paramSlots + extraLocals.length
    extraLocals.push(wt)
    return idx
  }
  for (const v of scope.vars.values()) if (isTypedArray(v.ty)) v.logged = alloc(I32)
  const declare = (name, kind) => {
    if (name === 'Math' || scope.vars.get(name)?.kind === 'let' || scope.vars.get(name)?.kind === 'const') unsupported('declaration of ' + name)
    if (!scope.vars.has(name)) scope.vars.set(name, { idx: alloc(F64), ty: null, kind, declared: kind === 'var' })
  }
  const declareLexical = stmts => {
    for (const s of stmts) if (s.k === 'decl' && s.kind !== 'var') for (const d of s.decls) declare(d.name, s.kind)
  }
  const inScope = (stmts, emit) => {
    scope = { vars: new Map(), parent: scope }
    declareLexical(stmts)
    emit()
    scope = scope.parent
  }
  const lookup = name => {
    for (let s = scope; s; s = s.parent) if (s.vars.has(name)) return s.vars.get(name)
    return null
  }
  const readable = name => {
    const v = lookup(name) ?? unsupported('free var ' + name)
    if (isTypedArray(v.ty)) unsupported('TypedArray as scalar')
    if (!v.declared || !assigned.has(v)) unsupported(`${name} may be undefined`)
    return v
  }
  const writable = (name, ty) => {
    const v = lookup(name) ?? unsupported('assign free var ' + name)
    if (isTypedArray(v.ty) || !v.declared || v.kind === 'const') unsupported('assign ' + name)
    v.ty ??= ty
    if (v.ty !== ty) unsupported(name + ' of several types')
    assigned.add(v)
    return v
  }
  const typedArray = (node, what) => {
    const v = node.k === 'id' ? lookup(node.name) : null
    return v && isTypedArray(v.ty) ? v : unsupported(what)
  }

  // Which variables have a value after code that may or may not have run
  const state = () => ({ assigned: new Set(assigned), dead })
  const goTo = s => { assigned = new Set(s.assigned); dead = s.dead }
  const join = (a, b) => {
    if (a.dead || b.dead) goTo(a.dead ? b : a)
    else { assigned = new Set([...a.assigned].filter(v => b.assigned.has(v))); dead = false }
  }

  const tmpF64A = alloc(F64), tmpF64B = alloc(F64)
  const tmpI32A = alloc(I32), tmpI32B = alloc(I32)

  const e = (...bs) => { for (const b of bs) code.push(b) }
  const lget = i => e(0x20, ...uleb(i))
  const lset = i => e(0x21, ...uleb(i))
  const ltee = i => e(0x22, ...uleb(i))
  const gget = i => e(0x23, ...uleb(i))
  const gset = i => e(0x24, ...uleb(i))
  const i32c = v => e(0x41, ...sleb(v))
  const f64c = v => e(0x44, ...f64Bytes(v))
  const callF = f => e(0x10, ...uleb(f))

  // Stores and places where the kernel may give up, in order, with the loops they are in
  const events = []
  const loops = []
  let loopCount = 0
  const event = store => { events.push({ store, loops: [...loops] }) }

  const leave = () => {
    if (spec.hasCalls) { gget(globals.depth); i32c(1); e(0x6a); gset(globals.depth) }
    e(0x0f)
  }
  const deoptRet = (codeVal = 1) => {
    i32c(codeVal); gset(globals.deopt)
    f64c(0); e(0x0f)
  }
  const ifDeopt = () => { event(false); e(0x04, VOID); deoptRet(1); e(0x0b) }

  // Recursion depth guard on entry when function makes kernel calls
  if (spec.hasCalls) {
    event(false)
    gget(globals.depth); i32c(1); e(0x6b); gset(globals.depth)
    gget(globals.depth); i32c(0); e(0x48)
    e(0x04, VOID); deoptRet(2); e(0x0b)
  }

  const f64ToI32 = () => {
    ltee(tmpF64A)
    e(0x99); f64c(2147483648.0); e(0x63)
    e(0x04, I32)
    lget(tmpF64A); e(0xfc, 0x02)
    e(0x05)
    lget(tmpF64A); callF(imp.toInt32)
    e(0x0b)
  }

  let blockDepth = 0
  const loopStack = []

  const isInt32Array = ty => ty === TY_U8 || ty === TY_I32A || ty === TY_U32A
  /** Whether emitI32 computes `node` without going through an f64. */
  const isI32 = node => {
    if (node.k === 'num') return Number.isInteger(node.v)
    if (node.k === 'raw') return !!node.i32
    if (node.k === 'unary') return node.op === '~'
    if (node.k === 'bin') return BITWISE_OPS.has(node.op)
    if (node.k === 'index') return node.obj.k === 'id' && isInt32Array(lookup(node.obj.name)?.ty)
    return node.k === 'call' && node.callee.k === 'member' && (node.callee.prop === 'imul' || node.callee.prop === 'clz32')
  }

  /** ToInt32(node) as an i32. */
  function emitI32(node) {
    if (node.k === 'num') { i32c(node.v | 0); return }
    if (!isI32(node)) { emitF64(node); f64ToI32(); return }
    if (node.k === 'raw') { node.i32(); return }
    if (node.k === 'unary') { emitI32(node.arg); i32c(-1); e(0x73); return }
    if (node.k === 'bin') {
      emitI32(node.left); emitI32(node.right)
      e({ '|': 0x72, '&': 0x71, '^': 0x73, '<<': 0x74, '>>': 0x75, '>>>': 0x76 }[node.op])
      return
    }
    if (node.k === 'index') { emitLoad(node, true); return }
    mathFn(node.callee, node.args.length)
    for (const arg of node.args) emitI32(arg)
    e(node.callee.prop === 'imul' ? 0x6c : 0x67)
  }

  const mathFn = (callee, count) => {
    const bit = MATH_FNS.indexOf(callee.prop)
    if (callee.obj.k !== 'id' || callee.obj.name !== 'Math' || lookup('Math') || fnByName.has('Math')) unsupported('call')
    if (bit < 0 || count !== (bit < 6 ? 1 : 2)) unsupported('Math.' + callee.prop)
    spec.math |= 1 << bit
  }

  /** The index into tmpI32B; leaves whether it is outside `array` (as -1, 0.5 and NaN are). Returns whether it is in tmpF64A too. */
  function emitIndex(array, idx) {
    if (isI32(idx) && !(idx.k === 'num' && idx.v !== (idx.v | 0)) && !(idx.k === 'bin' && idx.op === '>>>')
        && !(idx.k === 'index' && lookup(idx.obj.name).ty === TY_U32A)) {
      emitI32(idx); ltee(tmpI32B)
      lget(array.len); e(0x4f)
      return false
    }
    if (emitF64(idx) !== 'num') unsupported('index')
    ltee(tmpF64A); e(0xfc, 0x03); ltee(tmpI32B); e(0xb8)
    lget(tmpF64A); e(0x62)
    lget(tmpI32B); lget(array.len); e(0x4f, 0x72)
    return true
  }

  /** The element of `array` at the i32 local `at`. */
  function emitElement(array, at, asI32 = false) {
    lget(array.idx); lget(at)
    if (array.ty === TY_U8) { e(0x6a, 0x2d, 0x00, 0x00); if (!asI32) e(0xb8) }
    else if (array.ty === TY_I32A) { i32c(2); e(0x74, 0x6a, 0x28, 0x02, 0x00); if (!asI32) e(0xb7) }
    else if (array.ty === TY_U32A) { i32c(2); e(0x74, 0x6a, 0x28, 0x02, 0x00); if (!asI32) e(0xb8) }
    else if (array.ty === TY_F32A) { i32c(2); e(0x74, 0x6a, 0x2a, 0x02, 0x00, 0xbb) }
    else if (array.ty === TY_F64A) { i32c(3); e(0x74, 0x6a, 0x2b, 0x03, 0x00) }
  }

  function emitLoad(node, asI32 = false) {
    const array = typedArray(node.obj, 'non-TypedArray index')
    emitIndex(array, node.idx)
    ifDeopt()
    emitElement(array, tmpI32B, asI32)
  }

  /** Leaves the value as an f64 and returns its type, 'num' or 'bool'. */
  function emitF64(node) {
    switch (node.k) {
      case 'num': f64c(node.v); return 'num'
      case 'bool': f64c(node.v ? 1 : 0); return 'bool'
      case 'raw': node.f64(); return 'num'
      case 'id': {
        const v = readable(node.name)
        lget(v.idx)
        return v.ty
      }
      case 'member': {
        if (node.prop !== 'length') unsupported('member ' + node.prop)
        const array = typedArray(node.obj, 'member length')
        spec.lengths.add(array)
        lget(array.len); e(0xb8)
        return 'num'
      }
      case 'index': emitLoad(node); return 'num'
      case 'unary': {
        if (node.op === '+') { emitF64(node.arg); return 'num' }
        if (node.op === '-') { emitF64(node.arg); e(0x9a); return 'num' }
        if (node.op === '!') { emitTruthy(node); e(0xb8); return 'bool' }
        emitI32(node); e(0xb7)
        return 'num'
      }
      case 'bin': {
        const op = node.op
        if (op === '&&' || op === '||') {
          const lhsLoc = alloc(F64)
          const ty = emitF64(node.left)
          ltee(lhsLoc); e(0x99); f64c(0); e(0x64)
          if (op === '||') e(0x45)
          e(0x04, F64)
          const before = state()
          if (emitF64(node.right) !== ty) unsupported(op + ' of several types')
          goTo(before)
          e(0x05)
          lget(lhsLoc)
          e(0x0b)
          return ty
        }
        if (BITWISE_OPS.has(op)) { emitI32(node); e(op === '>>>' ? 0xb8 : 0xb7); return 'num' }
        if (Object.hasOwn(COMPARE_OPS, op)) { emitTruthy(node); e(0xb8); return 'bool' }
        emitF64(node.left)
        emitF64(node.right)
        if (op === '+') e(0xa0)
        else if (op === '-') e(0xa1)
        else if (op === '*') e(0xa2)
        else if (op === '/') e(0xa3)
        else if (op === '%') {
          // Of two int32, the second not 0: rem_s, with the sign of the first (-4 % 2 is -0); else fmod
          lset(tmpF64B); ltee(tmpF64A); e(0xfc, 0x02); ltee(tmpI32A); e(0xb7); lget(tmpF64A); e(0x61)
          lget(tmpF64B); e(0xfc, 0x02); ltee(tmpI32B); e(0xb7); lget(tmpF64B); e(0x61, 0x71)
          lget(tmpI32B); i32c(0); e(0x47, 0x71)
          e(0x04, F64)
          lget(tmpI32A); lget(tmpI32B); e(0x6f, 0xb7); lget(tmpF64A); e(0xa6)
          e(0x05)
          lget(tmpF64A); lget(tmpF64B); callF(imp.fmod)
          e(0x0b)
        } else unsupported('binop ' + op)
        return 'num'
      }
      case 'ternary': {
        emitTruthy(node.test)
        e(0x04, F64)
        const before = state()
        const ty = emitF64(node.cons)
        const after = state()
        goTo(before)
        e(0x05)
        if (emitF64(node.alt) !== ty) unsupported('?: of several types')
        join(after, state())
        e(0x0b)
        return ty
      }
      case 'assign': return emitAssign(node)
      case 'update': {
        if (node.arg.k !== 'id') unsupported('non-id update')
        const { idx, ty } = readable(node.arg.name)
        if (ty !== 'num') unsupported('update of a boolean')
        writable(node.arg.name, 'num')
        lget(idx)
        if (!node.prefix) lget(idx)
        f64c(node.op === '++' ? 1 : -1); e(0xa0)
        if (node.prefix) ltee(idx); else lset(idx)
        return 'num'
      }
      case 'seq': { emitDrop(node.left); return emitF64(node.right) }
      case 'call': {
        if (node.callee.k === 'member') {
          mathFn(node.callee, node.args.length)
          const fn = node.callee.prop
          if (isI32(node)) { emitI32(node); e(0xb7); return 'num' }
          for (const arg of node.args) emitF64(arg)
          e({ sqrt: 0x9f, abs: 0x99, floor: 0x9c, ceil: 0x9b, trunc: 0x9d, min: 0xa4, max: 0xa5 }[fn])
          return 'num'
        }
        emitCall(node).valueUsed = true
        return spec.given
      }
      default:
        return unsupported('expr ' + node.k)
    }
  }

  /** A call of another kernel: leaves an f64, which is its result if that has the type in `spec.given`. */
  function emitCall(node) {
    if (node.callee.k !== 'id' || lookup(node.callee.name) || !fnByName.has(node.callee.name)) unsupported('call')
    const target = fnByName.get(node.callee.name)
    if (node.args.length !== target.paramTypes.length) unsupported('arity mismatch')
    for (let i = 0; i < target.paramTypes.length; i++) {
      const pt = target.paramTypes[i], arg = node.args[i]
      if (isTypedArray(pt)) {
        const array = typedArray(arg, 'TypedArray arg')
        if (array.ty !== pt) unsupported('TypedArray arg')
        lget(array.idx); lget(array.len)
      } else if (emitF64(arg) !== 'num') unsupported('boolean arg')
    }
    spec.calls.add(target)
    callF(target.kernelIdx)
    event(false)
    gget(globals.deopt)
    e(0x04, VOID)
    f64c(0); e(0x0f, 0x0b)
    return target
  }

  /** Leaves the value, unless it is `dropped`. */
  function emitAssign(node, dropped = false) {
    const { op, left, right } = node
    const compoundOp = op === '=' ? null : op.slice(0, -1)
    if (left.k === 'id') {
      const ty = emitF64(compoundOp ? { k: 'bin', op: compoundOp, left, right } : right)
      const v = writable(left.name, ty)
      if (dropped) lset(v.idx); else ltee(v.idx)
      return ty
    }
    if (left.k !== 'index') unsupported('assign target')
    const array = typedArray(left.obj, 'index assign')
    const idxLoc = alloc(I32), inside = alloc(I32)
    const isF64 = emitIndex(array, left.idx)
    if (compoundOp) ifDeopt()
    else {
      e(0x45); ltee(inside)
      // A store outside the array does nothing, but to a[NaN] and a[Infinity]: those become properties
      if (isF64) { e(0x45, 0x04, VOID); lget(tmpF64A); lget(tmpF64A); e(0xa1); f64c(0); e(0x62); ifDeopt(); e(0x0b) }
      else e(0x1a)
    }
    lget(tmpI32B); lset(idxLoc)
    const old = { k: 'raw', f64: () => emitElement(array, idxLoc), i32: isInt32Array(array.ty) ? () => emitElement(array, idxLoc, true) : null }
    const value = compoundOp ? { k: 'bin', op: compoundOp, left: old, right } : right

    const toInt = isInt32Array(array.ty)
    const direct = dropped && toInt && isI32(value)
    const valLoc = alloc(direct ? I32 : F64)
    const ty = direct ? (emitI32(value), 'num') : emitF64(value)
    lset(valLoc)
    if (!compoundOp) { lget(inside); e(0x04, VOID) }
    const shift = array.ty === TY_U8 ? 0 : array.ty === TY_F64A ? 3 : 2
    const address = () => { lget(array.idx); lget(idxLoc); if (shift) { i32c(shift); e(0x74) } e(0x6a) }
    const log = spec.pass.logs?.[events.filter(ev => ev.store).length] ?? true
    event(true)
    if (log) {
      spec.undoes = true
      lget(array.logged); e(0x45, 0x04, VOID)
      address(); i32c(1 << shift); lget(array.idx); lget(array.len); if (shift) { i32c(shift); e(0x74) }
      callF(imp.undo); ltee(array.logged)
      i32c(0); e(0x48, 0x04, VOID); deoptRet(1); e(0x0b)
      e(0x0b)
    }
    address()
    lget(valLoc)
    if (toInt) {
      if (!direct) f64ToI32()
      if (shift) e(0x36, 0x02, 0x00); else e(0x3a, 0x00, 0x00)
    } else {
      // The one NaN there is in JavaScript, whichever the engine's arithmetic gave
      if (!(value.k === 'num' && value.v === value.v)) { f64c(NaN); lget(valLoc); lget(valLoc); e(0x61, 0x1b) }
      if (shift === 2) e(0xb6, 0x38, 0x02, 0x00); else e(0x39, 0x03, 0x00)
    }
    if (!compoundOp) e(0x0b)
    if (!dropped) lget(valLoc)
    return ty
  }

  /** Leaves whether the value is truthy as an i32, 0 or 1. */
  function emitTruthy(node) {
    if (node.k === 'bool' || node.k === 'num') { i32c(node.v ? 1 : 0); return }
    if (node.k === 'bin' && Object.hasOwn(COMPARE_OPS, node.op)) {
      const a = emitF64(node.left), b = emitF64(node.right)
      if (a !== b && node.op.length === 3) unsupported(node.op + ' of several types')
      e(COMPARE_OPS[node.op])
      return
    }
    if (node.k === 'bin' && (node.op === '&&' || node.op === '||')) {
      emitTruthy(node.left)
      e(0x04, I32)
      const before = state()
      if (node.op === '||') { i32c(1); e(0x05) }
      emitTruthy(node.right)
      if (node.op === '&&') { e(0x05); i32c(0) }
      goTo(before)
      e(0x0b)
      return
    }
    if (node.k === 'unary' && node.op === '!') { emitTruthy(node.arg); e(0x45); return }
    if (isI32(node)) { emitI32(node); i32c(0); e(0x47); return }
    emitF64(node); e(0x99); f64c(0); e(0x64) // |x| > 0: not for 0, -0 and NaN
  }

  /** Runs an expression whose value nobody asks for. */
  function emitDrop(node) {
    if (node.k === 'assign') { const ty = emitAssign(node, true); return ty }
    if (node.k === 'update') { emitF64({ ...node, prefix: true }); e(0x1a); return null }
    if (node.k === 'seq') { emitDrop(node.left); emitDrop(node.right); return null }
    if (node.k === 'bin' && (node.op === '&&' || node.op === '||')) {
      emitTruthy(node.left)
      if (node.op === '||') e(0x45)
      e(0x04, VOID)
      const before = state()
      emitDrop(node.right)
      goTo(before)
      e(0x0b)
      return null
    }
    if (node.k === 'ternary') {
      emitTruthy(node.test)
      e(0x04, VOID)
      const before = state()
      emitDrop(node.cons)
      const after = state()
      goTo(before)
      e(0x05)
      emitDrop(node.alt)
      join(after, state())
      e(0x0b)
      return null
    }
    if (node.k === 'call' && node.callee.k === 'id') emitCall(node)
    else emitF64(node)
    e(0x1a)
    return null
  }

  const isTrue = test => !test || (test.k === 'bool' && test.v) || (test.k === 'num' && Math.abs(test.v) > 0)
  const setKind = kind => {
    spec.kinds.add(kind)
    if (spec.pass.mixed) { i32c({ num: 0, bool: 1, undef: 2 }[kind]); gset(globals.ret) }
  }

  function emitStmt(stmt) {
    switch (stmt.k) {
      case 'empty': return
      case 'block': inScope(stmt.body, () => { for (const s of stmt.body) emitStmt(s) }); return
      case 'decl': {
        for (const d of stmt.decls) {
          if (!d.init) {
            if (stmt.kind === 'var') continue
            const v = lookup(d.name)
            v.declared = true
            assigned.delete(v)
            continue
          }
          const ty = emitF64(d.init)
          const v = lookup(d.name)
          v.declared = true
          if (v.kind === 'const') { v.ty = ty; assigned.add(v) } else writable(d.name, ty)
          lset(v.idx)
        }
        return
      }
      case 'expr': emitDrop(stmt.expr); return
      case 'return': {
        if (stmt.value) setKind(emitF64(stmt.value))
        else { setKind('undef'); f64c(0) }
        leave()
        dead = true
        return
      }
      case 'if': {
        emitTruthy(stmt.test)
        e(0x04, VOID); blockDepth++
        const before = state()
        emitStmt(stmt.thenBranch)
        const after = state()
        goTo(before)
        if (stmt.elseBranch) { e(0x05); emitStmt(stmt.elseBranch) }
        join(after, state())
        blockDepth--; e(0x0b)
        return
      }
      case 'while': {
        e(0x02, VOID); blockDepth++; const brk = blockDepth
        e(0x03, VOID); blockDepth++; const top = blockDepth
        loops.push(++loopCount)
        const loop = { brk, cont: top, broken: false, continued: false }
        loopStack.push(loop)
        emitTruthy(stmt.test); e(0x45, 0x0d, ...uleb(blockDepth - brk))
        const before = state()
        emitStmt(stmt.body)
        e(0x0c, ...uleb(blockDepth - top))
        goTo(before)
        dead ||= isTrue(stmt.test) && !loop.broken
        loops.pop()
        loopStack.pop(); blockDepth -= 2; e(0x0b, 0x0b)
        return
      }
      case 'do': {
        e(0x02, VOID); blockDepth++; const brk = blockDepth
        e(0x03, VOID); blockDepth++; const top = blockDepth
        loops.push(++loopCount)
        e(0x02, VOID); blockDepth++; const cont = blockDepth
        const loop = { brk, cont, broken: false, continued: false }
        loopStack.push(loop)
        const before = state()
        emitStmt(stmt.body)
        if (loop.continued || dead) goTo(before)
        loopStack.pop(); blockDepth--; e(0x0b)
        emitTruthy(stmt.test); e(0x0d, ...uleb(blockDepth - top))
        if (loop.broken) goTo(before)
        loops.pop()
        blockDepth -= 2; e(0x0b, 0x0b)
        return
      }
      case 'for': {
        inScope(stmt.init?.k === 'decl' ? [stmt.init] : [], () => {
          if (stmt.init?.k === 'decl') emitStmt(stmt.init); else if (stmt.init) emitDrop(stmt.init.expr)
          e(0x02, VOID); blockDepth++; const brk = blockDepth
          e(0x03, VOID); blockDepth++; const top = blockDepth
          loops.push(++loopCount)
          if (stmt.test) { emitTruthy(stmt.test); e(0x45, 0x0d, ...uleb(blockDepth - brk)) }
          e(0x02, VOID); blockDepth++; const cont = blockDepth
          const loop = { brk, cont, broken: false, continued: false }
          loopStack.push(loop)
          const before = state()
          emitStmt(stmt.body)
          if (loop.continued || dead) goTo(before)
          loopStack.pop(); blockDepth--; e(0x0b)
          if (stmt.update) emitDrop(stmt.update)
          e(0x0c, ...uleb(blockDepth - top))
          goTo(before)
          dead ||= isTrue(stmt.test) && !loop.broken
          loops.pop()
          blockDepth -= 2; e(0x0b, 0x0b)
        })
        return
      }
      case 'break': case 'continue': {
        if (!loopStack.length) unsupported(stmt.k + ' outside loop')
        const loop = loopStack[loopStack.length - 1]
        if (stmt.k === 'break') loop.broken = true; else loop.continued = true
        e(0x0c, ...uleb(blockDepth - (stmt.k === 'break' ? loop.brk : loop.cont)))
        dead = true
        return
      }
      default:
        unsupported('stmt ' + stmt.k)
    }
  }

  for (const name of varNames(ast.body)) declare(name, 'var')
  declareLexical(ast.body)
  for (const s of ast.body) emitStmt(s)
  if (!dead) setKind('undef')
  f64c(0)
  leave()
  m.defineFunc(kernelIdx, extraLocals, code)
  // Of each store: whether the kernel may give up after it
  spec.logs = events.flatMap((ev, i) => (!ev.store ? [] : [
    spec.called || events.some((later, j) => !later.store && (j > i || later.loops.some(l => ev.loops.includes(l)))),
  ]))
}

function hasInternalCalls(node, fnByName) {
  if (!node || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some(x => hasInternalCalls(x, fnByName))
  if (node.k === 'call' && node.callee?.k === 'id' && fnByName.has(node.callee.name)) return true
  for (const v of Object.values(node)) {
    if (v && typeof v === 'object' && hasInternalCalls(v, fnByName)) return true
  }
  return false
}

// Entry signature: (ctx: 0, func_ptr: 1, this_ptr: 2, argc: 3, argv: 4, ret_out: 5) -> void
// Uses shadow stack (__stack_pointer) for re-entrant scratch slots. Where the kernel cannot be used or
// gave up, *ret_out is JS_UNINITIALIZED with the reason in its low half, and the caller interprets the call.
function emitTier1Entry(m, spec, imp, globals, { guardSelf, undoes }) {
  const { paramTypes, retTy, kernelIdx, entryIdx } = spec
  const code = []
  const extra = []
  const alloc = wt => { const idx = 6 + extra.length; extra.push(wt); return idx }
  const e = (...bs) => { for (const b of bs) code.push(b) }
  const lget = i => e(0x20, ...uleb(i))
  const lset = i => e(0x21, ...uleb(i))
  const ltee = i => e(0x22, ...uleb(i))
  const gget = i => e(0x23, ...uleb(i))
  const gset = i => e(0x24, ...uleb(i))
  const i32c = v => e(0x41, ...sleb(v))
  const callF = f => e(0x10, ...uleb(f))

  const spBase = alloc(I32)
  const spSaved = alloc(I32)
  // Allocate 16 bytes on Wasm shadow stack (re-entrant)
  gget(globals.sp); ltee(spSaved); i32c(16); e(0x6b); ltee(spBase); gset(globals.sp)

  const restoreSP = () => { lget(spSaved); gset(globals.sp) }
  const bail = () => {
    restoreSP()
    lget(5); e(0x42, ...sleb64(1, JS_UNINIT_HI), 0x37, 0x03, 0x00, 0x0f)
  }
  const unless = () => { e(0x45, 0x04, VOID); bail(); e(0x0b) }

  lget(3); i32c(paramTypes.length); e(0x4e); unless()

  const argLocs = []
  for (let i = 0; i < paramTypes.length; i++) {
    const pt = paramTypes[i]
    if (isTypedArray(pt)) {
      const ptrLoc = alloc(I32), lenLoc = alloc(I32)
      const readsLength = reachable(spec).some(s => s.lengths.size)
      lget(0); lget(4); i32c(i); i32c(TYPED_KINDS[pt] + (readsLength ? 8 : 0))
      lget(spBase)
      lget(spBase); i32c(4); e(0x6a)
      callF(imp.argTyped); unless()
      lget(spBase); e(0x28, 0x02, 0x00); lset(ptrLoc)
      lget(spBase); e(0x28, 0x02, 0x04); lset(lenLoc)
      argLocs.push(ptrLoc, lenLoc)
    } else {
      const vLoc = alloc(F64)
      lget(0); lget(4); i32c(i); lget(spBase)
      callF(imp.argF64); unless()
      lget(spBase); e(0x2b, 0x03, 0x00); lset(vLoc)
      argLocs.push(vLoc)
    }
  }

  const math = reachable(spec).reduce((used, s) => used | s.math, 0)
  if (math) { lget(0); lget(1); i32c(math); callF(imp.math); unless() }
  if (guardSelf) { lget(0); lget(1); callF(imp.namesItself); unless() }

  i32c(0); gset(globals.deopt)
  if (spec.hasCalls) {
    const room = alloc(I32)
    lget(0); lget(1); callF(imp.depthRoom); ltee(room)
    i32c(MAX_TIER1_DEPTH); lget(room); i32c(MAX_TIER1_DEPTH); e(0x48, 0x1b); gset(globals.depth)
  }
  for (const l of argLocs) lget(l)
  callF(kernelIdx)
  const resLoc = alloc(F64)
  lset(resLoc)
  restoreSP()
  if (undoes) { gget(globals.deopt); callF(imp.undoEnd) }

  // It gave up: the reason (1, or 2 for its depth) goes to the caller
  gget(globals.deopt)
  e(0x04, VOID)
  lget(5); gget(globals.deopt); e(0xad, 0x42, ...sleb64(0, JS_UNINIT_HI), 0x84, 0x37, 0x03, 0x00, 0x0f)
  e(0x0b)

  const retNum = () => { lget(0); lget(resLoc); lget(5); callF(imp.retF64) }
  const retBool = () => { lget(0); lget(resLoc); e(0xfc, 0x02); lget(5); callF(imp.retBool) }
  const retUndef = () => { lget(5); callF(imp.retUndef) }
  if (retTy === TY_F64) retNum()
  else if (retTy === TY_BOOL) retBool()
  else if (retTy === 'undefined') retUndef()
  else {
    gget(globals.ret); e(0x45, 0x04, VOID); retNum(); e(0x05)
    gget(globals.ret); i32c(1); e(0x46, 0x04, VOID); retBool(); e(0x05); retUndef(); e(0x0b, 0x0b)
  }

  m.defineFunc(entryIdx, extra, code)
}

// --- Tier 2: General Dynamic QuickJS Bytecode-to-Wasm Compiler --------------

let OPCODE_TABLE = null
let OPCODE_BY_NAME = null
function getOpcodeTable() {
  if (!OPCODE_TABLE) {
    OPCODE_TABLE = native.jitOpcodes()
    OPCODE_BY_NAME = Object.create(null)
    for (let i = 0; i < OPCODE_TABLE.length; i++) {
      OPCODE_BY_NAME[OPCODE_TABLE[i][0]] = i
    }
  }
  return OPCODE_TABLE
}

const SUPPORTED_T2_OPS = new Set([
  'nop', 'push_i32', 'push_i8', 'push_i16', 'push_const', 'push_const8',
  'push_atom_value', 'push_empty_string', 'undefined', 'null', 'push_this',
  'push_false', 'push_true', 'push_minus1', 'push_0', 'push_1', 'push_2',
  'push_3', 'push_4', 'push_5', 'push_6', 'push_7',
  'object', 'array_from',
  'drop', 'nip', 'nip1', 'dup', 'dup1', 'dup2', 'dup3',
  'insert2', 'insert3', 'insert4', 'perm3', 'perm4', 'swap', 'swap2', 'rot3l', 'rot3r',
  'get_loc', 'get_loc8', 'get_loc0', 'get_loc1', 'get_loc2', 'get_loc3', 'get_loc0_loc1',
  'put_loc', 'put_loc8', 'put_loc0', 'put_loc1', 'put_loc2', 'put_loc3',
  'set_loc', 'set_loc8', 'set_loc0', 'set_loc1', 'set_loc2', 'set_loc3',
  'set_loc_uninitialized', 'get_loc_check', 'put_loc_check',
  'get_arg', 'get_arg0', 'get_arg1', 'get_arg2', 'get_arg3',
  'put_arg', 'put_arg0', 'put_arg1', 'put_arg2', 'put_arg3',
  'set_arg', 'set_arg0', 'set_arg1', 'set_arg2', 'set_arg3',
  'get_var_ref', 'get_var_ref0', 'get_var_ref1', 'get_var_ref2', 'get_var_ref3',
  'put_var_ref', 'put_var_ref0', 'put_var_ref1', 'put_var_ref2', 'put_var_ref3',
  'set_var_ref', 'set_var_ref0', 'set_var_ref1', 'set_var_ref2', 'set_var_ref3',
  'get_var', 'get_var_undef', 'put_var', 'put_var_init',
  'make_var_ref', 'get_ref_value', 'put_ref_value',
  'get_field', 'get_field2', 'put_field', 'define_field',
  'get_array_el', 'get_array_el2', 'put_array_el', 'define_array_el', 'get_length',
  'delete',
  'to_object', 'to_propkey', 'to_propkey2',
  'inc_loc', 'dec_loc', 'add_loc',
  'neg', 'plus', 'dec', 'inc', 'post_dec', 'post_inc', 'not', 'lnot', 'typeof',
  'add', 'sub', 'mul', 'div', 'mod', 'pow', 'shl', 'sar', 'shr', 'and', 'xor', 'or',
  'lt', 'lte', 'gt', 'gte', 'eq', 'neq', 'strict_eq', 'strict_neq', 'in', 'instanceof',
  'is_undefined', 'is_null', 'is_undefined_or_null', 'typeof_is_undefined', 'typeof_is_function',
  'call', 'call0', 'call1', 'call2', 'call3', 'tail_call', 'call_method', 'tail_call_method', 'call_constructor',
  'goto', 'goto8', 'goto16', 'if_false', 'if_false8', 'if_true', 'if_true8',
  'return', 'return_undef', 'throw',
])

/** Those that always go to a helper which can throw or run other code; the rest says so where it does. */
const SETS_PC = new Set([
  'push_this', 'object', 'array_from', 'get_var', 'get_var_undef', 'put_var', 'put_var_init',
  'make_var_ref', 'get_ref_value', 'put_ref_value',
  'get_field', 'get_field2', 'put_field', 'define_field', 'get_array_el', 'get_array_el2', 'put_array_el', 'define_array_el', 'get_length',
  'delete',
  'to_object', 'to_propkey', 'to_propkey2', 'neg', 'plus', 'dec', 'inc', 'not', 'typeof', 'div', 'mod', 'pow',
  'in', 'instanceof',
  'call', 'call0', 'call1', 'call2', 'call3', 'tail_call', 'call_method', 'tail_call_method', 'call_constructor', 'throw',
])

function decodeQuickJsBytecode(buf) {
  const tab = getOpcodeTable()
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const insns = []
  const byOff = new Map()
  let pc = 0
  while (pc < buf.length) {
    const op = buf[pc]
    const meta = tab[op]
    if (!meta) throw new Error('JS_JIT_BC: unknown opcode ' + op)
    const [name, size] = meta
    if (!SUPPORTED_T2_OPS.has(name)) throw new Error('JS_JIT_BC: unsupported ' + name)
    let operand = 0
    if (size === 2) {
      operand = (name === 'push_i8' || name === 'goto8' || name === 'if_false8' || name === 'if_true8')
        ? dv.getInt8(pc + 1) : dv.getUint8(pc + 1)
    } else if (size === 3) {
      operand = (name === 'push_i16' || name === 'goto16')
        ? dv.getInt16(pc + 1, true) : dv.getUint16(pc + 1, true)
    } else if (size === 5) {
      operand = (name === 'push_i32' || name === 'goto' || name === 'if_false' || name === 'if_true')
        ? dv.getInt32(pc + 1, true) : dv.getUint32(pc + 1, true)
    }
    let target = -1
    if (name === 'goto' || name === 'goto8' || name === 'goto16' ||
        name === 'if_false' || name === 'if_false8' || name === 'if_true' || name === 'if_true8') {
      target = (pc + 1) + operand
    }
    const ins = { pc, nextPc: pc + size, op, name, operand, target }
    byOff.set(pc, insns.length)
    insns.push(ins)
    pc += size
  }
  return { insns, byOff }
}

function stackEffect(ins) {
  const n = ins.name
  if (n === 'call' || n === 'tail_call') return { pop: 1 + ins.operand, push: n === 'tail_call' ? 0 : 1 }
  if (n === 'call0') return { pop: 1, push: 1 }
  if (n === 'call1') return { pop: 2, push: 1 }
  if (n === 'call2') return { pop: 3, push: 1 }
  if (n === 'call3') return { pop: 4, push: 1 }
  if (n === 'call_method' || n === 'tail_call_method') return { pop: 2 + ins.operand, push: n === 'tail_call_method' ? 0 : 1 }
  if (n === 'call_constructor') return { pop: 2 + ins.operand, push: 1 }
  if (n === 'array_from') return { pop: ins.operand, push: 1 }
  switch (n) {
    case 'nop': case 'inc_loc': case 'dec_loc': case 'set_loc_uninitialized':
    case 'goto': case 'goto8': case 'goto16': case 'return_undef':
      return { pop: 0, push: 0 }
    case 'push_i32': case 'push_i8': case 'push_i16': case 'push_const': case 'push_const8':
    case 'push_atom_value': case 'push_empty_string': case 'undefined': case 'null':
    case 'push_this': case 'push_false': case 'push_true': case 'object':
    case 'push_minus1': case 'push_0': case 'push_1': case 'push_2': case 'push_3':
    case 'push_4': case 'push_5': case 'push_6': case 'push_7':
    case 'get_loc': case 'get_loc8': case 'get_loc0': case 'get_loc1': case 'get_loc2': case 'get_loc3':
    case 'get_loc_check':
    case 'get_arg': case 'get_arg0': case 'get_arg1': case 'get_arg2': case 'get_arg3':
    case 'get_var_ref': case 'get_var_ref0': case 'get_var_ref1': case 'get_var_ref2': case 'get_var_ref3':
    case 'get_var': case 'get_var_undef':
      return { pop: 0, push: 1 }
    case 'get_loc0_loc1': case 'make_var_ref':
      return { pop: 0, push: 2 }
    case 'drop': case 'put_loc': case 'put_loc8': case 'put_loc0': case 'put_loc1': case 'put_loc2': case 'put_loc3':
    case 'put_loc_check':
    case 'put_arg': case 'put_arg0': case 'put_arg1': case 'put_arg2': case 'put_arg3':
    case 'put_var_ref': case 'put_var_ref0': case 'put_var_ref1': case 'put_var_ref2': case 'put_var_ref3':
    case 'put_var': case 'put_var_init': case 'add_loc':
    case 'if_false': case 'if_false8': case 'if_true': case 'if_true8':
    case 'return': case 'throw':
      return { pop: 1, push: 0 }
    case 'set_loc': case 'set_loc8': case 'set_loc0': case 'set_loc1': case 'set_loc2': case 'set_loc3':
    case 'set_arg': case 'set_arg0': case 'set_arg1': case 'set_arg2': case 'set_arg3':
    case 'set_var_ref': case 'set_var_ref0': case 'set_var_ref1': case 'set_var_ref2': case 'set_var_ref3':
    case 'get_field': case 'get_length': case 'to_object': case 'to_propkey':
    case 'neg': case 'plus': case 'dec': case 'inc': case 'not': case 'lnot': case 'typeof':
    case 'is_undefined': case 'is_null': case 'is_undefined_or_null':
    case 'typeof_is_undefined': case 'typeof_is_function':
      return { pop: 1, push: 1 }
    case 'dup': case 'get_field2': case 'post_inc': case 'post_dec':
      return { pop: 1, push: 2 }
    case 'nip': case 'get_array_el': case 'define_field': case 'delete':
    case 'add': case 'sub': case 'mul': case 'div': case 'mod': case 'pow':
    case 'shl': case 'sar': case 'shr': case 'and': case 'xor': case 'or':
    case 'lt': case 'lte': case 'gt': case 'gte': case 'eq': case 'neq':
    case 'strict_eq': case 'strict_neq': case 'in': case 'instanceof':
      return { pop: 2, push: 1 }
    case 'put_field':
      return { pop: 2, push: 0 }
    case 'swap': case 'get_array_el2': case 'to_propkey2':
      return { pop: 2, push: 2 }
    case 'dup1': case 'insert2': case 'get_ref_value':
      return { pop: 2, push: 3 }
    case 'dup2':
      return { pop: 2, push: 4 }
    case 'nip1': case 'define_array_el':
      return { pop: 3, push: 2 }
    case 'put_array_el': case 'put_ref_value':
      return { pop: 3, push: 0 }
    case 'perm3': case 'rot3l': case 'rot3r':
      return { pop: 3, push: 3 }
    case 'insert3':
      return { pop: 3, push: 4 }
    case 'dup3':
      return { pop: 3, push: 6 }
    case 'perm4': case 'swap2':
      return { pop: 4, push: 4 }
    case 'insert4':
      return { pop: 4, push: 5 }
    default:
      throw new Error('JS_JIT_BC: unhandled stack effect ' + n)
  }
}

function compileBytecodeToWasm(info) {
  const buf = new Uint8Array(info.bytecode)
  const { insns, byOff } = decodeQuickJsBytecode(buf)
  if (!insns.length) throw new Error('JS_JIT_BC: empty')

  // Identify basic block leaders
  const leaders = new Set([0])
  for (let i = 0; i < insns.length; i++) {
    const ins = insns[i]
    if (ins.target >= 0) {
      const ti = byOff.get(ins.target)
      if (ti === undefined) throw new Error('JS_JIT_BC: invalid jump target')
      leaders.add(ti)
      if (i + 1 < insns.length) leaders.add(i + 1)
    } else if (ins.name === 'return' || ins.name === 'return_undef' || ins.name === 'throw' ||
               ins.name === 'tail_call' || ins.name === 'tail_call_method') {
      if (i + 1 < insns.length) leaders.add(i + 1)
    }
  }
  const sortedLeaders = [...leaders].sort((a, b) => a - b)
  const blockOfInsn = new Map()
  const blocks = []
  for (let bi = 0; bi < sortedLeaders.length; bi++) {
    const start = sortedLeaders[bi]
    const end = bi + 1 < sortedLeaders.length ? sortedLeaders[bi + 1] : insns.length
    blocks.push({ id: bi, start, end })
    blockOfInsn.set(start, bi)
  }
  if (blocks.length > 96) throw new Error('JS_JIT_BC: too many basic blocks')

  // Compute exact stack depth at every instruction via BFS
  const spAt = new Int32Array(insns.length).fill(-1)
  spAt[0] = 0
  const work = [0]
  let maxSp = info.stackSize || 0
  while (work.length) {
    const idx = work.pop()
    const ins = insns[idx]
    const sp = spAt[idx]
    const eff = stackEffect(ins)
    if (sp < eff.pop) throw new Error('JS_JIT_BC: stack underflow')
    const nextSp = sp - eff.pop + eff.push
    if (nextSp > maxSp) maxSp = nextSp
    const isUncond = ins.name === 'goto' || ins.name === 'goto8' || ins.name === 'goto16'
    const isTerm = ins.name === 'return' || ins.name === 'return_undef' || ins.name === 'throw' ||
                   ins.name === 'tail_call' || ins.name === 'tail_call_method'
    if (ins.target >= 0) {
      const ti = byOff.get(ins.target)
      if (spAt[ti] === -1) { spAt[ti] = nextSp; work.push(ti) }
      else if (spAt[ti] !== nextSp) throw new Error('JS_JIT_BC: inconsistent stack depth')
    }
    if (!isUncond && !isTerm && idx + 1 < insns.length) {
      if (spAt[idx + 1] === -1) { spAt[idx + 1] = nextSp; work.push(idx + 1) }
      else if (spAt[idx + 1] !== nextSp) throw new Error('JS_JIT_BC: inconsistent fallthrough depth')
    }
  }

  // Keep local count × block count well within WASM_COMPILE_BUDGET
  const totalSlots = info.argCount + info.varCount + maxSp + 12
  if (totalSlots * (blocks.length + 4) > 24000) throw new Error('JS_JIT_BC: compile budget')

  const m = new WasmSideBuilder()
  m.importMemory()
  m.importTable()
  m.importGlobal('env', '__memory_base', I32, false)
  m.importGlobal('env', '__table_base', I32, false)

  const imp = {
    add: m.importFunc('env', 'jit_js_add', [I32, I64, I64], [I64]),
    arith: m.importFunc('env', 'jit_js_arith', [I32, I64, I64, I32], [I64]),
    logic: m.importFunc('env', 'jit_js_logic', [I32, I64, I64, I32], [I64]),
    rel: m.importFunc('env', 'jit_js_rel', [I32, I64, I64, I32], [I64]),
    eq: m.importFunc('env', 'jit_js_eq', [I32, I64, I64, I32], [I64]),
    strictEq: m.importFunc('env', 'jit_js_strict_eq', [I32, I64, I64, I32], [I64]),
    unary: m.importFunc('env', 'jit_js_unary', [I32, I64, I32], [I64]),
    opIn: m.importFunc('env', 'jit_js_in', [I32, I64, I64], [I64]),
    opInstanceof: m.importFunc('env', 'jit_js_instanceof', [I32, I64, I64], [I64]),
    toBool: m.importFunc('env', 'jit_js_to_bool', [I32, I64], [I32]),
    getProp: m.importFunc('env', 'jit_js_get_prop_atom', [I32, I64, I32, I32], [I64]),
    setProp: m.importFunc('env', 'jit_js_set_prop_atom', [I32, I64, I64, I32, I32], [I32]),
    defProp: m.importFunc('env', 'jit_js_define_prop_atom', [I32, I64, I64, I32], [I32]),
    getElem: m.importFunc('env', 'jit_js_get_elem', [I32, I64, I64, I32], [I64]),
    setElem: m.importFunc('env', 'jit_js_set_elem', [I32, I64, I64, I64, I32], [I32]),
    defArrEl: m.importFunc('env', 'jit_js_define_array_el', [I32, I64, I64, I64], [I32]),
    getLen: m.importFunc('env', 'jit_js_get_length', [I32, I64], [I64]),
    opDelete: m.importFunc('env', 'jit_js_delete', [I32, I64, I64], [I64]),
    call: m.importFunc('env', 'jit_js_call', [I32, I64, I64, I32, I32], [I64]),
    callCtor: m.importFunc('env', 'jit_js_call_ctor', [I32, I64, I64, I32, I32], [I64]),
    newObj: m.importFunc('env', 'jit_js_new_obj', [I32], [I64]),
    newArr: m.importFunc('env', 'jit_js_new_arr', [I32, I32, I32], [I64]),
    dup: m.importFunc('env', 'jit_js_dup', [I32, I64], [I64]),
    free: m.importFunc('env', 'jit_js_free', [I32, I64], []),
    cpool: m.importFunc('env', 'jit_js_get_cpool', [I32, I64, I32], [I64]),
    getGlobal: m.importFunc('env', 'jit_js_get_global_atom', [I32, I32, I32], [I64]),
    setGlobal: m.importFunc('env', 'jit_js_set_global_atom', [I32, I32, I64, I32], [I32]),
    makeVarRef: m.importFunc('env', 'jit_js_make_var_ref', [I32, I32, I32], [I32]),
    getRefVal: m.importFunc('env', 'jit_js_get_ref_value', [I32, I64, I64], [I64]),
    putRefVal: m.importFunc('env', 'jit_js_put_ref_value', [I32, I64, I64, I64, I32], [I32]),
    getVarRef: m.importFunc('env', 'jit_js_get_var_ref', [I32, I64, I32], [I64]),
    setVarRef: m.importFunc('env', 'jit_js_set_var_ref', [I32, I64, I32, I64], []),
    pushThis: m.importFunc('env', 'jit_js_push_this', [I32, I64, I32], [I64]),
    emptyStr: m.importFunc('env', 'jit_js_empty_str', [I32], [I64]),
    atomVal: m.importFunc('env', 'jit_js_atom_val', [I32, I32], [I64]),
    throwVal: m.importFunc('env', 'jit_js_throw', [I32, I64], [I64]),
    throwUninit: m.importFunc('env', 'jit_js_throw_uninit', [I32, I64, I32], []),
    throwNoProp: m.importFunc('env', 'jit_js_throw_no_property', [I32], []),
    toNumeric: m.importFunc('env', 'jit_js_to_numeric', [I32, I64], [I64]),
    pollInt: m.importFunc('env', 'jit_js_poll_interrupts', [I32], [I32]),
    toObj: m.importFunc('env', 'jit_js_to_object', [I32, I64], [I64]),
    toPropKey: m.importFunc('env', 'jit_js_to_propkey', [I32, I64], [I64]),
    typeofIs: m.importFunc('env', 'jit_js_typeof_is', [I32, I64, I32], [I32]),
  }

  // Entry signature: (ctx: 0, func_ptr: 1, this_ptr: 2, argc: 3, argv: 4, ret_out: 5) -> void
  const entryIdx = m.reserveFunc([I32, I32, I32, I32, I32, I32], [])
  const code = []
  const extra = []
  const alloc = wt => { const idx = 6 + extra.length; extra.push(wt); return idx }

  const lFunc = alloc(I64)
  const lThis = alloc(I64)
  const lRet = alloc(I64)
  const lTmpA = alloc(I64)
  const lTmpB = alloc(I64)
  const lTmpC = alloc(I64)
  const lPc = alloc(I32)
  const lPoll = alloc(I32)
  const lCode = alloc(I32)
  const lBuf = alloc(I32)
  const lI32A = alloc(I32)
  const lI32B = alloc(I32)

  const argLocs = Array.from({ length: info.argCount }, () => alloc(I64))
  const varLocs = Array.from({ length: info.varCount }, () => alloc(I64))
  const stkLocs = Array.from({ length: maxSp }, () => alloc(I64))

  const e = (...bs) => { for (const b of bs) code.push(b) }
  const lget = i => e(0x20, ...uleb(i))
  const lset = i => e(0x21, ...uleb(i))
  const ltee = i => e(0x22, ...uleb(i))
  const i32c = v => e(0x41, ...sleb(v))
  const i64c = (lo, hi) => e(0x42, ...sleb64(lo, hi))
  const callF = f => e(0x10, ...uleb(f))

  // Inline JSValue helpers:
  const emitUndef = () => i64c(0, JS_UNDEF_HI)
  const emitNull = () => i64c(0, JS_NULL_HI)
  const emitBoolConst = b => i64c(b ? 1 : 0, 1)
  const emitIntConst = v => i64c(v >>> 0, 0)
  const emitExc = () => i64c(0, JS_EXC_HI)

  // Dup a JSValue in `loc`, leaving owned value on Wasm stack (only calls C if tag < 0)
  const emitDupLoc = loc => {
    lget(loc); i64c(32, 0); e(0x87, 0xa7); i32c(0); e(0x48) // (int32)(v >> 32) < 0
    e(0x04, I64)
    lget(0); lget(loc); callF(imp.dup)
    e(0x05)
    lget(loc)
    e(0x0b)
  }

  // Free JSValue currently in `loc` (only calls C if tag < 0)
  const emitFreeLoc = loc => {
    lget(loc); i64c(32, 0); e(0x87, 0xa7); i32c(0); e(0x48)
    e(0x04, VOID)
    lget(0); lget(loc); callF(imp.free)
    e(0x0b)
  }

  // Assign new owned value on Wasm stack into `loc`, freeing previous value in `loc`
  const emitSetOwnedLoc = loc => {
    lset(lTmpC)
    emitFreeLoc(loc)
    lget(lTmpC); lset(loc)
  }

  // Pop stack slot `d` into Wasm stack and clear slot to JS_UNDEFINED (for leak-free exception cleanup)
  const popSlot = d => {
    lget(stkLocs[d])
    emitUndef(); lset(stkLocs[d])
  }

  // The function lies in its JSStackFrame: 12 bytes on is `var_buf`, for the arguments of calls, and 20
  // bytes on `cur_pc`, the start of its bytecode now and where it is (for stack traces) from then on
  lget(1); e(0x28, 0x02, 12); lset(lBuf)
  lget(1); e(0x28, 0x02, 20); lset(lCode)

  // Load func_obj, this_val, init locals/args/stack to JS_UNDEFINED
  lget(1); e(0x29, 0x03, 0x00); lset(lFunc)
  lget(2); e(0x29, 0x03, 0x00); lset(lThis)
  emitUndef(); lset(lRet)

  for (let i = 0; i < info.argCount; i++) {
    i32c(i); lget(3); e(0x48) // i < argc
    e(0x04, VOID)
    lget(4); e(0x29, 0x03, ...uleb(i * 8)); lset(lTmpA)
    emitDupLoc(lTmpA); lset(argLocs[i])
    e(0x05)
    emitUndef(); lset(argLocs[i])
    e(0x0b)
  }
  for (let i = 0; i < info.varCount; i++) { emitUndef(); lset(varLocs[i]) }
  for (let i = 0; i < maxSp; i++) { emitUndef(); lset(stkLocs[i]) }

  // Outer structure:
  // block $exit        (depth from inside block k's body: blocks.length - 1 - k + 1 + 1 = blocks.length - k + 1)
  //   block $exc       (depth from inside block k's body: blocks.length - k)
  //     loop $dispatch (depth from inside block k's body: blocks.length - 1 - k)
  //       block $b_{N-1}
  //         ...
  //           block $b_0
  //             local.get $pc
  //             br_table 0 1 ... N-1
  //           end ;; $b_0 body -> ends with br $dispatch (or br $exit / br $exc)
  //         ...
  //       end ;; $b_{N-1} body
  //     end ;; $dispatch
  //   end ;; $exc -> lRet = JS_EXCEPTION, fallthrough to cleanup
  // end ;; $exit -> free all args/vars/stk, store lRet -> ret_out, return

  const N = blocks.length
  e(0x02, VOID) // $exit
  e(0x02, VOID) // $exc
  e(0x03, VOID) // $dispatch
  for (let bi = 0; bi < N; bi++) e(0x02, VOID)

  lget(lPc)
  e(0x0e, ...uleb(N))
  for (let bi = 0; bi < N; bi++) e(...uleb(bi))
  e(...uleb(0)) // default

  const isStrict = info.isStrict ? 1 : 0

  for (let bi = 0; bi < N; bi++) {
    e(0x0b) // end block $b_bi -> body of block bi starts here
    const blk = blocks[bi]
    // Current relative depths from block bi body:
    //   $dispatch = N - 1 - bi
    //   $exc      = N - bi
    //   $exit     = N + 1 - bi
    const brDispatch = N - 1 - bi
    const brExc = N - bi
    const brExit = N + 1 - bi

    // Helper: branch to $exc if top-of-Wasm-stack JSValue === JS_EXCEPTION (extraDepth for nested if blocks)
    const checkExcVal = (extraDepth = 0) => {
      ltee(lTmpA); i64c(0, JS_EXC_HI); e(0x51)
      e(0x0d, ...uleb(brExc + extraDepth))
      lget(lTmpA)
    }
    const checkExcRc = (extraDepth = 0) => {
      i32c(0); e(0x48) // rc < 0
      e(0x0d, ...uleb(brExc + extraDepth))
    }

    /** Before what can throw or run other code: where the function is. */
    const emitPc = ins => { lget(1); lget(lCode); i32c(ins.nextPc); e(0x6a, 0x36, 0x02, 20) }

    const emitJumpTo = (targetPc, ins, extraDepth = 0) => {
      const targetBi = blockOfInsn.get(byOff.get(targetPc))
      if (targetPc <= ins.pc) {
        // Periodic interrupt poll on backward edges
        lget(lPoll); i32c(1); e(0x6a); ltee(lPoll); i32c(1023); e(0x71, 0x45)
        e(0x04, VOID)
        emitPc(ins); lget(0); callF(imp.pollInt)
        e(0x0d, ...uleb(brExc + extraDepth + 1))
        e(0x0b)
      }
      i32c(targetBi); lset(lPc)
      e(0x0c, ...uleb(brDispatch + extraDepth))
    }

    const emitBoolTest = (valLoc, extraDepth = 0) => {
      // Fast inline truthiness for INT / BOOL / NULL / UNDEFINED (tag <= 3 -> i32 value != 0),
      // else call jit_js_to_bool(ctx, val) (which frees val).
      lget(valLoc); i64c(32, 0); e(0x88, 0xa7); i32c(JS_UNDEF_HI); e(0x4d) // (u32)(v >> 32) <= 3
      e(0x04, I32)
      lget(valLoc); e(0xa7); i32c(0); e(0x47)
      e(0x05)
      lget(0); lget(valLoc); callF(imp.toBool)
      e(0x0b)
      ltee(lI32A); i32c(0); e(0x48) // < 0 means exception
      e(0x0d, ...uleb(brExc + extraDepth))
      lget(lI32A)
    }

    let terminated = false
    for (let ii = blk.start; ii < blk.end; ii++) {
      const ins = insns[ii]
      const sp = spAt[ii]
      if (sp < 0) { terminated = true; break }
      const n = ins.name
      if (SETS_PC.has(n)) emitPc(ins)

      const checkInit = vi => {
        lget(varLocs[vi]); i64c(0, JS_UNINIT_HI); e(0x51)
        e(0x04, VOID)
        emitPc(ins); lget(0); lget(lFunc); i32c(vi); callF(imp.throwUninit)
        e(0x0c, ...uleb(brExc + 1), 0x0b)
      }

      if (n === 'nop') continue
      else if (n === 'push_i32' || n === 'push_i8' || n === 'push_i16') {
        emitIntConst(ins.operand); lset(stkLocs[sp])
      } else if (n === 'push_minus1') { emitIntConst(-1); lset(stkLocs[sp]) }
      else if (n.startsWith('push_') && n.length === 6 && n[5] >= '0' && n[5] <= '7') {
        emitIntConst(Number(n[5])); lset(stkLocs[sp])
      } else if (n === 'undefined') { emitUndef(); lset(stkLocs[sp]) }
      else if (n === 'null') { emitNull(); lset(stkLocs[sp]) }
      else if (n === 'push_false') { emitBoolConst(false); lset(stkLocs[sp]) }
      else if (n === 'push_true') { emitBoolConst(true); lset(stkLocs[sp]) }
      else if (n === 'push_empty_string') {
        lget(0); callF(imp.emptyStr); checkExcVal(); lset(stkLocs[sp])
      } else if (n === 'push_atom_value') {
        lget(0); i32c(ins.operand); callF(imp.atomVal); checkExcVal(); lset(stkLocs[sp])
      } else if (n === 'push_const' || n === 'push_const8') {
        lget(0); lget(lFunc); i32c(ins.operand); callF(imp.cpool); checkExcVal(); lset(stkLocs[sp])
      } else if (n === 'push_this') {
        lget(0); lget(lThis); i32c(isStrict); callF(imp.pushThis); checkExcVal(); lset(stkLocs[sp])
      } else if (n === 'object') {
        lget(0); callF(imp.newObj); checkExcVal(); lset(stkLocs[sp])
      } else if (n === 'array_from') {
        const cnt = ins.operand
        if (cnt > 0) {
          for (let k = 0; k < cnt; k++) {
            lget(lBuf); popSlot(sp - cnt + k); e(0x37, 0x03, ...uleb(k * 8))
          }
          lget(0); i32c(cnt); lget(lBuf); callF(imp.newArr)
        } else {
          lget(0); i32c(0); i32c(0); callF(imp.newArr)
        }
        checkExcVal(); lset(stkLocs[sp - cnt])
      } else if (n === 'drop') {
        emitFreeLoc(stkLocs[sp - 1]); emitUndef(); lset(stkLocs[sp - 1])
      } else if (n === 'nip') {
        emitFreeLoc(stkLocs[sp - 2]); popSlot(sp - 1); lset(stkLocs[sp - 2])
      } else if (n === 'nip1') {
        emitFreeLoc(stkLocs[sp - 3])
        lget(stkLocs[sp - 2]); lset(stkLocs[sp - 3])
        popSlot(sp - 1); lset(stkLocs[sp - 2])
      } else if (n === 'dup') {
        emitDupLoc(stkLocs[sp - 1]); lset(stkLocs[sp])
      } else if (n === 'dup1') {
        // a b -> a a b
        lget(stkLocs[sp - 1]); lset(stkLocs[sp])
        emitDupLoc(stkLocs[sp - 2]); lset(stkLocs[sp - 1])
      } else if (n === 'dup2') {
        emitDupLoc(stkLocs[sp - 2]); lset(stkLocs[sp])
        emitDupLoc(stkLocs[sp - 1]); lset(stkLocs[sp + 1])
      } else if (n === 'dup3') {
        emitDupLoc(stkLocs[sp - 3]); lset(stkLocs[sp])
        emitDupLoc(stkLocs[sp - 2]); lset(stkLocs[sp + 1])
        emitDupLoc(stkLocs[sp - 1]); lset(stkLocs[sp + 2])
      } else if (n === 'insert2') {
        // obj a -> a obj a
        lget(stkLocs[sp - 1]); lset(stkLocs[sp])
        lget(stkLocs[sp - 2]); lset(stkLocs[sp - 1])
        emitDupLoc(stkLocs[sp]); lset(stkLocs[sp - 2])
      } else if (n === 'insert3') {
        // obj prop a -> a obj prop a
        lget(stkLocs[sp - 1]); lset(stkLocs[sp])
        lget(stkLocs[sp - 2]); lset(stkLocs[sp - 1])
        lget(stkLocs[sp - 3]); lset(stkLocs[sp - 2])
        emitDupLoc(stkLocs[sp]); lset(stkLocs[sp - 3])
      } else if (n === 'insert4') {
        lget(stkLocs[sp - 1]); lset(stkLocs[sp])
        lget(stkLocs[sp - 2]); lset(stkLocs[sp - 1])
        lget(stkLocs[sp - 3]); lset(stkLocs[sp - 2])
        lget(stkLocs[sp - 4]); lset(stkLocs[sp - 3])
        emitDupLoc(stkLocs[sp]); lset(stkLocs[sp - 4])
      } else if (n === 'perm3') {
        // obj a b -> a obj b
        lget(stkLocs[sp - 2]); lset(lTmpA)
        lget(stkLocs[sp - 3]); lset(stkLocs[sp - 2])
        lget(lTmpA); lset(stkLocs[sp - 3])
      } else if (n === 'perm4') {
        // obj prop a b -> a obj prop b
        lget(stkLocs[sp - 2]); lset(lTmpA)
        lget(stkLocs[sp - 3]); lset(stkLocs[sp - 2])
        lget(stkLocs[sp - 4]); lset(stkLocs[sp - 3])
        lget(lTmpA); lset(stkLocs[sp - 4])
      } else if (n === 'swap') {
        lget(stkLocs[sp - 2]); lset(lTmpA)
        lget(stkLocs[sp - 1]); lset(stkLocs[sp - 2])
        lget(lTmpA); lset(stkLocs[sp - 1])
      } else if (n === 'swap2') {
        lget(stkLocs[sp - 4]); lset(lTmpA); lget(stkLocs[sp - 3]); lset(lTmpB)
        lget(stkLocs[sp - 2]); lset(stkLocs[sp - 4]); lget(stkLocs[sp - 1]); lset(stkLocs[sp - 3])
        lget(lTmpA); lset(stkLocs[sp - 2]); lget(lTmpB); lset(stkLocs[sp - 1])
      } else if (n === 'rot3l') {
        // x a b -> a b x
        lget(stkLocs[sp - 3]); lset(lTmpA)
        lget(stkLocs[sp - 2]); lset(stkLocs[sp - 3])
        lget(stkLocs[sp - 1]); lset(stkLocs[sp - 2])
        lget(lTmpA); lset(stkLocs[sp - 1])
      } else if (n === 'rot3r') {
        // a b x -> x a b
        lget(stkLocs[sp - 1]); lset(lTmpA)
        lget(stkLocs[sp - 2]); lset(stkLocs[sp - 1])
        lget(stkLocs[sp - 3]); lset(stkLocs[sp - 2])
        lget(lTmpA); lset(stkLocs[sp - 3])
      } else if (n === 'get_loc0_loc1') {
        emitDupLoc(varLocs[0]); lset(stkLocs[sp])
        emitDupLoc(varLocs[1]); lset(stkLocs[sp + 1])
      } else if (n === 'get_loc' || n === 'get_loc8' || n === 'get_loc0' || n === 'get_loc1' || n === 'get_loc2' || n === 'get_loc3' || n === 'get_loc_check') {
        const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
        if (n === 'get_loc_check') checkInit(vi)
        emitDupLoc(varLocs[vi]); lset(stkLocs[sp])
      } else if (n === 'put_loc' || n === 'put_loc8' || n === 'put_loc0' || n === 'put_loc1' || n === 'put_loc2' || n === 'put_loc3' || n === 'put_loc_check') {
        const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
        if (n === 'put_loc_check') checkInit(vi)
        popSlot(sp - 1); emitSetOwnedLoc(varLocs[vi])
      } else if (n === 'set_loc' || n === 'set_loc8' || n === 'set_loc0' || n === 'set_loc1' || n === 'set_loc2' || n === 'set_loc3') {
        const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
        emitDupLoc(stkLocs[sp - 1]); emitSetOwnedLoc(varLocs[vi])
      } else if (n === 'set_loc_uninitialized') {
        emitFreeLoc(varLocs[ins.operand])
        i64c(0, JS_UNINIT_HI); lset(varLocs[ins.operand])
      } else if (n === 'get_arg' || n === 'get_arg0' || n === 'get_arg1' || n === 'get_arg2' || n === 'get_arg3') {
        const ai = n.length === 8 ? Number(n[7]) : ins.operand
        emitDupLoc(argLocs[ai]); lset(stkLocs[sp])
      } else if (n === 'put_arg' || n === 'put_arg0' || n === 'put_arg1' || n === 'put_arg2' || n === 'put_arg3') {
        const ai = n.length === 8 ? Number(n[7]) : ins.operand
        popSlot(sp - 1); emitSetOwnedLoc(argLocs[ai])
      } else if (n === 'set_arg' || n === 'set_arg0' || n === 'set_arg1' || n === 'set_arg2' || n === 'set_arg3') {
        const ai = n.length === 8 ? Number(n[7]) : ins.operand
        emitDupLoc(stkLocs[sp - 1]); emitSetOwnedLoc(argLocs[ai])
      } else if (n === 'get_var_ref' || n === 'get_var_ref0' || n === 'get_var_ref1' || n === 'get_var_ref2' || n === 'get_var_ref3') {
        const ri = n.length === 12 ? Number(n[11]) : ins.operand
        lget(0); lget(lFunc); i32c(ri); callF(imp.getVarRef); lset(stkLocs[sp])
      } else if (n === 'put_var_ref' || n === 'put_var_ref0' || n === 'put_var_ref1' || n === 'put_var_ref2' || n === 'put_var_ref3') {
        const ri = n.length === 12 ? Number(n[11]) : ins.operand
        lget(0); lget(lFunc); i32c(ri); popSlot(sp - 1); callF(imp.setVarRef)
      } else if (n === 'set_var_ref' || n === 'set_var_ref0' || n === 'set_var_ref1' || n === 'set_var_ref2' || n === 'set_var_ref3') {
        const ri = n.length === 12 ? Number(n[11]) : ins.operand
        lget(0); lget(lFunc); i32c(ri); emitDupLoc(stkLocs[sp - 1]); callF(imp.setVarRef)
      } else if (n === 'get_var' || n === 'get_var_undef') {
        lget(0); i32c(ins.operand); i32c(n === 'get_var' ? 1 : 0); callF(imp.getGlobal)
        checkExcVal(); lset(stkLocs[sp])
      } else if (n === 'put_var' || n === 'put_var_init') {
        lget(0); i32c(ins.operand); popSlot(sp - 1); i32c(n === 'put_var_init' ? 1 : 0); callF(imp.setGlobal)
        checkExcRc()
      } else if (n === 'make_var_ref') {
        lget(0); i32c(ins.operand); lget(lBuf); callF(imp.makeVarRef); checkExcRc()
        lget(lBuf); e(0x29, 0x03, 0x00); lset(stkLocs[sp])
        lget(lBuf); e(0x29, 0x03, 0x08); lset(stkLocs[sp + 1])
      } else if (n === 'get_ref_value') {
        lget(0); lget(stkLocs[sp - 2]); lget(stkLocs[sp - 1]); callF(imp.getRefVal)
        checkExcVal(); lset(stkLocs[sp])
      } else if (n === 'put_ref_value') {
        lget(0); popSlot(sp - 3); popSlot(sp - 2); popSlot(sp - 1); i32c(isStrict)
        callF(imp.putRefVal); checkExcRc()
      } else if (n === 'get_field' || n === 'get_field2') {
        const keep = n === 'get_field2' ? 1 : 0
        lget(0); keep ? lget(stkLocs[sp - 1]) : popSlot(sp - 1); i32c(ins.operand); i32c(keep)
        callF(imp.getProp); checkExcVal(); lset(stkLocs[keep ? sp : sp - 1])
      } else if (n === 'put_field') {
        lget(0); popSlot(sp - 2); popSlot(sp - 1); i32c(ins.operand); i32c(isStrict)
        callF(imp.setProp); checkExcRc()
      } else if (n === 'define_field') {
        lget(0); lget(stkLocs[sp - 2]); popSlot(sp - 1); i32c(ins.operand)
        callF(imp.defProp); checkExcRc()
      } else if (n === 'get_array_el' || n === 'get_array_el2') {
        const keep = n === 'get_array_el2' ? 1 : 0
        lget(0); keep ? lget(stkLocs[sp - 2]) : popSlot(sp - 2); popSlot(sp - 1); i32c(keep)
        callF(imp.getElem); checkExcVal(); lset(stkLocs[keep ? sp - 1 : sp - 2])
      } else if (n === 'put_array_el') {
        lget(0); popSlot(sp - 3); popSlot(sp - 2); popSlot(sp - 1); i32c(isStrict)
        callF(imp.setElem); checkExcRc()
      } else if (n === 'define_array_el') {
        lget(0); lget(stkLocs[sp - 3]); lget(stkLocs[sp - 2]); popSlot(sp - 1)
        callF(imp.defArrEl); checkExcRc()
      } else if (n === 'delete') {
        lget(0); popSlot(sp - 2); popSlot(sp - 1); callF(imp.opDelete)
        checkExcVal(); lset(stkLocs[sp - 2])
      } else if (n === 'get_length') {
        lget(0); popSlot(sp - 1); callF(imp.getLen); checkExcVal(); lset(stkLocs[sp - 1])
      } else if (n === 'to_object') {
        lget(0); popSlot(sp - 1); callF(imp.toObj); checkExcVal(); lset(stkLocs[sp - 1])
      } else if (n === 'to_propkey') {
        lget(0); popSlot(sp - 1); callF(imp.toPropKey); checkExcVal(); lset(stkLocs[sp - 1])
      } else if (n === 'to_propkey2') {
        lget(stkLocs[sp - 2]); i64c(32, 0); e(0x88, 0xa7); ltee(lI32A); i32c(JS_UNDEF_HI); e(0x46)
        lget(lI32A); i32c(JS_NULL_HI); e(0x46, 0x72)
        e(0x04, VOID)
        lget(0); callF(imp.throwNoProp)
        e(0x0c, ...uleb(brExc + 1), 0x0b)
        lget(0); popSlot(sp - 1); callF(imp.toPropKey); checkExcVal(); lset(stkLocs[sp - 1])
      } else if (n === 'inc_loc' || n === 'dec_loc') {
        const vi = ins.operand, isInc = n === 'inc_loc'
        // Inline JS_TAG_INT fast path!
        lget(varLocs[vi]); i64c(32, 0); e(0x88, 0x50) // tag == 0 (INT)
        lget(varLocs[vi]); e(0xa7); i32c(isInc ? 2147483647 : -2147483648); e(0x47) // != boundary
        e(0x71)
        e(0x04, VOID)
        lget(varLocs[vi]); e(0xa7); i32c(isInc ? 1 : -1); e(0x6a, 0xad); lset(varLocs[vi])
        e(0x05)
        emitPc(ins); lget(0); emitDupLoc(varLocs[vi]); i32c(OPCODE_BY_NAME[isInc ? 'inc' : 'dec']); callF(imp.unary)
        checkExcVal(1); emitSetOwnedLoc(varLocs[vi])
        e(0x0b)
      } else if (n === 'add_loc') {
        const vi = ins.operand
        popSlot(sp - 1); lset(lTmpB)
        // Inline INT + INT fast path
        lget(varLocs[vi]); lget(lTmpB); e(0x84); i64c(32, 0); e(0x88, 0x50) // both tags == 0
        e(0x04, VOID)
        lget(varLocs[vi]); e(0xa7, 0xac); lget(lTmpB); e(0xa7, 0xac); e(0x7c); ltee(lTmpC)
        // Check fits in int32: i64.extend_i32_s(i32.wrap_i64(r)) == r
        e(0xa7, 0xac); lget(lTmpC); e(0x51)
        e(0x04, VOID)
        lget(lTmpC); e(0xa7, 0xad); lset(varLocs[vi])
        e(0x05)
        lget(0); emitDupLoc(varLocs[vi]); lget(lTmpB); callF(imp.add)
        checkExcVal(2); emitSetOwnedLoc(varLocs[vi])
        e(0x0b)
        e(0x05)
        emitPc(ins); lget(0); emitDupLoc(varLocs[vi]); lget(lTmpB); callF(imp.add)
        checkExcVal(1); emitSetOwnedLoc(varLocs[vi])
        e(0x0b)
      } else if (n === 'add' || n === 'sub' || n === 'mul') {
        popSlot(sp - 1); lset(lTmpB)
        popSlot(sp - 2); lset(lTmpA)
        // Inline INT op INT fast path!
        lget(lTmpA); lget(lTmpB); e(0x84); i64c(32, 0); e(0x88, 0x50)
        e(0x04, I64)
        lget(lTmpA); e(0xa7, 0xac); lget(lTmpB); e(0xa7, 0xac)
        e(n === 'add' ? 0x7c : n === 'sub' ? 0x7d : 0x7e)
        ltee(lTmpC)
        e(0xa7, 0xac); lget(lTmpC); e(0x51)
        if (n === 'mul') {
          // Avoid -0 case: !(r == 0 && (a | b) < 0)
          lget(lTmpC); e(0x50)
          lget(lTmpA); e(0xa7); lget(lTmpB); e(0xa7); e(0x72); i32c(0); e(0x48)
          e(0x71, 0x45, 0x71)
        }
        e(0x04, I64)
        lget(lTmpC); e(0xa7, 0xad)
        e(0x05)
        lget(0); lget(lTmpA); lget(lTmpB)
        if (n === 'add') callF(imp.add)
        else { i32c(ins.op); callF(imp.arith) }
        checkExcVal(2)
        e(0x0b)
        e(0x05)
        emitPc(ins); lget(0); lget(lTmpA); lget(lTmpB)
        if (n === 'add') callF(imp.add)
        else { i32c(ins.op); callF(imp.arith) }
        checkExcVal(1)
        e(0x0b)
        lset(stkLocs[sp - 2])
      } else if (n === 'div' || n === 'mod' || n === 'pow') {
        lget(0); popSlot(sp - 2); popSlot(sp - 1); i32c(ins.op); callF(imp.arith)
        checkExcVal(); lset(stkLocs[sp - 2])
      } else if (n === 'shl' || n === 'sar' || n === 'shr' || n === 'and' || n === 'xor' || n === 'or') {
        popSlot(sp - 1); lset(lTmpB)
        popSlot(sp - 2); lset(lTmpA)
        // Inline INT op INT fast path, but for >>> of a negative one, which need not be an int32
        lget(lTmpA); lget(lTmpB); e(0x84); i64c(32, 0); e(0x88, 0x50)
        if (n === 'shr') { lget(lTmpA); e(0xa7); i32c(-1); e(0x4a, 0x71) }
        e(0x04, I64)
        lget(lTmpA); e(0xa7); lget(lTmpB); e(0xa7, { shl: 0x74, sar: 0x75, shr: 0x76, and: 0x71, xor: 0x73, or: 0x72 }[n], 0xad)
        e(0x05)
        emitPc(ins); lget(0); lget(lTmpA); lget(lTmpB); i32c(ins.op); callF(imp.logic)
        checkExcVal(1)
        e(0x0b)
        lset(stkLocs[sp - 2])
      } else if (n === 'lt' || n === 'lte' || n === 'gt' || n === 'gte' ||
                 n === 'eq' || n === 'neq' || n === 'strict_eq' || n === 'strict_neq') {
        popSlot(sp - 1); lset(lTmpB)
        popSlot(sp - 2); lset(lTmpA)
        const cmpOp = { lt: 0x48, lte: 0x4c, gt: 0x4a, gte: 0x4e, eq: 0x46, neq: 0x47, strict_eq: 0x46, strict_neq: 0x47 }[n]
        lget(lTmpA); lget(lTmpB); e(0x84); i64c(32, 0); e(0x88, 0x50)
        e(0x04, I64)
        lget(lTmpA); e(0xa7); lget(lTmpB); e(0xa7); e(cmpOp, 0xad); i64c(0, 1); e(0x84)
        e(0x05)
        emitPc(ins); lget(0); lget(lTmpA); lget(lTmpB)
        if (n === 'eq' || n === 'neq') { i32c(n === 'neq' ? 1 : 0); callF(imp.eq) }
        else if (n === 'strict_eq' || n === 'strict_neq') { i32c(n === 'strict_neq' ? 1 : 0); callF(imp.strictEq) }
        else { i32c(ins.op); callF(imp.rel) }
        checkExcVal(1)
        e(0x0b)
        lset(stkLocs[sp - 2])
      } else if (n === 'in') {
        lget(0); popSlot(sp - 2); popSlot(sp - 1); callF(imp.opIn); checkExcVal(); lset(stkLocs[sp - 2])
      } else if (n === 'instanceof') {
        lget(0); popSlot(sp - 2); popSlot(sp - 1); callF(imp.opInstanceof); checkExcVal(); lset(stkLocs[sp - 2])
      } else if (n === 'neg' || n === 'plus' || n === 'inc' || n === 'dec' || n === 'not' || n === 'typeof') {
        lget(0); popSlot(sp - 1); i32c(ins.op); callF(imp.unary); checkExcVal(); lset(stkLocs[sp - 1])
      } else if (n === 'post_inc' || n === 'post_dec') {
        const isInc = n === 'post_inc'
        popSlot(sp - 1); lset(lTmpA)
        lget(lTmpA); i64c(32, 0); e(0x88, 0x50)
        lget(lTmpA); e(0xa7); i32c(isInc ? 2147483647 : -2147483648); e(0x47)
        e(0x71)
        e(0x04, VOID)
        lget(lTmpA); lset(stkLocs[sp - 1])
        lget(lTmpA); e(0xa7); i32c(isInc ? 1 : -1); e(0x6a, 0xad); lset(stkLocs[sp])
        e(0x05)
        emitPc(ins); lget(0); lget(lTmpA); callF(imp.toNumeric); checkExcVal(1); lset(stkLocs[sp - 1])
        lget(0); emitDupLoc(stkLocs[sp - 1]); i32c(OPCODE_BY_NAME[isInc ? 'inc' : 'dec']); callF(imp.unary)
        checkExcVal(1); lset(stkLocs[sp])
        e(0x0b)
      } else if (n === 'lnot') {
        popSlot(sp - 1); lset(lTmpA)
        emitBoolTest(lTmpA)
        e(0x45, 0xad); i64c(0, 1); e(0x84); lset(stkLocs[sp - 1])
      } else if (n === 'is_undefined' || n === 'is_null' || n === 'is_undefined_or_null') {
        popSlot(sp - 1); lset(lTmpA)
        lget(lTmpA); i64c(32, 0); e(0x88, 0xa7); ltee(lI32A)
        if (n === 'is_undefined') { i32c(JS_UNDEF_HI); e(0x46) }
        else if (n === 'is_null') { i32c(JS_NULL_HI); e(0x46) }
        else { i32c(JS_UNDEF_HI); e(0x46); lget(lI32A); i32c(JS_NULL_HI); e(0x46, 0x72) }
        lset(lI32B)
        emitFreeLoc(lTmpA)
        lget(lI32B); e(0xad); i64c(0, 1); e(0x84); lset(stkLocs[sp - 1])
      } else if (n === 'typeof_is_undefined' || n === 'typeof_is_function') {
        lget(0); popSlot(sp - 1); i32c(n === 'typeof_is_undefined' ? 0 : 1); callF(imp.typeofIs)
        e(0xad); i64c(0, 1); e(0x84); lset(stkLocs[sp - 1])
      } else if (n === 'call' || n === 'call0' || n === 'call1' || n === 'call2' || n === 'call3' ||
                 n === 'tail_call' || n === 'call_method' || n === 'tail_call_method') {
        const isMethod = n === 'call_method' || n === 'tail_call_method'
        const isTail = n === 'tail_call' || n === 'tail_call_method'
        const argc = n.startsWith('call') && n.length === 5 ? Number(n[4]) : ins.operand
        const base = sp - argc - (isMethod ? 2 : 1)
        if (argc > 0) {
          for (let k = 0; k < argc; k++) {
            lget(lBuf); popSlot(sp - argc + k); e(0x37, 0x03, ...uleb(k * 8))
          }
          lget(0)
          popSlot(isMethod ? base + 1 : base) // func
          if (isMethod) popSlot(base); else emitUndef() // this
          i32c(argc); lget(lBuf)
          callF(imp.call)
        } else {
          lget(0)
          popSlot(isMethod ? base + 1 : base)
          if (isMethod) popSlot(base); else emitUndef()
          i32c(0); i32c(0)
          callF(imp.call)
        }
        checkExcVal()
        if (isTail) {
          lset(lRet)
          e(0x0c, ...uleb(brExit))
          terminated = true
        } else {
          lset(stkLocs[base])
        }
      } else if (n === 'call_constructor') {
        const argc = ins.operand
        const base = sp - argc - 2
        if (argc > 0) {
          for (let k = 0; k < argc; k++) {
            lget(lBuf); popSlot(sp - argc + k); e(0x37, 0x03, ...uleb(k * 8))
          }
          lget(0); popSlot(base); popSlot(base + 1); i32c(argc); lget(lBuf)
          callF(imp.callCtor)
        } else {
          lget(0); popSlot(base); popSlot(base + 1); i32c(0); i32c(0)
          callF(imp.callCtor)
        }
        checkExcVal(); lset(stkLocs[base])
      } else if (n === 'goto' || n === 'goto8' || n === 'goto16') {
        emitJumpTo(ins.target, ins)
        terminated = true
      } else if (n === 'if_false' || n === 'if_false8' || n === 'if_true' || n === 'if_true8') {
        const jumpOnTrue = n === 'if_true' || n === 'if_true8'
        popSlot(sp - 1); lset(lTmpA)
        emitBoolTest(lTmpA)
        if (!jumpOnTrue) e(0x45)
        e(0x04, VOID)
        emitJumpTo(ins.target, ins, 1)
        e(0x0b)
      } else if (n === 'return') {
        popSlot(sp - 1); lset(lRet)
        e(0x0c, ...uleb(brExit))
        terminated = true
      } else if (n === 'return_undef') {
        emitUndef(); lset(lRet)
        e(0x0c, ...uleb(brExit))
        terminated = true
      } else if (n === 'throw') {
        lget(0); popSlot(sp - 1); callF(imp.throwVal); e(0x1a)
        e(0x0c, ...uleb(brExc))
        terminated = true
      } else {
        throw new Error('JS_JIT_BC: unimplemented ' + n)
      }
    }

    if (!terminated) {
      if (bi + 1 < N) {
        i32c(bi + 1); lset(lPc)
        e(0x0c, ...uleb(brDispatch))
      } else {
        emitUndef(); lset(lRet)
        e(0x0c, ...uleb(brExit))
      }
    }
  }

  e(0x0b) // end $dispatch
  // $exc lands here:
  e(0x0b) // end $exc
  emitExc(); lset(lRet)
  // $exit lands here:
  e(0x0b) // end $exit

  // Release all owned arguments, locals, and live stack slots
  for (let i = 0; i < info.argCount; i++) emitFreeLoc(argLocs[i])
  for (let i = 0; i < info.varCount; i++) emitFreeLoc(varLocs[i])
  for (let i = 0; i < maxSp; i++) emitFreeLoc(stkLocs[i])

  lget(5); lget(lRet); e(0x37, 0x03, 0x00) // *ret_out = lRet
  m.defineFunc(entryIdx, extra, code)
  m.exportFunc('jit_bc', entryIdx)
  return m.build(16)
}

// --- OSR (On-Stack Replacement) for Single-Call & Top-Level Hot Loops -------

const OSR_FAST_OPS = new Set([
  'nop', 'push_i32', 'push_i8', 'push_i16', 'push_const', 'push_const8',
  'push_false', 'push_true', 'push_minus1', 'push_0', 'push_1', 'push_2',
  'push_3', 'push_4', 'push_5', 'push_6', 'push_7',
  'drop', 'nip', 'nip1', 'dup', 'dup1', 'dup2', 'insert2', 'insert3', 'perm3', 'perm4', 'swap', 'rot3l', 'rot3r',
  'get_loc', 'get_loc8', 'get_loc0', 'get_loc1', 'get_loc2', 'get_loc3', 'get_loc0_loc1',
  'put_loc', 'put_loc8', 'put_loc0', 'put_loc1', 'put_loc2', 'put_loc3',
  'set_loc', 'set_loc8', 'set_loc0', 'set_loc1', 'set_loc2', 'set_loc3',
  'get_loc_check', 'put_loc_check',
  'get_arg', 'get_arg0', 'get_arg1', 'get_arg2', 'get_arg3',
  'put_arg', 'put_arg0', 'put_arg1', 'put_arg2', 'put_arg3',
  'set_arg', 'set_arg0', 'set_arg1', 'set_arg2', 'set_arg3',
  'get_var', 'get_var_undef', 'put_var', 'make_var_ref', 'get_ref_value', 'put_ref_value',
  'inc_loc', 'dec_loc', 'add_loc',
  'neg', 'plus', 'dec', 'inc', 'post_dec', 'post_inc', 'not', 'lnot',
  'add', 'sub', 'mul', 'div', 'mod', 'shl', 'sar', 'shr', 'and', 'xor', 'or',
  'lt', 'lte', 'gt', 'gte', 'eq', 'neq', 'strict_eq', 'strict_neq',
  'goto', 'goto8', 'goto16', 'if_false', 'if_false8', 'if_true', 'if_true8',
])

function findOsrLoop(buf, targetPc) {
  const tab = getOpcodeTable()
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const raw = []
  let pc = targetPc
  let backedgeIdx = -1
  while (pc < buf.length && raw.length < 300) {
    const op = buf[pc]
    const meta = tab[op]
    if (!meta) break
    const [name, size] = meta
    if (pc + size > buf.length) break
    let operand = 0
    if (size === 2) {
      operand = (name === 'push_i8' || name === 'goto8' || name === 'if_false8' || name === 'if_true8')
        ? dv.getInt8(pc + 1) : dv.getUint8(pc + 1)
    } else if (size === 3) {
      operand = (name === 'push_i16' || name === 'goto16')
        ? dv.getInt16(pc + 1, true) : dv.getUint16(pc + 1, true)
    } else if (size === 5) {
      operand = (name === 'push_i32' || name === 'goto' || name === 'if_false' || name === 'if_true')
        ? dv.getInt32(pc + 1, true) : dv.getUint32(pc + 1, true)
    }
    let target = -1
    if (name === 'goto' || name === 'goto8' || name === 'goto16' ||
        name === 'if_false' || name === 'if_false8' || name === 'if_true' || name === 'if_true8') {
      target = (pc + 1) + operand
    }
    const ins = { pc, nextPc: pc + size, op, name, operand, target }
    raw.push(ins)
    if ((name === 'goto' || name === 'goto8' || name === 'goto16') && target === targetPc) {
      backedgeIdx = raw.length - 1
    }
    if (backedgeIdx >= 0 && (name === 'return' || name === 'return_undef' || name === 'throw')) break
    pc += size
  }
  if (backedgeIdx < 0) throw new Error('JS_JIT_OSR: no backedge')

  const loopInsns = raw.slice(0, backedgeIdx + 1)
  const loopEndPc = loopInsns[backedgeIdx].nextPc
  const byOff = new Map()
  for (let i = 0; i < loopInsns.length; i++) byOff.set(loopInsns[i].pc, i)

  let exitPc = -1
  for (const ins of loopInsns) {
    if (!SUPPORTED_T2_OPS.has(ins.name)) throw new Error('JS_JIT_OSR: unsupported ' + ins.name)
    if (ins.name === 'return' || ins.name === 'return_undef' || ins.name === 'tail_call' ||
        ins.name === 'tail_call_method' || ins.name === 'set_loc_uninitialized') {
      throw new Error('JS_JIT_OSR: non-loop exit ' + ins.name)
    }
    if (ins.target >= 0) {
      if (ins.target < targetPc) throw new Error('JS_JIT_OSR: jump before header')
      if (ins.target >= loopEndPc) {
        if (exitPc < 0) exitPc = ins.target
        else if (exitPc !== ins.target) throw new Error('JS_JIT_OSR: multiple exits')
      } else if (!byOff.has(ins.target)) {
        throw new Error('JS_JIT_OSR: invalid internal jump')
      }
    }
  }
  if (exitPc < 0) throw new Error('JS_JIT_OSR: no loop exit')

  const leaders = new Set([0])
  for (let i = 0; i < loopInsns.length; i++) {
    const ins = loopInsns[i]
    if (ins.target >= 0) {
      if (ins.target < loopEndPc) leaders.add(byOff.get(ins.target))
      if (i + 1 < loopInsns.length) leaders.add(i + 1)
    } else if (ins.name === 'throw') {
      if (i + 1 < loopInsns.length) leaders.add(i + 1)
    }
  }
  const sortedLeaders = [...leaders].sort((a, b) => a - b)
  const blockOfInsn = new Map()
  const blocks = []
  for (let bi = 0; bi < sortedLeaders.length; bi++) {
    const start = sortedLeaders[bi]
    const end = bi + 1 < sortedLeaders.length ? sortedLeaders[bi + 1] : loopInsns.length
    blocks.push({ id: bi, start, end })
    blockOfInsn.set(start, bi)
  }
  if (blocks.length > 64) throw new Error('JS_JIT_OSR: too many blocks')

  const spAt = new Int32Array(loopInsns.length).fill(-1)
  spAt[0] = 0
  const work = [0]
  let maxSp = 2
  while (work.length) {
    const idx = work.pop()
    const ins = loopInsns[idx]
    const sp = spAt[idx]
    const eff = stackEffect(ins)
    if (sp < eff.pop) throw new Error('JS_JIT_OSR: stack underflow')
    const nextSp = sp - eff.pop + eff.push
    if (nextSp > maxSp) maxSp = nextSp
    const isUncond = ins.name === 'goto' || ins.name === 'goto8' || ins.name === 'goto16'
    if (ins.target >= 0) {
      if (ins.target === exitPc) {
        if (nextSp !== 0) throw new Error('JS_JIT_OSR: non-zero exit stack')
      } else {
        const ti = byOff.get(ins.target)
        if (ins.target === targetPc && nextSp !== 0) throw new Error('JS_JIT_OSR: non-zero header stack')
        if (spAt[ti] === -1) { spAt[ti] = nextSp; work.push(ti) }
        else if (spAt[ti] !== nextSp) throw new Error('JS_JIT_OSR: stack depth mismatch')
      }
    }
    if (!isUncond && ins.name !== 'throw' && idx + 1 < loopInsns.length) {
      if (spAt[idx + 1] === -1) { spAt[idx + 1] = nextSp; work.push(idx + 1) }
      else if (spAt[idx + 1] !== nextSp) throw new Error('JS_JIT_OSR: fallthrough stack mismatch')
    }
  }
  return { loopInsns, byOff, blocks, blockOfInsn, spAt, maxSp, targetPc, loopEndPc, exitPc }
}

/**
 * Fast Unboxed Tier 1 OSR compiler for numeric loops (both 1-call function loops over var_buf/arg_buf
 * and top-level eval loops over global data-property vars). Runs entirely in Wasm f64/i32 registers!
 */
function compileFastOsrToWasm(info, loop, pollInterrupts) {
  const { loopInsns, byOff, blocks, blockOfInsn, spAt, maxSp, targetPc, exitPc } = loop
  for (const ins of loopInsns) {
    if (!OSR_FAST_OPS.has(ins.name)) throw new Error('JS_JIT_OSR_FAST: ' + ins.name)
  }

  // Analyze referenced args, vars, globals, cpool indices and verify clean make_var_ref stack typing
  const refArgs = new Map()   // idx -> { written }
  const refVars = new Map()   // idx -> { written }
  const refGlobs = new Map()  // atom -> { written }
  const refCpool = new Set()
  const mark = (map, k, w) => { const cur = map.get(k); if (!cur) map.set(k, { written: w }); else if (w) cur.written = true }

  // Abstract stack type pass (tracks 'num' vs 'bool' vs { grefObj: atom } vs { grefKey: atom })
  const absAt = new Array(loopInsns.length).fill(null)
  const sameAbs = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
  absAt[0] = []
  const work = [0]
  while (work.length) {
    const idx = work.pop()
    const ins = loopInsns[idx]
    const n = ins.name
    const st = [...absAt[idx]]
    const popN = k => { const r = st.splice(st.length - k, k); if (r.length !== k) throw new Error('JS_JIT_OSR_FAST: underflow'); return r }
    const needNum = v => { if (v !== 'num') throw new Error('JS_JIT_OSR_FAST: non-num') }
    const needVal = v => { if (v !== 'num' && v !== 'bool') throw new Error('JS_JIT_OSR_FAST: non-val') }

    if (n === 'nop') { /* ok */ }
    else if (n === 'push_i32' || n === 'push_i8' || n === 'push_i16' || n === 'push_minus1' ||
             (n.startsWith('push_') && n.length === 6 && n[5] >= '0' && n[5] <= '7')) { st.push('num') }
    else if (n === 'push_const' || n === 'push_const8') { refCpool.add(ins.operand); st.push('num') }
    else if (n === 'push_true' || n === 'push_false') { st.push('bool') }
    else if (n === 'drop') { popN(1) }
    else if (n === 'nip') { const [a, b] = popN(2); st.push(b) }
    else if (n === 'nip1') { const [a, b, c] = popN(3); st.push(b, c) }
    else if (n === 'dup') { const a = st[st.length - 1]; needVal(a); st.push(a) }
    else if (n === 'dup1') { const [a, b] = popN(2); needVal(a); st.push(a, a, b) }
    else if (n === 'dup2') { const [a, b] = popN(2); needVal(a); needVal(b); st.push(a, b, a, b) }
    else if (n === 'swap') { const [a, b] = popN(2); st.push(b, a) }
    else if (n === 'insert2') { const [a, b] = popN(2); needVal(b); st.push(b, a, b) }
    else if (n === 'insert3') { const [a, b, c] = popN(3); needVal(c); st.push(c, a, b, c) }
    else if (n === 'perm3') { const [a, b, c] = popN(3); st.push(b, a, c) }
    else if (n === 'perm4') { const [a, b, c, d] = popN(4); st.push(c, a, b, d) }
    else if (n === 'rot3l') { const [a, b, c] = popN(3); st.push(b, c, a) }
    else if (n === 'rot3r') { const [a, b, c] = popN(3); st.push(c, a, b) }
    else if (n === 'get_loc0_loc1') { mark(refVars, 0, false); mark(refVars, 1, false); st.push('num', 'num') }
    else if (n.startsWith('get_loc')) {
      const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
      mark(refVars, vi, false); st.push('num')
    } else if (n.startsWith('put_loc')) {
      const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
      needNum(popN(1)[0]); mark(refVars, vi, true)
    } else if (n.startsWith('set_loc')) {
      const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
      needNum(st[st.length - 1]); mark(refVars, vi, true)
    } else if (n.startsWith('get_arg')) {
      const ai = n.length === 8 ? Number(n[7]) : ins.operand
      mark(refArgs, ai, false); st.push('num')
    } else if (n.startsWith('put_arg')) {
      const ai = n.length === 8 ? Number(n[7]) : ins.operand
      needNum(popN(1)[0]); mark(refArgs, ai, true)
    } else if (n.startsWith('set_arg')) {
      const ai = n.length === 8 ? Number(n[7]) : ins.operand
      needNum(st[st.length - 1]); mark(refArgs, ai, true)
    } else if (n === 'inc_loc' || n === 'dec_loc') {
      mark(refVars, ins.operand, true)
    } else if (n === 'add_loc') {
      needNum(popN(1)[0]); mark(refVars, ins.operand, true)
    } else if (n === 'get_var' || n === 'get_var_undef') {
      mark(refGlobs, ins.operand, false); st.push('num')
    } else if (n === 'put_var') {
      needNum(popN(1)[0]); mark(refGlobs, ins.operand, true)
    } else if (n === 'make_var_ref') {
      mark(refGlobs, ins.operand, false)
      st.push('grefO:' + ins.operand, 'grefK:' + ins.operand)
    } else if (n === 'get_ref_value') {
      const o = st[st.length - 2], k = st[st.length - 1]
      if (typeof o !== 'string' || !o.startsWith('grefO:') || k !== 'grefK:' + o.slice(6)) throw new Error('JS_JIT_OSR_FAST: bad ref')
      mark(refGlobs, Number(o.slice(6)), false)
      st.push('num')
    } else if (n === 'put_ref_value') {
      const [o, k, v] = popN(3)
      if (typeof o !== 'string' || !o.startsWith('grefO:') || k !== 'grefK:' + o.slice(6)) throw new Error('JS_JIT_OSR_FAST: bad put_ref')
      needNum(v)
      mark(refGlobs, Number(o.slice(6)), true)
    } else if (n === 'neg' || n === 'plus' || n === 'inc' || n === 'dec' || n === 'not') {
      needNum(popN(1)[0]); st.push('num')
    } else if (n === 'post_inc' || n === 'post_dec') {
      needNum(popN(1)[0]); st.push('num', 'num')
    } else if (n === 'lnot') {
      needVal(popN(1)[0]); st.push('bool')
    } else if (n === 'add' || n === 'sub' || n === 'mul' || n === 'div' || n === 'mod' ||
               n === 'shl' || n === 'sar' || n === 'shr' || n === 'and' || n === 'xor' || n === 'or') {
      const [a, b] = popN(2); needNum(a); needNum(b); st.push('num')
    } else if (n === 'lt' || n === 'lte' || n === 'gt' || n === 'gte' ||
               n === 'eq' || n === 'neq' || n === 'strict_eq' || n === 'strict_neq') {
      const [a, b] = popN(2)
      if (a !== b && (n === 'strict_eq' || n === 'strict_neq')) throw new Error('JS_JIT_OSR_FAST: mixed strict cmp')
      needVal(a); needVal(b); st.push('bool')
    } else if (n === 'if_false' || n === 'if_false8' || n === 'if_true' || n === 'if_true8') {
      needVal(popN(1)[0])
    } else if (n === 'goto' || n === 'goto8' || n === 'goto16') { /* ok */ }
    else throw new Error('JS_JIT_OSR_FAST: unhandled ' + n)

    const isUncond = n === 'goto' || n === 'goto8' || n === 'goto16'
    if (ins.target >= 0 && ins.target !== exitPc) {
      const ti = byOff.get(ins.target)
      if (!absAt[ti]) { absAt[ti] = st; work.push(ti) }
      else if (!sameAbs(absAt[ti], st)) throw new Error('JS_JIT_OSR_FAST: type merge mismatch')
    }
    if (!isUncond && idx + 1 < loopInsns.length) {
      if (!absAt[idx + 1]) { absAt[idx + 1] = st; work.push(idx + 1) }
      else if (!sameAbs(absAt[idx + 1], st)) throw new Error('JS_JIT_OSR_FAST: fallthrough type mismatch')
    }
  }

  // Build Wasm side module
  const m = new WasmSideBuilder()
  m.importMemory()
  m.importTable()
  m.importGlobal('env', '__memory_base', I32, false)
  m.importGlobal('env', '__table_base', I32, false)

  const imp = {
    argF64: m.importFunc('env', 'js_jit_arg_f64', [I32, I32, I32, I32], [I32]),
    slotSetF64: m.importFunc('env', 'js_jit_slot_set_f64', [I32, I32, I32, F64], []),
    globGetF64: m.importFunc('env', 'js_jit_global_get_f64', [I32, I32, I32, I32], [I32]),
    globSetF64: m.importFunc('env', 'js_jit_global_set_f64', [I32, I32, F64], []),
    cpoolF64: m.importFunc('env', 'js_jit_cpool_f64', [I32, I32, I32, I32], [I32]),
    fmod: m.importFunc('env', 'js_jit_fmod', [F64, F64], [F64]),
    pollInt: m.importFunc('env', 'jit_js_poll_interrupts', [I32], [I32]),
  }
  imp.toInt32 = emitToInt32(m)

  // Signature: (ctx: 0, func_ptr: 1, this_ptr: 2, argc: 3, arg_buf: 4, var_buf: 5, scratch_buf: 6, iters_out: 7) -> i32
  const entryIdx = m.reserveFunc([I32, I32, I32, I32, I32, I32, I32, I32], [I32])
  const code = []
  const extra = []
  const alloc = wt => { const idx = 8 + extra.length; extra.push(wt); return idx }

  const lPc = alloc(I32)
  const lIters = alloc(I32)
  const lStatus = alloc(I32)
  const tmpF64A = alloc(F64), tmpF64B = alloc(F64)
  const tmpI32A = alloc(I32), tmpI32B = alloc(I32)

  const argLoc = new Map()
  for (const ai of refArgs.keys()) argLoc.set(ai, alloc(F64))
  const varLoc = new Map()
  for (const vi of refVars.keys()) varLoc.set(vi, alloc(F64))
  const globLoc = new Map()
  for (const at of refGlobs.keys()) globLoc.set(at, alloc(F64))
  const cpoolLoc = new Map()
  for (const ci of refCpool) cpoolLoc.set(ci, alloc(F64))
  const stkLoc = Array.from({ length: maxSp }, () => alloc(F64))

  const e = (...bs) => { for (const b of bs) code.push(b) }
  const lget = i => e(0x20, ...uleb(i))
  const lset = i => e(0x21, ...uleb(i))
  const ltee = i => e(0x22, ...uleb(i))
  const i32c = v => e(0x41, ...sleb(v))
  const f64c = v => e(0x44, ...f64Bytes(v))
  const callF = f => e(0x10, ...uleb(f))

  const f64ToI32 = () => {
    ltee(tmpF64A)
    e(0x99); f64c(2147483648.0); e(0x63)
    e(0x04, I32)
    lget(tmpF64A); e(0xfc, 0x02)
    e(0x05)
    lget(tmpF64A); callF(imp.toInt32)
    e(0x0b)
  }

  // Prolog: unbox & guard all referenced args, vars, globals, cpool constants into f64 registers
  const failBail = () => { e(0x45, 0x04, VOID); i32c(0); e(0x0f, 0x0b) }
  for (const [ai] of refArgs) {
    i32c(ai); lget(3); e(0x48); failBail() // ai < argc
    lget(0); lget(4); i32c(ai); lget(6); callF(imp.argF64); failBail()
    lget(6); e(0x2b, 0x03, 0x00); lset(argLoc.get(ai))
  }
  for (const [vi] of refVars) {
    lget(0); lget(5); i32c(vi); lget(6); callF(imp.argF64); failBail()
    lget(6); e(0x2b, 0x03, 0x00); lset(varLoc.get(vi))
  }
  for (const [at, meta] of refGlobs) {
    lget(0); i32c(at); i32c(meta.written ? 1 : 0); lget(6); callF(imp.globGetF64); failBail()
    lget(6); e(0x2b, 0x03, 0x00); lset(globLoc.get(at))
  }
  for (const ci of refCpool) {
    lget(0); lget(1); i32c(ci); lget(6); callF(imp.cpoolF64); failBail()
    lget(6); e(0x2b, 0x03, 0x00); lset(cpoolLoc.get(ci))
  }

  i32c(1); lset(lStatus)
  const N = blocks.length
  e(0x02, VOID) // $exit
  e(0x03, VOID) // $dispatch
  for (let bi = 0; bi < N; bi++) e(0x02, VOID)
  lget(lPc)
  e(0x0e, ...uleb(N))
  for (let bi = 0; bi < N; bi++) e(...uleb(bi))
  e(...uleb(0))

  for (let bi = 0; bi < N; bi++) {
    e(0x0b)
    const blk = blocks[bi]
    const brDispatch = N - 1 - bi
    const brExit = N - bi

    const emitJump = (tgtPc, ins, extraD = 0) => {
      if (tgtPc === exitPc) {
        e(0x0c, ...uleb(brExit + extraD))
        return
      }
      if (tgtPc <= ins.pc) {
        lget(lIters); i32c(1); e(0x6a); ltee(lIters)
        if (pollInterrupts) {
          i32c(65535); e(0x71, 0x45, 0x04, VOID)
          // Interrupted: it throws, and the variables are as the loop left them
          lget(0); callF(imp.pollInt)
          e(0x04, VOID); i32c(-1); lset(lStatus); e(0x0c, ...uleb(brExit + extraD + 2)); e(0x0b, 0x0b)
        } else {
          e(0x1a)
        }
      }
      i32c(blockOfInsn.get(byOff.get(tgtPc))); lset(lPc)
      e(0x0c, ...uleb(brDispatch + extraD))
    }

    let terminated = false
    for (let ii = blk.start; ii < blk.end; ii++) {
      const ins = loopInsns[ii]
      const sp = spAt[ii]
      if (sp < 0) { terminated = true; break }
      const n = ins.name
      const st = absAt[ii]

      if (n === 'nop' || n === 'make_var_ref') continue
      else if (n === 'push_i32' || n === 'push_i8' || n === 'push_i16') { f64c(ins.operand); lset(stkLoc[sp]) }
      else if (n === 'push_minus1') { f64c(-1); lset(stkLoc[sp]) }
      else if (n.startsWith('push_') && n.length === 6 && n[5] >= '0' && n[5] <= '7') { f64c(Number(n[5])); lset(stkLoc[sp]) }
      else if (n === 'push_const' || n === 'push_const8') { lget(cpoolLoc.get(ins.operand)); lset(stkLoc[sp]) }
      else if (n === 'push_true') { f64c(1); lset(stkLoc[sp]) }
      else if (n === 'push_false') { f64c(0); lset(stkLoc[sp]) }
      else if (n === 'drop') { /* nothing */ }
      else if (n === 'nip') { lget(stkLoc[sp - 1]); lset(stkLoc[sp - 2]) }
      else if (n === 'nip1') { lget(stkLoc[sp - 2]); lset(stkLoc[sp - 3]); lget(stkLoc[sp - 1]); lset(stkLoc[sp - 2]) }
      else if (n === 'dup') { lget(stkLoc[sp - 1]); lset(stkLoc[sp]) }
      else if (n === 'dup1') { lget(stkLoc[sp - 1]); lset(stkLoc[sp]); lget(stkLoc[sp - 2]); lset(stkLoc[sp - 1]) }
      else if (n === 'dup2') { lget(stkLoc[sp - 2]); lset(stkLoc[sp]); lget(stkLoc[sp - 1]); lset(stkLoc[sp + 1]) }
      else if (n === 'swap') { lget(stkLoc[sp - 2]); lset(tmpF64A); lget(stkLoc[sp - 1]); lset(stkLoc[sp - 2]); lget(tmpF64A); lset(stkLoc[sp - 1]) }
      else if (n === 'insert2') { lget(stkLoc[sp - 1]); lset(stkLoc[sp]); lget(stkLoc[sp - 2]); lset(stkLoc[sp - 1]); lget(stkLoc[sp]); lset(stkLoc[sp - 2]) }
      else if (n === 'insert3') { lget(stkLoc[sp - 1]); lset(stkLoc[sp]); lget(stkLoc[sp - 2]); lset(stkLoc[sp - 1]); lget(stkLoc[sp - 3]); lset(stkLoc[sp - 2]); lget(stkLoc[sp]); lset(stkLoc[sp - 3]) }
      else if (n === 'perm3') { lget(stkLoc[sp - 2]); lset(tmpF64A); lget(stkLoc[sp - 3]); lset(stkLoc[sp - 2]); lget(tmpF64A); lset(stkLoc[sp - 3]) }
      else if (n === 'perm4') { lget(stkLoc[sp - 2]); lset(tmpF64A); lget(stkLoc[sp - 3]); lset(stkLoc[sp - 2]); lget(stkLoc[sp - 4]); lset(stkLoc[sp - 3]); lget(tmpF64A); lset(stkLoc[sp - 4]) }
      else if (n === 'rot3l') { lget(stkLoc[sp - 3]); lset(tmpF64A); lget(stkLoc[sp - 2]); lset(stkLoc[sp - 3]); lget(stkLoc[sp - 1]); lset(stkLoc[sp - 2]); lget(tmpF64A); lset(stkLoc[sp - 1]) }
      else if (n === 'rot3r') { lget(stkLoc[sp - 1]); lset(tmpF64A); lget(stkLoc[sp - 2]); lset(stkLoc[sp - 1]); lget(stkLoc[sp - 3]); lset(stkLoc[sp - 2]); lget(tmpF64A); lset(stkLoc[sp - 3]) }
      else if (n === 'get_loc0_loc1') { lget(varLoc.get(0)); lset(stkLoc[sp]); lget(varLoc.get(1)); lset(stkLoc[sp + 1]) }
      else if (n.startsWith('get_loc')) {
        const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
        lget(varLoc.get(vi)); lset(stkLoc[sp])
      } else if (n.startsWith('put_loc')) {
        const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
        lget(stkLoc[sp - 1]); lset(varLoc.get(vi))
      } else if (n.startsWith('set_loc')) {
        const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
        lget(stkLoc[sp - 1]); lset(varLoc.get(vi))
      } else if (n.startsWith('get_arg')) {
        const ai = n.length === 8 ? Number(n[7]) : ins.operand
        lget(argLoc.get(ai)); lset(stkLoc[sp])
      } else if (n.startsWith('put_arg')) {
        const ai = n.length === 8 ? Number(n[7]) : ins.operand
        lget(stkLoc[sp - 1]); lset(argLoc.get(ai))
      } else if (n.startsWith('set_arg')) {
        const ai = n.length === 8 ? Number(n[7]) : ins.operand
        lget(stkLoc[sp - 1]); lset(argLoc.get(ai))
      } else if (n === 'inc_loc' || n === 'dec_loc') {
        const vl = varLoc.get(ins.operand)
        lget(vl); f64c(n === 'inc_loc' ? 1 : -1); e(0xa0); lset(vl)
      } else if (n === 'add_loc') {
        const vl = varLoc.get(ins.operand)
        lget(vl); lget(stkLoc[sp - 1]); e(0xa0); lset(vl)
      } else if (n === 'get_var' || n === 'get_var_undef') {
        lget(globLoc.get(ins.operand)); lset(stkLoc[sp])
      } else if (n === 'put_var') {
        lget(stkLoc[sp - 1]); lset(globLoc.get(ins.operand))
      } else if (n === 'get_ref_value') {
        const at = Number(st[st.length - 2].slice(6))
        lget(globLoc.get(at)); lset(stkLoc[sp])
      } else if (n === 'put_ref_value') {
        const at = Number(st[st.length - 3].slice(6))
        lget(stkLoc[sp - 1]); lset(globLoc.get(at))
      } else if (n === 'plus') { /* f64 already */ }
      else if (n === 'neg') { lget(stkLoc[sp - 1]); e(0x9a); lset(stkLoc[sp - 1]) }
      else if (n === 'inc' || n === 'dec') { lget(stkLoc[sp - 1]); f64c(n === 'inc' ? 1 : -1); e(0xa0); lset(stkLoc[sp - 1]) }
      else if (n === 'post_inc' || n === 'post_dec') {
        lget(stkLoc[sp - 1]); f64c(n === 'post_inc' ? 1 : -1); e(0xa0); lset(stkLoc[sp])
      } else if (n === 'not') {
        lget(stkLoc[sp - 1]); f64ToI32(); i32c(-1); e(0x73, 0xb7); lset(stkLoc[sp - 1])
      } else if (n === 'lnot') {
        lget(stkLoc[sp - 1]); e(0x99); f64c(0); e(0x64, 0x45, 0xb8); lset(stkLoc[sp - 1])
      } else if (n === 'add' || n === 'sub' || n === 'mul' || n === 'div') {
        lget(stkLoc[sp - 2]); lget(stkLoc[sp - 1]); e({ add: 0xa0, sub: 0xa1, mul: 0xa2, div: 0xa3 }[n]); lset(stkLoc[sp - 2])
      } else if (n === 'mod') {
        lget(stkLoc[sp - 2]); ltee(tmpF64A); e(0xfc, 0x02); ltee(tmpI32A); e(0xb7); lget(tmpF64A); e(0x61)
        lget(stkLoc[sp - 1]); ltee(tmpF64B); e(0xfc, 0x02); ltee(tmpI32B); e(0xb7); lget(tmpF64B); e(0x61, 0x71)
        lget(tmpI32B); i32c(0); e(0x47, 0x71)
        e(0x04, F64)
        lget(tmpI32A); lget(tmpI32B); e(0x6f, 0xb7); lget(tmpF64A); e(0xa6)
        e(0x05)
        lget(tmpF64A); lget(tmpF64B); callF(imp.fmod)
        e(0x0b)
        lset(stkLoc[sp - 2])
      } else if (n === 'shl' || n === 'sar' || n === 'shr' || n === 'and' || n === 'xor' || n === 'or') {
        lget(stkLoc[sp - 2]); f64ToI32(); lset(tmpI32A)
        lget(stkLoc[sp - 1]); f64ToI32(); lset(tmpI32B)
        lget(tmpI32A); lget(tmpI32B)
        e({ shl: 0x74, sar: 0x75, shr: 0x76, and: 0x71, xor: 0x73, or: 0x72 }[n])
        e(n === 'shr' ? 0xb8 : 0xb7)
        lset(stkLoc[sp - 2])
      } else if (n === 'lt' || n === 'lte' || n === 'gt' || n === 'gte' ||
                 n === 'eq' || n === 'neq' || n === 'strict_eq' || n === 'strict_neq') {
        lget(stkLoc[sp - 2]); lget(stkLoc[sp - 1])
        e({ lt: 0x63, lte: 0x65, gt: 0x64, gte: 0x66, eq: 0x61, neq: 0x62, strict_eq: 0x61, strict_neq: 0x62 }[n], 0xb8)
        lset(stkLoc[sp - 2])
      } else if (n === 'goto' || n === 'goto8' || n === 'goto16') {
        emitJump(ins.target, ins); terminated = true
      } else if (n === 'if_false' || n === 'if_false8' || n === 'if_true' || n === 'if_true8') {
        const onTrue = n === 'if_true' || n === 'if_true8'
        lget(stkLoc[sp - 1]); e(0x99); f64c(0); e(0x64)
        if (!onTrue) e(0x45)
        e(0x04, VOID); emitJump(ins.target, ins, 1); e(0x0b)
      }
    }
    if (!terminated) {
      if (bi + 1 < N) { i32c(bi + 1); lset(lPc); e(0x0c, ...uleb(brDispatch)) }
      else e(0x0c, ...uleb(brExit))
    }
  }

  e(0x0b) // end $dispatch
  e(0x0b) // end $exit

  // Write back modified f64 registers into arg_buf, var_buf, and global vars!
  for (const [ai, meta] of refArgs) {
    if (meta.written) { lget(0); lget(4); i32c(ai); lget(argLoc.get(ai)); callF(imp.slotSetF64) }
  }
  for (const [vi, meta] of refVars) {
    if (meta.written) { lget(0); lget(5); i32c(vi); lget(varLoc.get(vi)); callF(imp.slotSetF64) }
  }
  for (const [at, meta] of refGlobs) {
    if (meta.written) { lget(0); i32c(at); lget(globLoc.get(at)); callF(imp.globSetF64) }
  }
  lget(7); lget(lIters); e(0x36, 0x02, 0x00) // *iters_out = lIters
  lget(lStatus) // 1: goes on at exitPc, -1: threw
  m.defineFunc(entryIdx, extra, code)
  m.exportFunc('jit_osr', entryIdx)
  return m.build(16)
}

/**
 * General Dynamic Tier 2 OSR compiler for arbitrary loops (objects, strings, arrays, properties, calls).
 */
function compileTier2OsrToWasm(info, loop) {
  const { loopInsns, byOff, blocks, blockOfInsn, spAt, maxSp, exitPc } = loop
  const refArgs = new Map()
  const refVars = new Map()
  const mark = (map, k, w) => { const cur = map.get(k); if (!cur) map.set(k, { written: w }); else if (w) cur.written = true }
  for (const ins of loopInsns) {
    const n = ins.name
    if (n === 'get_loc0_loc1') { mark(refVars, 0, false); mark(refVars, 1, false) }
    else if (n.startsWith('get_loc')) mark(refVars, n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand, false)
    else if (n.startsWith('put_loc') || n.startsWith('set_loc')) mark(refVars, n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand, true)
    else if (n === 'inc_loc' || n === 'dec_loc' || n === 'add_loc') mark(refVars, ins.operand, true)
    else if (n.startsWith('get_arg')) mark(refArgs, n.length === 8 ? Number(n[7]) : ins.operand, false)
    else if (n.startsWith('put_arg') || n.startsWith('set_arg')) mark(refArgs, n.length === 8 ? Number(n[7]) : ins.operand, true)
  }

  const totalSlots = refArgs.size + refVars.size + maxSp + 14
  if (totalSlots * (blocks.length + 4) > 24000) throw new Error('JS_JIT_OSR: compile budget')

  const m = new WasmSideBuilder()
  m.importMemory()
  m.importTable()
  m.importGlobal('env', '__memory_base', I32, false)
  m.importGlobal('env', '__table_base', I32, false)

  const imp = {
    add: m.importFunc('env', 'jit_js_add', [I32, I64, I64], [I64]),
    arith: m.importFunc('env', 'jit_js_arith', [I32, I64, I64, I32], [I64]),
    logic: m.importFunc('env', 'jit_js_logic', [I32, I64, I64, I32], [I64]),
    rel: m.importFunc('env', 'jit_js_rel', [I32, I64, I64, I32], [I64]),
    eq: m.importFunc('env', 'jit_js_eq', [I32, I64, I64, I32], [I64]),
    strictEq: m.importFunc('env', 'jit_js_strict_eq', [I32, I64, I64, I32], [I64]),
    unary: m.importFunc('env', 'jit_js_unary', [I32, I64, I32], [I64]),
    opIn: m.importFunc('env', 'jit_js_in', [I32, I64, I64], [I64]),
    opInstanceof: m.importFunc('env', 'jit_js_instanceof', [I32, I64, I64], [I64]),
    toBool: m.importFunc('env', 'jit_js_to_bool', [I32, I64], [I32]),
    getProp: m.importFunc('env', 'jit_js_get_prop_atom', [I32, I64, I32, I32], [I64]),
    setProp: m.importFunc('env', 'jit_js_set_prop_atom', [I32, I64, I64, I32, I32], [I32]),
    defProp: m.importFunc('env', 'jit_js_define_prop_atom', [I32, I64, I64, I32], [I32]),
    getElem: m.importFunc('env', 'jit_js_get_elem', [I32, I64, I64, I32], [I64]),
    setElem: m.importFunc('env', 'jit_js_set_elem', [I32, I64, I64, I64, I32], [I32]),
    defArrEl: m.importFunc('env', 'jit_js_define_array_el', [I32, I64, I64, I64], [I32]),
    getLen: m.importFunc('env', 'jit_js_get_length', [I32, I64], [I64]),
    opDelete: m.importFunc('env', 'jit_js_delete', [I32, I64, I64], [I64]),
    call: m.importFunc('env', 'jit_js_call', [I32, I64, I64, I32, I32], [I64]),
    callCtor: m.importFunc('env', 'jit_js_call_ctor', [I32, I64, I64, I32, I32], [I64]),
    newObj: m.importFunc('env', 'jit_js_new_obj', [I32], [I64]),
    newArr: m.importFunc('env', 'jit_js_new_arr', [I32, I32, I32], [I64]),
    dup: m.importFunc('env', 'jit_js_dup', [I32, I64], [I64]),
    free: m.importFunc('env', 'jit_js_free', [I32, I64], []),
    cpool: m.importFunc('env', 'jit_js_get_cpool', [I32, I64, I32], [I64]),
    getGlobal: m.importFunc('env', 'jit_js_get_global_atom', [I32, I32, I32], [I64]),
    setGlobal: m.importFunc('env', 'jit_js_set_global_atom', [I32, I32, I64, I32], [I32]),
    makeVarRef: m.importFunc('env', 'jit_js_make_var_ref', [I32, I32, I32], [I32]),
    getRefVal: m.importFunc('env', 'jit_js_get_ref_value', [I32, I64, I64], [I64]),
    putRefVal: m.importFunc('env', 'jit_js_put_ref_value', [I32, I64, I64, I64, I32], [I32]),
    getVarRef: m.importFunc('env', 'jit_js_get_var_ref', [I32, I64, I32], [I64]),
    setVarRef: m.importFunc('env', 'jit_js_set_var_ref', [I32, I64, I32, I64], []),
    pushThis: m.importFunc('env', 'jit_js_push_this', [I32, I64, I32], [I64]),
    emptyStr: m.importFunc('env', 'jit_js_empty_str', [I32], [I64]),
    atomVal: m.importFunc('env', 'jit_js_atom_val', [I32, I32], [I64]),
    throwVal: m.importFunc('env', 'jit_js_throw', [I32, I64], [I64]),
    throwUninit: m.importFunc('env', 'jit_js_throw_uninit', [I32, I64, I32], []),
    throwNoProp: m.importFunc('env', 'jit_js_throw_no_property', [I32], []),
    toNumeric: m.importFunc('env', 'jit_js_to_numeric', [I32, I64], [I64]),
    pollInt: m.importFunc('env', 'jit_js_poll_interrupts', [I32], [I32]),
    toObj: m.importFunc('env', 'jit_js_to_object', [I32, I64], [I64]),
    toPropKey: m.importFunc('env', 'jit_js_to_propkey', [I32, I64], [I64]),
    typeofIs: m.importFunc('env', 'jit_js_typeof_is', [I32, I64, I32], [I32]),
  }

  // Signature: (ctx: 0, func_ptr: 1, this_ptr: 2, argc: 3, arg_buf: 4, var_buf: 5, scratch_buf: 6, iters_out: 7) -> i32
  const entryIdx = m.reserveFunc([I32, I32, I32, I32, I32, I32, I32, I32], [I32])
  const code = []
  const extra = []
  const alloc = wt => { const idx = 8 + extra.length; extra.push(wt); return idx }

  const lFunc = alloc(I64), lThis = alloc(I64)
  const lTmpA = alloc(I64), lTmpB = alloc(I64), lTmpC = alloc(I64)
  const lPc = alloc(I32), lIters = alloc(I32), lStatus = alloc(I32)
  const lCode = alloc(I32), lBuf = alloc(I32)
  const lI32A = alloc(I32), lI32B = alloc(I32)

  const argLocs = new Map()
  for (const ai of refArgs.keys()) argLocs.set(ai, alloc(I64))
  const varLocs = new Map()
  for (const vi of refVars.keys()) varLocs.set(vi, alloc(I64))
  const stkLocs = Array.from({ length: maxSp }, () => alloc(I64))

  const e = (...bs) => { for (const b of bs) code.push(b) }
  const lget = i => e(0x20, ...uleb(i))
  const lset = i => e(0x21, ...uleb(i))
  const ltee = i => e(0x22, ...uleb(i))
  const i32c = v => e(0x41, ...sleb(v))
  const i64c = (lo, hi) => e(0x42, ...sleb64(lo, hi))
  const callF = f => e(0x10, ...uleb(f))

  const emitUndef = () => i64c(0, JS_UNDEF_HI)
  const emitNull = () => i64c(0, JS_NULL_HI)
  const emitBoolConst = b => i64c(b ? 1 : 0, 1)
  const emitIntConst = v => i64c(v >>> 0, 0)
  const emitDupLoc = loc => {
    lget(loc); i64c(32, 0); e(0x87, 0xa7); i32c(0); e(0x48)
    e(0x04, I64); lget(0); lget(loc); callF(imp.dup); e(0x05); lget(loc); e(0x0b)
  }
  const emitFreeLoc = loc => {
    lget(loc); i64c(32, 0); e(0x87, 0xa7); i32c(0); e(0x48)
    e(0x04, VOID); lget(0); lget(loc); callF(imp.free); e(0x0b)
  }
  const emitSetOwnedLoc = loc => { lset(lTmpC); emitFreeLoc(loc); lget(lTmpC); lset(loc) }
  const popSlot = d => { lget(stkLocs[d]); emitUndef(); lset(stkLocs[d]) }

  // lBuf = scratch_buf (param 6); lCode = *(func_ptr + 20) (sf->cur_pc set to b->byte_code_buf by js_jit_osr_enter_frame)
  lget(6); lset(lBuf)
  lget(1); e(0x28, 0x02, 20); lset(lCode)
  lget(1); e(0x29, 0x03, 0x00); lset(lFunc)
  lget(2); e(0x29, 0x03, 0x00); lset(lThis)
  i32c(1); lset(lStatus)

  for (const [ai, loc] of argLocs) {
    i32c(ai); lget(3); e(0x48, 0x04, VOID)
    lget(4); e(0x29, 0x03, ...uleb(ai * 8)); lset(lTmpA)
    emitDupLoc(lTmpA); lset(loc)
    e(0x05); emitUndef(); lset(loc); e(0x0b)
  }
  for (const [vi, loc] of varLocs) {
    lget(5); e(0x29, 0x03, ...uleb(vi * 8)); lset(lTmpA)
    emitDupLoc(lTmpA); lset(loc)
  }
  for (let i = 0; i < maxSp; i++) { emitUndef(); lset(stkLocs[i]) }

  const N = blocks.length
  e(0x02, VOID) // $exit
  e(0x02, VOID) // $exc
  e(0x03, VOID) // $dispatch
  for (let bi = 0; bi < N; bi++) e(0x02, VOID)
  lget(lPc); e(0x0e, ...uleb(N))
  for (let bi = 0; bi < N; bi++) e(...uleb(bi))
  e(...uleb(0))

  const isStrict = info.isStrict ? 1 : 0
  for (let bi = 0; bi < N; bi++) {
    e(0x0b)
    const blk = blocks[bi]
    const brDispatch = N - 1 - bi
    const brExc = N - bi
    const brExit = N + 1 - bi

    const checkExcVal = (extraD = 0) => { ltee(lTmpA); i64c(0, JS_EXC_HI); e(0x51, 0x0d, ...uleb(brExc + extraD)); lget(lTmpA) }
    const checkExcRc = (extraD = 0) => { i32c(0); e(0x48, 0x0d, ...uleb(brExc + extraD)) }
    const emitPc = ins => { lget(1); lget(lCode); i32c(ins.nextPc); e(0x6a, 0x36, 0x02, 20) }
    const emitJumpTo = (tgtPc, ins, extraD = 0) => {
      if (tgtPc === exitPc) { e(0x0c, ...uleb(brExit + extraD)); return }
      const targetBi = blockOfInsn.get(byOff.get(tgtPc))
      if (tgtPc <= ins.pc) {
        lget(lIters); i32c(1); e(0x6a); ltee(lIters); i32c(1023); e(0x71, 0x45, 0x04, VOID)
        emitPc(ins); lget(0); callF(imp.pollInt)
        e(0x0d, ...uleb(brExc + extraD + 1), 0x0b)
      }
      i32c(targetBi); lset(lPc)
      e(0x0c, ...uleb(brDispatch + extraD))
    }
    const emitBoolTest = (valLoc, extraD = 0) => {
      lget(valLoc); i64c(32, 0); e(0x88, 0xa7); i32c(JS_UNDEF_HI); e(0x4d, 0x04, I32)
      lget(valLoc); e(0xa7); i32c(0); e(0x47, 0x05)
      lget(0); lget(valLoc); callF(imp.toBool); e(0x0b)
      ltee(lI32A); i32c(0); e(0x48, 0x0d, ...uleb(brExc + extraD)); lget(lI32A)
    }

    let terminated = false
    for (let ii = blk.start; ii < blk.end; ii++) {
      const ins = loopInsns[ii]
      const sp = spAt[ii]
      if (sp < 0) { terminated = true; break }
      const n = ins.name
      if (SETS_PC.has(n)) emitPc(ins)
      const checkInit = vi => {
        lget(varLocs.get(vi)); i64c(0, JS_UNINIT_HI); e(0x51, 0x04, VOID)
        emitPc(ins); lget(0); lget(lFunc); i32c(vi); callF(imp.throwUninit)
        e(0x0c, ...uleb(brExc + 1), 0x0b)
      }

      if (n === 'nop') continue
      else if (n === 'push_i32' || n === 'push_i8' || n === 'push_i16') { emitIntConst(ins.operand); lset(stkLocs[sp]) }
      else if (n === 'push_minus1') { emitIntConst(-1); lset(stkLocs[sp]) }
      else if (n.startsWith('push_') && n.length === 6 && n[5] >= '0' && n[5] <= '7') { emitIntConst(Number(n[5])); lset(stkLocs[sp]) }
      else if (n === 'undefined') { emitUndef(); lset(stkLocs[sp]) }
      else if (n === 'null') { emitNull(); lset(stkLocs[sp]) }
      else if (n === 'push_false') { emitBoolConst(false); lset(stkLocs[sp]) }
      else if (n === 'push_true') { emitBoolConst(true); lset(stkLocs[sp]) }
      else if (n === 'push_empty_string') { lget(0); callF(imp.emptyStr); checkExcVal(); lset(stkLocs[sp]) }
      else if (n === 'push_atom_value') { lget(0); i32c(ins.operand); callF(imp.atomVal); checkExcVal(); lset(stkLocs[sp]) }
      else if (n === 'push_const' || n === 'push_const8') { lget(0); lget(lFunc); i32c(ins.operand); callF(imp.cpool); checkExcVal(); lset(stkLocs[sp]) }
      else if (n === 'push_this') { lget(0); lget(lThis); i32c(isStrict); callF(imp.pushThis); checkExcVal(); lset(stkLocs[sp]) }
      else if (n === 'object') { lget(0); callF(imp.newObj); checkExcVal(); lset(stkLocs[sp]) }
      else if (n === 'array_from') {
        const cnt = ins.operand
        if (cnt > 0) {
          for (let k = 0; k < cnt; k++) { lget(lBuf); popSlot(sp - cnt + k); e(0x37, 0x03, ...uleb(k * 8)) }
          lget(0); i32c(cnt); lget(lBuf); callF(imp.newArr)
        } else { lget(0); i32c(0); i32c(0); callF(imp.newArr) }
        checkExcVal(); lset(stkLocs[sp - cnt])
      } else if (n === 'drop') { emitFreeLoc(stkLocs[sp - 1]); emitUndef(); lset(stkLocs[sp - 1]) }
      else if (n === 'nip') { emitFreeLoc(stkLocs[sp - 2]); popSlot(sp - 1); lset(stkLocs[sp - 2]) }
      else if (n === 'nip1') { emitFreeLoc(stkLocs[sp - 3]); lget(stkLocs[sp - 2]); lset(stkLocs[sp - 3]); popSlot(sp - 1); lset(stkLocs[sp - 2]) }
      else if (n === 'dup') { emitDupLoc(stkLocs[sp - 1]); lset(stkLocs[sp]) }
      else if (n === 'dup1') { lget(stkLocs[sp - 1]); lset(stkLocs[sp]); emitDupLoc(stkLocs[sp - 2]); lset(stkLocs[sp - 1]) }
      else if (n === 'dup2') { emitDupLoc(stkLocs[sp - 2]); lset(stkLocs[sp]); emitDupLoc(stkLocs[sp - 1]); lset(stkLocs[sp + 1]) }
      else if (n === 'dup3') { emitDupLoc(stkLocs[sp - 3]); lset(stkLocs[sp]); emitDupLoc(stkLocs[sp - 2]); lset(stkLocs[sp + 1]); emitDupLoc(stkLocs[sp - 1]); lset(stkLocs[sp + 2]) }
      else if (n === 'insert2') { lget(stkLocs[sp - 1]); lset(stkLocs[sp]); lget(stkLocs[sp - 2]); lset(stkLocs[sp - 1]); emitDupLoc(stkLocs[sp]); lset(stkLocs[sp - 2]) }
      else if (n === 'insert3') { lget(stkLocs[sp - 1]); lset(stkLocs[sp]); lget(stkLocs[sp - 2]); lset(stkLocs[sp - 1]); lget(stkLocs[sp - 3]); lset(stkLocs[sp - 2]); emitDupLoc(stkLocs[sp]); lset(stkLocs[sp - 3]) }
      else if (n === 'insert4') { lget(stkLocs[sp - 1]); lset(stkLocs[sp]); lget(stkLocs[sp - 2]); lset(stkLocs[sp - 1]); lget(stkLocs[sp - 3]); lset(stkLocs[sp - 2]); lget(stkLocs[sp - 4]); lset(stkLocs[sp - 3]); emitDupLoc(stkLocs[sp]); lset(stkLocs[sp - 4]) }
      else if (n === 'perm3') { lget(stkLocs[sp - 2]); lset(lTmpA); lget(stkLocs[sp - 3]); lset(stkLocs[sp - 2]); lget(lTmpA); lset(stkLocs[sp - 3]) }
      else if (n === 'perm4') { lget(stkLocs[sp - 2]); lset(lTmpA); lget(stkLocs[sp - 3]); lset(stkLocs[sp - 2]); lget(stkLocs[sp - 4]); lset(stkLocs[sp - 3]); lget(lTmpA); lset(stkLocs[sp - 4]) }
      else if (n === 'swap') { lget(stkLocs[sp - 2]); lset(lTmpA); lget(stkLocs[sp - 1]); lset(stkLocs[sp - 2]); lget(lTmpA); lset(stkLocs[sp - 1]) }
      else if (n === 'swap2') { lget(stkLocs[sp - 4]); lset(lTmpA); lget(stkLocs[sp - 3]); lset(lTmpB); lget(stkLocs[sp - 2]); lset(stkLocs[sp - 4]); lget(stkLocs[sp - 1]); lset(stkLocs[sp - 3]); lget(lTmpA); lset(stkLocs[sp - 2]); lget(lTmpB); lset(stkLocs[sp - 1]) }
      else if (n === 'rot3l') { lget(stkLocs[sp - 3]); lset(lTmpA); lget(stkLocs[sp - 2]); lset(stkLocs[sp - 3]); lget(stkLocs[sp - 1]); lset(stkLocs[sp - 2]); lget(lTmpA); lset(stkLocs[sp - 1]) }
      else if (n === 'rot3r') { lget(stkLocs[sp - 1]); lset(lTmpA); lget(stkLocs[sp - 2]); lset(stkLocs[sp - 1]); lget(stkLocs[sp - 3]); lset(stkLocs[sp - 2]); lget(lTmpA); lset(stkLocs[sp - 3]) }
      else if (n === 'get_loc0_loc1') { emitDupLoc(varLocs.get(0)); lset(stkLocs[sp]); emitDupLoc(varLocs.get(1)); lset(stkLocs[sp + 1]) }
      else if (n.startsWith('get_loc')) {
        const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
        if (n === 'get_loc_check') checkInit(vi)
        emitDupLoc(varLocs.get(vi)); lset(stkLocs[sp])
      } else if (n.startsWith('put_loc')) {
        const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
        if (n === 'put_loc_check') checkInit(vi)
        popSlot(sp - 1); emitSetOwnedLoc(varLocs.get(vi))
      } else if (n.startsWith('set_loc')) {
        const vi = n.length === 8 && n[7] >= '0' && n[7] <= '3' ? Number(n[7]) : ins.operand
        emitDupLoc(stkLocs[sp - 1]); emitSetOwnedLoc(varLocs.get(vi))
      } else if (n.startsWith('get_arg')) {
        const ai = n.length === 8 ? Number(n[7]) : ins.operand
        emitDupLoc(argLocs.get(ai)); lset(stkLocs[sp])
      } else if (n.startsWith('put_arg')) {
        const ai = n.length === 8 ? Number(n[7]) : ins.operand
        popSlot(sp - 1); emitSetOwnedLoc(argLocs.get(ai))
      } else if (n.startsWith('set_arg')) {
        const ai = n.length === 8 ? Number(n[7]) : ins.operand
        emitDupLoc(stkLocs[sp - 1]); emitSetOwnedLoc(argLocs.get(ai))
      } else if (n.startsWith('get_var_ref')) {
        const ri = n.length === 12 ? Number(n[11]) : ins.operand
        lget(0); lget(lFunc); i32c(ri); callF(imp.getVarRef); lset(stkLocs[sp])
      } else if (n.startsWith('put_var_ref')) {
        const ri = n.length === 12 ? Number(n[11]) : ins.operand
        lget(0); lget(lFunc); i32c(ri); popSlot(sp - 1); callF(imp.setVarRef)
      } else if (n.startsWith('set_var_ref')) {
        const ri = n.length === 12 ? Number(n[11]) : ins.operand
        lget(0); lget(lFunc); i32c(ri); emitDupLoc(stkLocs[sp - 1]); callF(imp.setVarRef)
      } else if (n === 'get_var' || n === 'get_var_undef') {
        lget(0); i32c(ins.operand); i32c(n === 'get_var' ? 1 : 0); callF(imp.getGlobal); checkExcVal(); lset(stkLocs[sp])
      } else if (n === 'put_var' || n === 'put_var_init') {
        lget(0); i32c(ins.operand); popSlot(sp - 1); i32c(n === 'put_var_init' ? 1 : 0); callF(imp.setGlobal); checkExcRc()
      } else if (n === 'make_var_ref') {
        lget(0); i32c(ins.operand); lget(lBuf); callF(imp.makeVarRef); checkExcRc()
        lget(lBuf); e(0x29, 0x03, 0x00); lset(stkLocs[sp])
        lget(lBuf); e(0x29, 0x03, 0x08); lset(stkLocs[sp + 1])
      } else if (n === 'get_ref_value') {
        lget(0); lget(stkLocs[sp - 2]); lget(stkLocs[sp - 1]); callF(imp.getRefVal); checkExcVal(); lset(stkLocs[sp])
      } else if (n === 'put_ref_value') {
        lget(0); popSlot(sp - 3); popSlot(sp - 2); popSlot(sp - 1); i32c(isStrict); callF(imp.putRefVal); checkExcRc()
      } else if (n === 'get_field' || n === 'get_field2') {
        const keep = n === 'get_field2' ? 1 : 0
        lget(0); keep ? lget(stkLocs[sp - 1]) : popSlot(sp - 1); i32c(ins.operand); i32c(keep)
        callF(imp.getProp); checkExcVal(); lset(stkLocs[keep ? sp : sp - 1])
      } else if (n === 'put_field') {
        lget(0); popSlot(sp - 2); popSlot(sp - 1); i32c(ins.operand); i32c(isStrict); callF(imp.setProp); checkExcRc()
      } else if (n === 'define_field') {
        lget(0); lget(stkLocs[sp - 2]); popSlot(sp - 1); i32c(ins.operand); callF(imp.defProp); checkExcRc()
      } else if (n === 'get_array_el' || n === 'get_array_el2') {
        const keep = n === 'get_array_el2' ? 1 : 0
        lget(0); keep ? lget(stkLocs[sp - 2]) : popSlot(sp - 2); popSlot(sp - 1); i32c(keep)
        callF(imp.getElem); checkExcVal(); lset(stkLocs[keep ? sp - 1 : sp - 2])
      } else if (n === 'put_array_el') {
        lget(0); popSlot(sp - 3); popSlot(sp - 2); popSlot(sp - 1); i32c(isStrict); callF(imp.setElem); checkExcRc()
      } else if (n === 'define_array_el') {
        lget(0); lget(stkLocs[sp - 3]); lget(stkLocs[sp - 2]); popSlot(sp - 1); callF(imp.defArrEl); checkExcRc()
      } else if (n === 'delete') {
        lget(0); popSlot(sp - 2); popSlot(sp - 1); callF(imp.opDelete); checkExcVal(); lset(stkLocs[sp - 2])
      } else if (n === 'get_length') {
        lget(0); popSlot(sp - 1); callF(imp.getLen); checkExcVal(); lset(stkLocs[sp - 1])
      } else if (n === 'to_object') {
        lget(0); popSlot(sp - 1); callF(imp.toObj); checkExcVal(); lset(stkLocs[sp - 1])
      } else if (n === 'to_propkey') {
        lget(0); popSlot(sp - 1); callF(imp.toPropKey); checkExcVal(); lset(stkLocs[sp - 1])
      } else if (n === 'to_propkey2') {
        lget(stkLocs[sp - 2]); i64c(32, 0); e(0x88, 0xa7); ltee(lI32A); i32c(JS_UNDEF_HI); e(0x46)
        lget(lI32A); i32c(JS_NULL_HI); e(0x46, 0x72, 0x04, VOID)
        lget(0); callF(imp.throwNoProp); e(0x0c, ...uleb(brExc + 1), 0x0b)
        lget(0); popSlot(sp - 1); callF(imp.toPropKey); checkExcVal(); lset(stkLocs[sp - 1])
      } else if (n === 'inc_loc' || n === 'dec_loc') {
        const vl = varLocs.get(ins.operand), isInc = n === 'inc_loc'
        lget(vl); i64c(32, 0); e(0x88, 0x50)
        lget(vl); e(0xa7); i32c(isInc ? 2147483647 : -2147483648); e(0x47, 0x71, 0x04, VOID)
        lget(vl); e(0xa7); i32c(isInc ? 1 : -1); e(0x6a, 0xad); lset(vl)
        e(0x05)
        emitPc(ins); lget(0); emitDupLoc(vl); i32c(OPCODE_BY_NAME[isInc ? 'inc' : 'dec']); callF(imp.unary)
        checkExcVal(1); emitSetOwnedLoc(vl); e(0x0b)
      } else if (n === 'add_loc') {
        const vl = varLocs.get(ins.operand)
        popSlot(sp - 1); lset(lTmpB)
        lget(vl); lget(lTmpB); e(0x84); i64c(32, 0); e(0x88, 0x50, 0x04, VOID)
        lget(vl); e(0xa7, 0xac); lget(lTmpB); e(0xa7, 0xac, 0x7c); ltee(lTmpC)
        e(0xa7, 0xac); lget(lTmpC); e(0x51, 0x04, VOID)
        lget(lTmpC); e(0xa7, 0xad); lset(vl)
        e(0x05)
        lget(0); emitDupLoc(vl); lget(lTmpB); callF(imp.add); checkExcVal(2); emitSetOwnedLoc(vl)
        e(0x0b, 0x05)
        emitPc(ins); lget(0); emitDupLoc(vl); lget(lTmpB); callF(imp.add); checkExcVal(1); emitSetOwnedLoc(vl)
        e(0x0b)
      } else if (n === 'add' || n === 'sub' || n === 'mul') {
        popSlot(sp - 1); lset(lTmpB); popSlot(sp - 2); lset(lTmpA)
        lget(lTmpA); lget(lTmpB); e(0x84); i64c(32, 0); e(0x88, 0x50, 0x04, I64)
        lget(lTmpA); e(0xa7, 0xac); lget(lTmpB); e(0xa7, 0xac, n === 'add' ? 0x7c : n === 'sub' ? 0x7d : 0x7e); ltee(lTmpC)
        e(0xa7, 0xac); lget(lTmpC); e(0x51)
        if (n === 'mul') {
          lget(lTmpC); e(0x50); lget(lTmpA); e(0xa7); lget(lTmpB); e(0xa7, 0x72); i32c(0); e(0x48, 0x71, 0x45, 0x71)
        }
        e(0x04, I64); lget(lTmpC); e(0xa7, 0xad); e(0x05)
        lget(0); lget(lTmpA); lget(lTmpB)
        if (n === 'add') callF(imp.add); else { i32c(ins.op); callF(imp.arith) }
        checkExcVal(2); e(0x0b, 0x05)
        emitPc(ins); lget(0); lget(lTmpA); lget(lTmpB)
        if (n === 'add') callF(imp.add); else { i32c(ins.op); callF(imp.arith) }
        checkExcVal(1); e(0x0b); lset(stkLocs[sp - 2])
      } else if (n === 'div' || n === 'mod' || n === 'pow') {
        lget(0); popSlot(sp - 2); popSlot(sp - 1); i32c(ins.op); callF(imp.arith); checkExcVal(); lset(stkLocs[sp - 2])
      } else if (n === 'shl' || n === 'sar' || n === 'shr' || n === 'and' || n === 'xor' || n === 'or') {
        popSlot(sp - 1); lset(lTmpB); popSlot(sp - 2); lset(lTmpA)
        lget(lTmpA); lget(lTmpB); e(0x84); i64c(32, 0); e(0x88, 0x50)
        if (n === 'shr') { lget(lTmpA); e(0xa7); i32c(-1); e(0x4a, 0x71) }
        e(0x04, I64)
        lget(lTmpA); e(0xa7); lget(lTmpB); e(0xa7, { shl: 0x74, sar: 0x75, shr: 0x76, and: 0x71, xor: 0x73, or: 0x72 }[n], 0xad)
        e(0x05); emitPc(ins); lget(0); lget(lTmpA); lget(lTmpB); i32c(ins.op); callF(imp.logic); checkExcVal(1)
        e(0x0b); lset(stkLocs[sp - 2])
      } else if (n === 'lt' || n === 'lte' || n === 'gt' || n === 'gte' ||
                 n === 'eq' || n === 'neq' || n === 'strict_eq' || n === 'strict_neq') {
        popSlot(sp - 1); lset(lTmpB); popSlot(sp - 2); lset(lTmpA)
        const cmpOp = { lt: 0x48, lte: 0x4c, gt: 0x4a, gte: 0x4e, eq: 0x46, neq: 0x47, strict_eq: 0x46, strict_neq: 0x47 }[n]
        lget(lTmpA); lget(lTmpB); e(0x84); i64c(32, 0); e(0x88, 0x50, 0x04, I64)
        lget(lTmpA); e(0xa7); lget(lTmpB); e(0xa7, cmpOp, 0xad); i64c(0, 1); e(0x84, 0x05)
        emitPc(ins); lget(0); lget(lTmpA); lget(lTmpB)
        if (n === 'eq' || n === 'neq') { i32c(n === 'neq' ? 1 : 0); callF(imp.eq) }
        else if (n === 'strict_eq' || n === 'strict_neq') { i32c(n === 'strict_neq' ? 1 : 0); callF(imp.strictEq) }
        else { i32c(ins.op); callF(imp.rel) }
        checkExcVal(1); e(0x0b); lset(stkLocs[sp - 2])
      } else if (n === 'in') { lget(0); popSlot(sp - 2); popSlot(sp - 1); callF(imp.opIn); checkExcVal(); lset(stkLocs[sp - 2]) }
      else if (n === 'instanceof') { lget(0); popSlot(sp - 2); popSlot(sp - 1); callF(imp.opInstanceof); checkExcVal(); lset(stkLocs[sp - 2]) }
      else if (n === 'neg' || n === 'plus' || n === 'inc' || n === 'dec' || n === 'not' || n === 'typeof') {
        lget(0); popSlot(sp - 1); i32c(ins.op); callF(imp.unary); checkExcVal(); lset(stkLocs[sp - 1])
      } else if (n === 'post_inc' || n === 'post_dec') {
        const isInc = n === 'post_inc'
        popSlot(sp - 1); lset(lTmpA)
        lget(lTmpA); i64c(32, 0); e(0x88, 0x50); lget(lTmpA); e(0xa7); i32c(isInc ? 2147483647 : -2147483648); e(0x47, 0x71, 0x04, VOID)
        lget(lTmpA); lset(stkLocs[sp - 1]); lget(lTmpA); e(0xa7); i32c(isInc ? 1 : -1); e(0x6a, 0xad); lset(stkLocs[sp])
        e(0x05)
        emitPc(ins); lget(0); lget(lTmpA); callF(imp.toNumeric); checkExcVal(1); lset(stkLocs[sp - 1])
        lget(0); emitDupLoc(stkLocs[sp - 1]); i32c(OPCODE_BY_NAME[isInc ? 'inc' : 'dec']); callF(imp.unary); checkExcVal(1); lset(stkLocs[sp])
        e(0x0b)
      } else if (n === 'lnot') {
        popSlot(sp - 1); lset(lTmpA); emitBoolTest(lTmpA); e(0x45, 0xad); i64c(0, 1); e(0x84); lset(stkLocs[sp - 1])
      } else if (n === 'is_undefined' || n === 'is_null' || n === 'is_undefined_or_null') {
        popSlot(sp - 1); lset(lTmpA)
        lget(lTmpA); i64c(32, 0); e(0x88, 0xa7); ltee(lI32A)
        if (n === 'is_undefined') { i32c(JS_UNDEF_HI); e(0x46) }
        else if (n === 'is_null') { i32c(JS_NULL_HI); e(0x46) }
        else { i32c(JS_UNDEF_HI); e(0x46); lget(lI32A); i32c(JS_NULL_HI); e(0x46, 0x72) }
        lset(lI32B); emitFreeLoc(lTmpA); lget(lI32B); e(0xad); i64c(0, 1); e(0x84); lset(stkLocs[sp - 1])
      } else if (n === 'typeof_is_undefined' || n === 'typeof_is_function') {
        lget(0); popSlot(sp - 1); i32c(n === 'typeof_is_undefined' ? 0 : 1); callF(imp.typeofIs); e(0xad); i64c(0, 1); e(0x84); lset(stkLocs[sp - 1])
      } else if (n === 'call' || n === 'call0' || n === 'call1' || n === 'call2' || n === 'call3' || n === 'call_method') {
        const isMethod = n === 'call_method'
        const argc = n.startsWith('call') && n.length === 5 ? Number(n[4]) : ins.operand
        const base = sp - argc - (isMethod ? 2 : 1)
        if (argc > 0) {
          for (let k = 0; k < argc; k++) { lget(lBuf); popSlot(sp - argc + k); e(0x37, 0x03, ...uleb(k * 8)) }
          lget(0); popSlot(isMethod ? base + 1 : base); if (isMethod) popSlot(base); else emitUndef()
          i32c(argc); lget(lBuf); callF(imp.call)
        } else {
          lget(0); popSlot(isMethod ? base + 1 : base); if (isMethod) popSlot(base); else emitUndef()
          i32c(0); i32c(0); callF(imp.call)
        }
        checkExcVal(); lset(stkLocs[base])
      } else if (n === 'call_constructor') {
        const argc = ins.operand, base = sp - argc - 2
        if (argc > 0) {
          for (let k = 0; k < argc; k++) { lget(lBuf); popSlot(sp - argc + k); e(0x37, 0x03, ...uleb(k * 8)) }
          lget(0); popSlot(base); popSlot(base + 1); i32c(argc); lget(lBuf); callF(imp.callCtor)
        } else { lget(0); popSlot(base); popSlot(base + 1); i32c(0); i32c(0); callF(imp.callCtor) }
        checkExcVal(); lset(stkLocs[base])
      } else if (n === 'goto' || n === 'goto8' || n === 'goto16') {
        emitJumpTo(ins.target, ins); terminated = true
      } else if (n === 'if_false' || n === 'if_false8' || n === 'if_true' || n === 'if_true8') {
        const jumpOnTrue = n === 'if_true' || n === 'if_true8'
        popSlot(sp - 1); lset(lTmpA); emitBoolTest(lTmpA)
        if (!jumpOnTrue) e(0x45)
        e(0x04, VOID); emitJumpTo(ins.target, ins, 1); e(0x0b)
      } else if (n === 'throw') {
        lget(0); popSlot(sp - 1); callF(imp.throwVal); e(0x1a, 0x0c, ...uleb(brExc)); terminated = true
      } else {
        throw new Error('JS_JIT_OSR: unimplemented ' + n)
      }
    }
    if (!terminated) {
      if (bi + 1 < N) { i32c(bi + 1); lset(lPc); e(0x0c, ...uleb(brDispatch)) }
      else e(0x0c, ...uleb(brExit))
    }
  }

  e(0x0b) // end $dispatch
  e(0x0b) // end $exc
  i32c(-1); lset(lStatus)
  e(0x0b) // end $exit

  // Write back modified locals/args (moving ownership to frame buffers), free unmodified copies & live stack slots
  for (const [ai, loc] of argLocs) {
    if (refArgs.get(ai).written) {
      i32c(ai); lget(3); e(0x48, 0x04, VOID)
      lget(4); e(0x29, 0x03, ...uleb(ai * 8)); lset(lTmpA); emitFreeLoc(lTmpA)
      lget(4); lget(loc); e(0x37, 0x03, ...uleb(ai * 8))
      e(0x05); emitFreeLoc(loc); e(0x0b)
    } else emitFreeLoc(loc)
  }
  for (const [vi, loc] of varLocs) {
    if (refVars.get(vi).written) {
      lget(5); e(0x29, 0x03, ...uleb(vi * 8)); lset(lTmpA); emitFreeLoc(lTmpA)
      lget(5); lget(loc); e(0x37, 0x03, ...uleb(vi * 8))
    } else emitFreeLoc(loc)
  }
  for (let i = 0; i < maxSp; i++) emitFreeLoc(stkLocs[i])

  lget(7); lget(lIters); e(0x36, 0x02, 0x00)
  lget(lStatus)
  m.defineFunc(entryIdx, extra, code)
  m.exportFunc('jit_osr', entryIdx)
  return m.build(16)
}

// --- Loading ------------------------------------------------------------------

const loaded = new Set()
const osrLoaded = new Set()
/** A process loads up to 1,024 libraries (Chronolog's MAX_LOADED_MODULES). Keep functions (512) and OSR (128) within budget. */
const MAX_LOADED = 512
const MAX_OSR_LOADED = 128
const cache = new Map()
const statsData = { compiled: 0, tier1: 0, tier2: 0, osr: 0, cacheHits: 0, wasmBytes: 0, functions: [], osrLoops: [] }

/**
 * Gives `use` the path of a file with the module, which is there only until `use` has loaded it: what a
 * program finds in /tmp does not depend on what was compiled, nor what runs on what was in /tmp.
 */
function withSo(bytes, use, bucket = loaded) {
  const soPath = `/tmp/.chronolog-jit-${native.sha256(bytes).slice(0, 32)}.so`
  if (bucket.has(soPath)) return use(soPath)
  native.op(2 /* unlink */, soPath)
  if (native.write(soPath, bytes, 0) !== 0) { native.op(2, soPath); return null }
  try {
    const result = use(soPath)
    if (result) bucket.add(soPath)
    return result
  } finally {
    native.op(2, soPath)
  }
}

function compileOsr(fn, targetPc, general) {
  if (osrLoaded.size >= MAX_OSR_LOADED) return false
  try {
    const info = native.jitInspect(fn)
    if (!info || info.funcKind !== 0 || info.varRefCount > 0) return false
    const buf = new Uint8Array(info.bytecode)
    const loop = findOsrLoop(buf, targetPc)
    let bytes = null
    let tier = 1
    try {
      bytes = compileFastOsrToWasm(info, loop, !!general)
    } catch {
      tier = 2
      bytes = compileTier2OsrToWasm(info, loop)
    }
    if (withSo(bytes, soPath => native.jitAttachOsr(fn, targetPc, loop.exitPc, soPath, 'jit_osr'), osrLoaded)) {
      statsData.osr++
      statsData.wasmBytes += bytes.length
      statsData.osrLoops.push({ name: info.name || '<eval>', targetPc, exitPc: loop.exitPc, tier })
      return true
    }
  } catch {
    // Gracefully stay in QuickJS interpreter
  }
  return false
}

// --- Automatic C-level tier-up entrypoint (`JS_CallInternal`) ---------------

/** `general`: only general code (true), only fast code (false), or what is possible. */
function compileBytecode(fn, argHints, general) {
  if (loaded.size >= MAX_LOADED) {
    native.jitSetEnabled(false)
    return false
  }
  try {
    const info = native.jitInspect(fn)
    if (!info || info.funcKind !== 0 || info.varRefCount > 0) return false

    // Try Tier 1 (unboxed fast kernel) first when function is self-contained & args are numeric/TypedArray
    if (!general && info.closureVarCount === 0 && !info.needHomeObject && !info.superAllowed && info.simpleParams) {
      const allT1Args = !argHints || argHints.slice(0, info.argCount).every(t => t === 'f64' || isTypedArray(t))
      if (allT1Args) {
        try {
          const src = info.source || Function.prototype.toString.call(fn)
          const ast = parseFunction(src)
          if (!ast.name && info.name) ast.name = info.name
          const hints = {}
          if (argHints) {
            for (let i = 0; i < ast.params.length && i < argHints.length; i++) {
              if (isTypedArray(argHints[i])) hints[ast.params[i]] = argHints[i]
            }
          }
          const { bytes, specs } = compileAstToWasm([ast], [hints], true)
          if (withSo(bytes, soPath => native.jitAttach(fn, soPath, 'jit_' + specs[0].name))) {
            statsData.compiled++
            statsData.tier1++
            statsData.wasmBytes += bytes.length
            statsData.functions.push({ name: specs[0].name, tier: 1, params: specs[0].paramTypes, return: specs[0].retTy })
            return true
          }
        } catch {
          // Fall through seamlessly to Tier 2 general bytecode compiler!
        }
      }
    }

    if (general === false) return false
    // Tier 2 (General Dynamic QuickJS Bytecode Kernel)
    const bytes = compileBytecodeToWasm(info)
    if (withSo(bytes, soPath => native.jitAttach(fn, soPath, 'jit_bc', true))) {
      statsData.compiled++
      statsData.tier2++
      statsData.wasmBytes += bytes.length
      statsData.functions.push({ name: info.name || '<anonymous>', tier: 2, args: info.argCount, vars: info.varCount })
      return true
    }
  } catch {
    // Gracefully stay in QuickJS interpreter
  }
  return false
}

// --- Explicit Public API (`chronolog.jit` / `node:jit`) ---------------------

function compileGroup(fns, hintsList) {
  const infos = fns.map(fn => native.jitInspect(fn))
  if (infos.includes(null)) throw new Error('JS_JIT_UNSUPPORTED: not a JavaScript function, or built-in functions were replaced')
  const asts = fns.map(fn => parseFunction(Function.prototype.toString.call(fn)))
  const key = asts.map((a, i) => Function.prototype.toString.call(fns[i]) + JSON.stringify(hintsList[i] || {})).join('\0')
  // These names mean something else in a function that closes over variables of that name
  if (infos.some(info => info.closureNames.some(n => n === 'Math' || n === 'NaN' || n === 'Infinity'))) throw new Error('JS_JIT_UNSUPPORTED: Math, NaN or Infinity of its own')
  let entry = cache.get(key)
  if (entry) {
    statsData.cacheHits++
  } else {
    const { bytes, specs } = compileAstToWasm(asts, hintsList)
    entry = { bytes, specs }
    cache.set(key, entry)
    statsData.compiled += fns.length
    statsData.tier1 += fns.length
    statsData.wasmBytes += bytes.length
    for (const s of specs) statsData.functions.push({ name: s.name, tier: 1, params: s.paramTypes, return: s.retTy })
  }
  const { bytes, specs } = entry
  const wrapped = withSo(bytes, soPath => specs.map((s, i) => {
    // [caller, name, function called, ...]: the names must still mean those when it is called
    const calls = reachable(s).flatMap(from => [...from.calls].flatMap(to => [fns[specs.indexOf(from)], to.name, fns[specs.indexOf(to)]]))
    return native.jitBind(soPath, 'jit_' + s.name, fns[i], s.paramTypes.length, calls)
  }))
  if (!wrapped) throw new Error('JS_JIT: /tmp is not writable')
  return wrapped
}

function compile(fn, hints) {
  if (typeof fn !== 'function') throw new TypeError('chronolog.jit.compile expects a function')
  return compileGroup([fn], [hints || {}])[0]
}

function compileAll(obj, hintsMap) {
  const keys = [], fns = [], hints = []
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'function') {
      keys.push(k); fns.push(v); hints.push((hintsMap && hintsMap[k]) || {})
    }
  }
  const compiled = compileGroup(fns, hints)
  const out = { ...obj }
  for (let i = 0; i < keys.length; i++) out[keys[i]] = compiled[i]
  return out
}

function tryCompile(fn, hints) {
  if (typeof fn !== 'function') return fn
  try { return compile(fn, hints) } catch { return fn }
}

const isEnabled = () => native.jitGetEnabled()
const enable = () => native.jitSetEnabled(true)
const disable = () => native.jitSetEnabled(false)

module.exports = {
  compile,
  compileAll,
  tryCompile,
  compileBytecode,
  compileOsr,
  enable,
  disable,
  isEnabled,
  stats: () => ({ ...statsData, functions: [...statsData.functions], osrLoops: [...statsData.osrLoops] }),
  TYPED_KINDS,
}
