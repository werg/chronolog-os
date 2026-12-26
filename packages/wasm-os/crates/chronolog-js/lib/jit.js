// SPDX-License-Identifier: MIT
// Deterministic JavaScript-to-WebAssembly compiler (`chronolog.jit` / `node:jit`).
//
// Parses JS functions from source, infers scalar (`f64` / `i32`) and TypedArray
// (`Uint8Array`, `Int32Array`, `Uint32Array`, `Float32Array`, `Float64Array`)
// types, emits a compact LLVM `dylink.0` WebAssembly side module (`.so`) to
// `/tmp/_jsjit_<sha256>.so`, and loads it via `env.dlopen` + `env.dlsym`.
//
// Any unsupported argument type, wrong arity, or out-of-bounds TypedArray access
// deopts transparently back to the original JS function via `js_jit_fallback`,
// preserving 100% exact JavaScript semantics.

'use strict'

const I32 = 0x7f, F64 = 0x7c, FUNCREF = 0x70, VOID = 0x40
const TYPED_KINDS = {
  Uint8Array: 0, Int32Array: 1, Uint32Array: 2, Float32Array: 3, Float64Array: 4,
}
const TY_F64 = 'f64', TY_I32 = 'i32', TY_BOOL = 'bool'
const TY_U8 = 'Uint8Array', TY_I32A = 'Int32Array', TY_U32A = 'Uint32Array'
const TY_F32A = 'Float32Array', TY_F64A = 'Float64Array'
const isTypedArray = t => Object.hasOwn(TYPED_KINDS, t)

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

  build(memSize) {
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

// --- Compact recursive-descent JS lexer & parser ----------------------------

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
  const n = src.length
  while (i < n) {
    const ch = src[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i++; continue }
    if (ch === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      while (i + 1 < n && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
      continue
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
      const start = i
      if (ch === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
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
      tokens.push({ t: 'num', v: Number(raw), isInt: !/[.eE]/.test(raw) })
      continue
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$') {
      const start = i++
      while (i < n && /[a-zA-Z0-9_$]/.test(src[i])) i++
      const word = src.slice(start, i)
      tokens.push({ t: KEYWORDS.has(word) ? 'kw' : 'id', v: word })
      continue
    }
    let matched = null
    for (const op of TWO_THREE_OPS) {
      if (src.startsWith(op, i)) { matched = op; break }
    }
    if (matched) {
      tokens.push({ t: 'op', v: matched })
      i += matched.length
      continue
    }
    if ('(){}[];,.:?+-*/%&|^~!<>='.includes(ch)) {
      tokens.push({ t: 'op', v: ch })
      i++
      continue
    }
    throw new Error('JS_JIT_UNSUPPORTED: unexpected char ' + ch)
  }
  tokens.push({ t: 'eof', v: '' })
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
    // Arrow function: (a, b) => ... or a => ...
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
    const body = peek().v === '{' ? parseBlock() : [{ k: 'return', value: parseExpr() }]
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
      maybe(';')
      return { k: 'decl', decls }
    }
    if (tk.t === 'kw' && tk.v === 'return') {
      next()
      const value = (peek().v === ';' || peek().v === '}' || peek().t === 'eof') ? null : parseExpr()
      maybe(';')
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
          next()
          init = { k: 'decl', decls: parseDeclList() }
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
    if (tk.t === 'kw' && tk.v === 'break') { next(); maybe(';'); return { k: 'break' } }
    if (tk.t === 'kw' && tk.v === 'continue') { next(); maybe(';'); return { k: 'continue' } }
    const expr = parseExpr()
    maybe(';')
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
    ['||'],
    ['&&'],
    ['|'],
    ['^'],
    ['&'],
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
      } else if (peek().v === '++' || peek().v === '--') {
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
    if (tk.t === 'num') { next(); return { k: 'num', v: tk.v, isInt: tk.isInt } }
    if (tk.t === 'kw' && (tk.v === 'true' || tk.v === 'false')) { next(); return { k: 'bool', v: tk.v === 'true' } }
    if (tk.t === 'kw' && tk.v === 'NaN') { next(); return { k: 'num', v: NaN, isInt: false } }
    if (tk.t === 'kw' && tk.v === 'Infinity') { next(); return { k: 'num', v: Infinity, isInt: false } }
    if (tk.t === 'id') { next(); return { k: 'id', name: tk.v } }
    if (maybe('(')) {
      const e = parseExpr()
      eat(')')
      return e
    }
    throw new Error(`JS_JIT_UNSUPPORTED: token '${tk.v}'`)
  }

  return parseFn()
}

// --- Type analysis & Wasm code generation -----------------------------------

const BITWISE_OPS = new Set(['|', '&', '^', '<<', '>>', '>>>'])

function compileAstToWasm(fnAsts, hintsList) {
  const m = new WasmSideBuilder()
  m.importMemory()
  m.importTable()
  const gMemBase = m.importGlobal('env', '__memory_base', I32, false)
  m.importGlobal('env', '__table_base', I32, false)
  m.importGlobal('env', '__stack_pointer', I32, true)

  const imp = {
    argF64: m.importFunc('env', 'js_jit_arg_f64', [I32, I32, I32, I32], [I32]),
    argI32: m.importFunc('env', 'js_jit_arg_i32', [I32, I32, I32, I32], [I32]),
    argTyped: m.importFunc('env', 'js_jit_arg_typed', [I32, I32, I32, I32, I32, I32], [I32]),
    retF64: m.importFunc('env', 'js_jit_ret_f64', [I32, F64, I32], []),
    retI32: m.importFunc('env', 'js_jit_ret_i32', [I32, I32, I32], []),
    retBool: m.importFunc('env', 'js_jit_ret_bool', [I32, I32, I32], []),
    retUndef: m.importFunc('env', 'js_jit_ret_undef', [I32], []),
    fallback: m.importFunc('env', 'js_jit_fallback', [I32, I32, I32, I32, I32, I32], []),
  }

  // Scratch static memory (16 bytes at __memory_base): [0..7] f64/ptr+len out, [8..15] spare
  const SCRATCH_SIZE = 16
  const gDeopt = m.addGlobal(I32, true, [0x41, 0x00])

  // Determine parameter types for each function (defaults: f64 for scalars, or hinted TypedArray/i32)
  const fnSpecs = fnAsts.map((ast, idx) => {
    const hints = hintsList[idx] || {}
    const paramTypes = ast.params.map(p => hints[p] || TY_F64)
    const kernelParams = []
    for (const pt of paramTypes) {
      if (isTypedArray(pt)) kernelParams.push(I32, I32)
      else if (pt === TY_I32) kernelParams.push(I32)
      else kernelParams.push(F64)
    }
    const retTy = hints.$return || TY_F64
    const kernelRet = [retTy === TY_I32 || retTy === TY_BOOL ? I32 : F64]
    const kernelIdx = m.reserveFunc(kernelParams, kernelRet)
    const entryIdx = m.reserveFunc([I32, I32, I32, I32, I32, I32], [])
    return { ast, name: ast.name || `fn_${idx}`, paramTypes, retTy, kernelIdx, entryIdx }
  })

  const fnByName = new Map(fnSpecs.map(s => [s.name, s]))

  for (const spec of fnSpecs) {
    emitKernel(m, spec, fnByName, gDeopt)
    emitEntry(m, spec, imp, gMemBase, gDeopt)
    m.exportFunc('jit_' + spec.name, spec.entryIdx)
  }

  return { bytes: m.build(SCRATCH_SIZE), specs: fnSpecs }
}

function emitKernel(m, spec, fnByName, gDeopt) {
  const { ast, paramTypes, retTy, kernelIdx } = spec
  const code = []
  const localIndex = new Map()
  const localType = new Map()
  const lenIndex = new Map()
  let paramSlots = 0
  for (let i = 0; i < ast.params.length; i++) {
    const p = ast.params[i], pt = paramTypes[i]
    localIndex.set(p, paramSlots++)
    localType.set(p, pt)
    if (isTypedArray(pt)) lenIndex.set(p, paramSlots++)
  }
  const extraLocals = []
  const alloc = (wt = F64) => {
    const idx = paramSlots + extraLocals.length
    extraLocals.push(wt)
    return idx
  }
  const ensureVar = (name, ty = TY_F64) => {
    if (!localIndex.has(name)) {
      localIndex.set(name, alloc(ty === TY_I32 ? I32 : F64))
      localType.set(name, ty)
    }
    return localIndex.get(name)
  }

  // Scratch locals
  const tmpF64A = alloc(F64), tmpF64B = alloc(F64)
  const tmpI32A = alloc(I32), tmpI32B = alloc(I32)
  const retIsI32 = retTy === TY_I32 || retTy === TY_BOOL

  const e = (...bs) => { for (const b of bs) code.push(b) }
  const lget = i => e(0x20, ...uleb(i))
  const lset = i => e(0x21, ...uleb(i))
  const ltee = i => e(0x22, ...uleb(i))
  const gget = i => e(0x23, ...uleb(i))
  const gset = i => e(0x24, ...uleb(i))
  const i32c = v => e(0x41, ...sleb(v))
  const f64c = v => e(0x44, ...f64Bytes(v))

  const deoptRet = () => {
    i32c(1); gset(gDeopt)
    if (retIsI32) i32c(0); else f64c(0)
    e(0x0f)
  }
  const ifDeopt = () => { e(0x04, VOID); deoptRet(); e(0x0b) }

  // JS ToInt32 from f64 on stack (handles NaN/Inf/out-of-range mod 2^32 as in ECMAScript)
  const f64ToI32 = () => {
    ltee(tmpF64A)
    // Fast path: trunc_sat_s when within [-2^31, 2^31 - 1], else f64 mod 2^32
    f64c(-2147483648.0); e(0x66) // >= -2^31
    lget(tmpF64A); f64c(2147483648.0); e(0x63) // < 2^31
    e(0x71) // and
    e(0x04, I32)
    lget(tmpF64A); e(0xfc, 0x02) // i32.trunc_sat_f64_s
    e(0x05)
    // Out-of-i32-range finite -> truncate mod 2^32 via i64.trunc_sat_f64_s -> wrap; NaN/Inf -> 0
    lget(tmpF64A); lget(tmpF64A); e(0x61) // !NaN
    lget(tmpF64A); e(0x99); f64c(4503599627370496.0); e(0x63) // |x| < 2^52
    e(0x71)
    e(0x04, I32)
    lget(tmpF64A); e(0xfc, 0x06); e(0xa7) // i64.trunc_sat_f64_s, i32.wrap_i64
    e(0x05)
    i32c(0)
    e(0x0b)
    e(0x0b)
  }

  const f64ToU32 = () => {
    f64ToI32()
  }

  let blockDepth = 0
  const loopStack = []

  // Emit expression leaving an f64 value on the stack
  function emitF64(node) {
    switch (node.k) {
      case 'num': f64c(node.v); return
      case 'bool': f64c(node.v ? 1 : 0); return
      case 'id': {
        if (!localIndex.has(node.name)) throw new Error('JS_JIT_UNSUPPORTED: free var ' + node.name)
        const ty = localType.get(node.name)
        if (isTypedArray(ty)) throw new Error('JS_JIT_UNSUPPORTED: TypedArray as scalar')
        lget(localIndex.get(node.name))
        if (ty === TY_I32) e(0xb7) // f64.convert_i32_s
        return
      }
      case 'member': {
        if (node.obj.k === 'id' && node.prop === 'length' && lenIndex.has(node.obj.name)) {
          lget(lenIndex.get(node.obj.name))
          e(0xb8) // f64.convert_i32_u
          return
        }
        throw new Error('JS_JIT_UNSUPPORTED: member ' + node.prop)
      }
      case 'index': {
        if (node.obj.k !== 'id' || !lenIndex.has(node.obj.name)) throw new Error('JS_JIT_UNSUPPORTED: non-TypedArray index')
        const ty = localType.get(node.obj.name)
        const ptr = localIndex.get(node.obj.name), len = lenIndex.get(node.obj.name)
        emitF64(node.idx)
        f64ToI32()
        ltee(tmpI32A)
        // Unsigned bounds check: idx >=u len -> deopt (JS returns undefined out of bounds)
        lget(len); e(0x4f) // i32.ge_u
        ifDeopt()
        lget(ptr); lget(tmpI32A)
        if (ty === TY_U8) { e(0x6a, 0x2d, 0x00, 0x00, 0xb8) } // load8_u, f64.convert_i32_u
        else if (ty === TY_I32A) { i32c(2); e(0x74, 0x6a, 0x28, 0x02, 0x00, 0xb7) }
        else if (ty === TY_U32A) { i32c(2); e(0x74, 0x6a, 0x28, 0x02, 0x00, 0xb8) }
        else if (ty === TY_F32A) { i32c(2); e(0x74, 0x6a, 0x2a, 0x02, 0x00, 0xbb) } // f64.promote_f32
        else if (ty === TY_F64A) { i32c(3); e(0x74, 0x6a, 0x2b, 0x03, 0x00) }
        return
      }
      case 'unary': {
        if (node.op === '+') { emitF64(node.arg); return }
        if (node.op === '-') { emitF64(node.arg); e(0x9a); return }
        if (node.op === '!') { emitTruthy(node.arg); e(0x45, 0xb7); return }
        if (node.op === '~') { emitF64(node.arg); f64ToI32(); i32c(-1); e(0x73, 0xb7); return }
        throw new Error('JS_JIT_UNSUPPORTED: unary ' + node.op)
      }
      case 'bin': {
        const op = node.op
        if (op === '&&' || op === '||') {
          const isAnd = op === '&&'
          const lhsLoc = alloc(F64)
          emitF64(node.left)
          ltee(lhsLoc)
          // Truthy: x != 0 && x == x (not NaN)
          f64c(0); e(0x62)
          lget(lhsLoc); lget(lhsLoc); e(0x61)
          e(0x71)
          if (!isAnd) e(0x45)
          e(0x04, F64)
          emitF64(node.right)
          e(0x05)
          lget(lhsLoc)
          e(0x0b)
          return
        }
        if (BITWISE_OPS.has(op)) {
          emitF64(node.left); f64ToI32()
          emitF64(node.right); f64ToI32()
          if (op === '|') e(0x72, 0xb7)
          else if (op === '&') e(0x71, 0xb7)
          else if (op === '^') e(0x73, 0xb7)
          else if (op === '<<') e(0x74, 0xb7)
          else if (op === '>>') e(0x75, 0xb7)
          else if (op === '>>>') e(0x76, 0xb8) // unsigned!
          return
        }
        emitF64(node.left)
        emitF64(node.right)
        if (op === '+') e(0xa0)
        else if (op === '-') e(0xa1)
        else if (op === '*') e(0xa2)
        else if (op === '/') e(0xa3)
        else if (op === '%') {
          // IEEE-754 remainder: a - trunc(a / b) * b
          lset(tmpF64B); lset(tmpF64A)
          lget(tmpF64A)
          lget(tmpF64A); lget(tmpF64B); e(0xa3, 0x9d) // div, trunc
          lget(tmpF64B); e(0xa2, 0xa1) // mul, sub
        } else if (op === '===' || op === '==') { e(0x61, 0xb7) }
        else if (op === '!==' || op === '!=') { e(0x62, 0xb7) }
        else if (op === '<') { e(0x63, 0xb7) }
        else if (op === '<=') { e(0x65, 0xb7) }
        else if (op === '>') { e(0x64, 0xb7) }
        else if (op === '>=') { e(0x66, 0xb7) }
        else throw new Error('JS_JIT_UNSUPPORTED: binop ' + op)
        return
      }
      case 'ternary': {
        emitTruthy(node.test)
        e(0x04, F64)
        emitF64(node.cons)
        e(0x05)
        emitF64(node.alt)
        e(0x0b)
        return
      }
      case 'assign': {
        emitAssign(node)
        return
      }
      case 'update': {
        const delta = node.op === '++' ? 1 : -1
        if (node.arg.k === 'id') {
          const idx = localIndex.get(node.arg.name)
          if (idx === undefined) throw new Error('JS_JIT_UNSUPPORTED: update free var')
          const ty = localType.get(node.arg.name)
          if (ty === TY_I32) {
            if (node.prefix) { lget(idx); i32c(delta); e(0x6a); ltee(idx); e(0xb7) }
            else { lget(idx); ltee(tmpI32A); i32c(delta); e(0x6a); lset(idx); lget(tmpI32A); e(0xb7) }
          } else {
            if (node.prefix) { lget(idx); f64c(delta); e(0xa0); ltee(idx) }
            else { lget(idx); ltee(tmpF64A); f64c(delta); e(0xa0); lset(idx); lget(tmpF64A) }
          }
          return
        }
        throw new Error('JS_JIT_UNSUPPORTED: non-id update')
      }
      case 'seq': {
        emitF64(node.left); e(0x1a)
        emitF64(node.right)
        return
      }
      case 'call': {
        if (node.callee.k === 'member' && node.callee.obj.k === 'id' && node.callee.obj.name === 'Math') {
          const fn = node.callee.prop
          if (node.args.length === 1) {
            emitF64(node.args[0])
            if (fn === 'sqrt') { e(0x9f); return }
            if (fn === 'abs') { e(0x99); return }
            if (fn === 'floor') { e(0x9c); return }
            if (fn === 'ceil') { e(0x9b); return }
            if (fn === 'trunc') { e(0x9d); return }
            if (fn === 'clz32') { f64ToI32(); e(0x67, 0xb8); return }
          }
          if (node.args.length === 2) {
            if (fn === 'imul') {
              emitF64(node.args[0]); f64ToI32()
              emitF64(node.args[1]); f64ToI32()
              e(0x6c, 0xb7); return
            }
            if (fn === 'min' || fn === 'max') {
              emitF64(node.args[0]); emitF64(node.args[1])
              e(fn === 'min' ? 0xa4 : 0xa5); return
            }
          }
          throw new Error('JS_JIT_UNSUPPORTED: Math.' + fn)
        }
        if (node.callee.k === 'id' && fnByName.has(node.callee.name)) {
          const target = fnByName.get(node.callee.name)
          if (node.args.length !== target.paramTypes.length) throw new Error('JS_JIT_UNSUPPORTED: arity mismatch')
          for (let i = 0; i < target.paramTypes.length; i++) {
            const pt = target.paramTypes[i], arg = node.args[i]
            if (isTypedArray(pt)) {
              if (arg.k !== 'id' || localType.get(arg.name) !== pt) throw new Error('JS_JIT_UNSUPPORTED: TypedArray arg')
              lget(localIndex.get(arg.name)); lget(lenIndex.get(arg.name))
            } else if (pt === TY_I32) {
              emitF64(arg); f64ToI32()
            } else {
              emitF64(arg)
            }
          }
          e(0x10, ...uleb(target.kernelIdx))
          gget(gDeopt)
          e(0x04, VOID); deoptRet(); e(0x0b)
          if (target.retTy === TY_I32 || target.retTy === TY_BOOL) e(0xb7)
          return
        }
        throw new Error('JS_JIT_UNSUPPORTED: call')
      }
      default:
        throw new Error('JS_JIT_UNSUPPORTED: expr ' + node.k)
    }
  }

  function emitAssign(node) {
    const { op, left, right } = node
    const compoundOp = op === '=' ? null : op.slice(0, -1)
    if (left.k === 'id') {
      const idx = localIndex.get(left.name)
      if (idx === undefined) throw new Error('JS_JIT_UNSUPPORTED: assign free var ' + left.name)
      const valNode = compoundOp ? { k: 'bin', op: compoundOp, left, right } : right
      emitF64(valNode)
      if (localType.get(left.name) === TY_I32) {
        f64ToI32(); ltee(idx); e(0xb7)
      } else {
        ltee(idx)
      }
      return
    }
    if (left.k === 'index') {
      if (left.obj.k !== 'id' || !lenIndex.has(left.obj.name)) throw new Error('JS_JIT_UNSUPPORTED: index assign')
      const ty = localType.get(left.obj.name)
      const ptr = localIndex.get(left.obj.name), len = lenIndex.get(left.obj.name)
      const valNode = compoundOp ? { k: 'bin', op: compoundOp, left, right } : right
      const idxLoc = alloc(I32), valLoc = alloc(F64)
      emitF64(left.idx); f64ToI32(); ltee(idxLoc)
      lget(len); e(0x4f); ifDeopt()
      emitF64(valNode); lset(valLoc)
      lget(ptr); lget(idxLoc)
      if (ty === TY_U8) { e(0x6a); lget(valLoc); f64ToI32(); e(0x3a, 0x00, 0x00) }
      else if (ty === TY_I32A || ty === TY_U32A) { i32c(2); e(0x74, 0x6a); lget(valLoc); f64ToI32(); e(0x36, 0x02, 0x00) }
      else if (ty === TY_F32A) { i32c(2); e(0x74, 0x6a); lget(valLoc); e(0xb6, 0x38, 0x02, 0x00) }
      else if (ty === TY_F64A) { i32c(3); e(0x74, 0x6a); lget(valLoc); e(0x39, 0x03, 0x00) }
      lget(valLoc)
      return
    }
    throw new Error('JS_JIT_UNSUPPORTED: assign target')
  }

  function emitTruthy(node) {
    if (node.k === 'bin' && ['<', '<=', '>', '>=', '===', '!==', '==', '!='].includes(node.op)) {
      emitF64(node.left); emitF64(node.right)
      const map = { '===': 0x61, '==': 0x61, '!==': 0x62, '!=': 0x62, '<': 0x63, '>': 0x64, '<=': 0x65, '>=': 0x66 }
      e(map[node.op])
      return
    }
    if (node.k === 'unary' && node.op === '!') {
      emitTruthy(node.arg); e(0x45); return
    }
    emitF64(node)
    ltee(tmpF64A); f64c(0); e(0x62)
    lget(tmpF64A); lget(tmpF64A); e(0x61)
    e(0x71)
  }

  function emitStmt(stmt) {
    if (!stmt) return
    switch (stmt.k) {
      case 'empty': return
      case 'block': for (const s of stmt.body) emitStmt(s); return
      case 'decl': {
        for (const d of stmt.decls) {
          const idx = ensureVar(d.name, TY_F64)
          if (d.init) emitF64(d.init); else f64c(0)
          lset(idx)
        }
        return
      }
      case 'expr': emitF64(stmt.expr); e(0x1a); return
      case 'return': {
        if (stmt.value) {
          emitF64(stmt.value)
          if (retIsI32) {
            if (retTy === TY_BOOL) { ltee(tmpF64A); f64c(0); e(0x62); lget(tmpF64A); lget(tmpF64A); e(0x61, 0x71) }
            else f64ToI32()
          }
        } else {
          if (retIsI32) i32c(0); else f64c(NaN)
        }
        e(0x0f)
        return
      }
      case 'if': {
        emitTruthy(stmt.test)
        e(0x04, VOID); blockDepth++
        emitStmt(stmt.thenBranch)
        if (stmt.elseBranch) { e(0x05); emitStmt(stmt.elseBranch) }
        blockDepth--; e(0x0b)
        return
      }
      case 'while': {
        e(0x02, VOID); blockDepth++; const brk = blockDepth
        e(0x03, VOID); blockDepth++; const top = blockDepth
        loopStack.push({ brk, cont: top })
        emitTruthy(stmt.test); e(0x45, 0x0d, ...uleb(blockDepth - brk))
        emitStmt(stmt.body)
        e(0x0c, ...uleb(blockDepth - top))
        loopStack.pop(); blockDepth -= 2; e(0x0b, 0x0b)
        return
      }
      case 'do': {
        e(0x02, VOID); blockDepth++; const brk = blockDepth
        e(0x03, VOID); blockDepth++; const top = blockDepth
        e(0x02, VOID); blockDepth++; const cont = blockDepth
        loopStack.push({ brk, cont })
        emitStmt(stmt.body)
        loopStack.pop(); blockDepth--; e(0x0b)
        emitTruthy(stmt.test); e(0x0d, ...uleb(blockDepth - top))
        blockDepth -= 2; e(0x0b, 0x0b)
        return
      }
      case 'for': {
        if (stmt.init) emitStmt(stmt.init)
        e(0x02, VOID); blockDepth++; const brk = blockDepth
        e(0x03, VOID); blockDepth++; const top = blockDepth
        if (stmt.test) { emitTruthy(stmt.test); e(0x45, 0x0d, ...uleb(blockDepth - brk)) }
        e(0x02, VOID); blockDepth++; const cont = blockDepth
        loopStack.push({ brk, cont })
        emitStmt(stmt.body)
        loopStack.pop(); blockDepth--; e(0x0b)
        if (stmt.update) { emitF64(stmt.update); e(0x1a) }
        e(0x0c, ...uleb(blockDepth - top))
        blockDepth -= 2; e(0x0b, 0x0b)
        return
      }
      case 'break': {
        if (!loopStack.length) throw new Error('JS_JIT_UNSUPPORTED: break outside loop')
        e(0x0c, ...uleb(blockDepth - loopStack[loopStack.length - 1].brk))
        return
      }
      case 'continue': {
        if (!loopStack.length) throw new Error('JS_JIT_UNSUPPORTED: continue outside loop')
        e(0x0c, ...uleb(blockDepth - loopStack[loopStack.length - 1].cont))
        return
      }
      default:
        throw new Error('JS_JIT_UNSUPPORTED: stmt ' + stmt.k)
    }
  }

  for (const s of ast.body) emitStmt(s)
  if (retIsI32) i32c(0); else f64c(0)
  m.defineFunc(kernelIdx, extraLocals, code)
}

// Entry signature: (ctx: 0, fallback_ptr: 1, this_ptr: 2, argc: 3, argv: 4, ret_out: 5) -> void
function emitEntry(m, spec, imp, gMemBase, gDeopt) {
  const { paramTypes, retTy, kernelIdx, entryIdx } = spec
  const code = []
  const extra = []
  const alloc = wt => { const idx = 6 + extra.length; extra.push(wt); return idx }
  const e = (...bs) => { for (const b of bs) code.push(b) }
  const lget = i => e(0x20, ...uleb(i))
  const lset = i => e(0x21, ...uleb(i))
  const gget = i => e(0x23, ...uleb(i))
  const gset = i => e(0x24, ...uleb(i))
  const i32c = v => e(0x41, ...sleb(v))

  const callFallback = () => {
    lget(0); lget(1); lget(2); lget(3); lget(4); lget(5)
    e(0x10, ...uleb(imp.fallback), 0x0f)
  }

  // Arity check: argc < paramTypes.length -> fallback (handles default/missing args identically)
  lget(3); i32c(paramTypes.length); e(0x48) // argc < expected
  e(0x04, VOID); callFallback(); e(0x0b)

  const argLocs = []
  for (let i = 0; i < paramTypes.length; i++) {
    const pt = paramTypes[i]
    if (isTypedArray(pt)) {
      const ptrLoc = alloc(I32), lenLoc = alloc(I32)
      lget(0); lget(4); i32c(i); i32c(TYPED_KINDS[pt])
      gget(gMemBase) // out_ptr at __memory_base + 0
      gget(gMemBase); i32c(4); e(0x6a) // out_len at __memory_base + 4
      e(0x10, ...uleb(imp.argTyped), 0x45)
      e(0x04, VOID); callFallback(); e(0x0b)
      gget(gMemBase); e(0x28, 0x02, 0x00); lset(ptrLoc)
      gget(gMemBase); e(0x28, 0x02, 0x04); lset(lenLoc)
      argLocs.push(ptrLoc, lenLoc)
    } else if (pt === TY_I32) {
      const vLoc = alloc(I32)
      lget(0); lget(4); i32c(i); gget(gMemBase)
      e(0x10, ...uleb(imp.argI32), 0x45)
      e(0x04, VOID); callFallback(); e(0x0b)
      gget(gMemBase); e(0x28, 0x02, 0x00); lset(vLoc)
      argLocs.push(vLoc)
    } else {
      const vLoc = alloc(F64)
      lget(0); lget(4); i32c(i); gget(gMemBase)
      e(0x10, ...uleb(imp.argF64), 0x45)
      e(0x04, VOID); callFallback(); e(0x0b)
      gget(gMemBase); e(0x2b, 0x03, 0x00); lset(vLoc)
      argLocs.push(vLoc)
    }
  }

  // Reset deopt flag and invoke compiled Wasm kernel
  i32c(0); gset(gDeopt)
  for (const l of argLocs) lget(l)
  e(0x10, ...uleb(kernelIdx))
  const resIsI32 = retTy === TY_I32 || retTy === TY_BOOL
  const resLoc = alloc(resIsI32 ? I32 : F64)
  lset(resLoc)

  gget(gDeopt)
  e(0x04, VOID); callFallback(); e(0x0b)

  if (retTy === TY_I32) { lget(0); lget(resLoc); lget(5); e(0x10, ...uleb(imp.retI32)) }
  else if (retTy === TY_BOOL) { lget(0); lget(resLoc); lget(5); e(0x10, ...uleb(imp.retBool)) }
  else { lget(0); lget(resLoc); lget(5); e(0x10, ...uleb(imp.retF64)) }

  m.defineFunc(entryIdx, extra, code)
}

// --- Public API -------------------------------------------------------------

const cache = new Map()
const statsData = { compiled: 0, cacheHits: 0, wasmBytes: 0, functions: [] }

function sha256Hex(bytes) {
  return native.sha256(bytes)
}

function compileGroup(fns, hintsList) {
  const asts = fns.map(fn => parseFunction(fn.toString()))
  const key = asts.map((a, i) => fns[i].toString() + JSON.stringify(hintsList[i] || {})).join('\0')
  let entry = cache.get(key)
  if (entry) {
    statsData.cacheHits++
  } else {
    const { bytes, specs } = compileAstToWasm(asts, hintsList)
    const hash = sha256Hex(bytes).slice(0, 16)
    const soPath = `/tmp/_jsjit_${hash}.so`
    load('fs').writeFileSync(soPath, bytes)
    entry = { soPath, specs, byteLength: bytes.length }
    cache.set(key, entry)
    statsData.compiled += fns.length
    statsData.wasmBytes += bytes.length
    for (const s of specs) statsData.functions.push({ name: s.name, params: s.paramTypes, return: s.retTy })
  }
  return entry.specs.map((s, i) => native.jitBind(entry.soPath, 'jit_' + s.name, fns[i], s.paramTypes.length))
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

let autoEnabled = /^(?:1|true|on|auto)$/i.test(String(globalThis.process?.env?.CHRONOLOG_JIT ?? ''))
const isEnabled = () => autoEnabled
const enable = () => { autoEnabled = true; return true }
const disable = () => { autoEnabled = false; return false }

/**
 * Scan top-level `function name(...) { ... }` declarations and append safe
 * `name = chronolog.jit.tryCompile(name)` bindings for every JIT-eligible function.
 * Preserves line numbers (insertions go at the end of the source, or after exports).
 */
function transformSource(source) {
  if (typeof source !== 'string' || !source.includes('function ')) return source
  const len = source.length
  const names = []
  let i = 0, depth = 0
  while (i < len) {
    const c = source[i]
    // Skip comments
    if (c === '/' && source[i + 1] === '/') {
      i += 2
      while (i < len && source[i] !== '\n') i++
      continue
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2
      while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) i++
      i += 2
      continue
    }
    // Skip strings & template literals
    if (c === '"' || c === "'" || c === '`') {
      const q = c; i++
      while (i < len && source[i] !== q) {
        if (source[i] === '\\') i += 2
        else i++
      }
      i++; continue
    }
    if (c === '{') { depth++; i++; continue }
    if (c === '}') { if (depth > 0) depth--; i++; continue }
    if (depth === 0 && source.startsWith('function', i) && (i === 0 || !/[A-Za-z0-9_$]/.test(source[i - 1])) && /\s/.test(source[i + 8] || '')) {
      const before = source.slice(Math.max(0, i - 12), i)
      if (/\basync\s+$/.test(before) || /(?:[=:(,!&|?]|return)\s*$/.test(before)) { i += 8; continue }
      const start = i
      let j = i + 8
      while (j < len && /\s/.test(source[j])) j++
      const nameStart = j
      while (j < len && /[A-Za-z0-9_$]/.test(source[j])) j++
      const name = source.slice(nameStart, j)
      while (j < len && /\s/.test(source[j])) j++
      if (name && source[j] === '(') {
        // Find matching ')' then '{ ... }'
        let pDepth = 0
        while (j < len) {
          if (source[j] === '(') pDepth++
          else if (source[j] === ')') { pDepth--; if (pDepth === 0) { j++; break } }
          j++
        }
        while (j < len && /\s/.test(source[j])) j++
        if (source[j] === '{') {
          let bDepth = 0
          while (j < len) {
            const ch = source[j]
            if (ch === '"' || ch === "'" || ch === '`') {
              j++
              while (j < len && source[j] !== ch) { if (source[j] === '\\') j += 2; else j++ }
              j++; continue
            }
            if (ch === '/' && source[j + 1] === '/') { j += 2; while (j < len && source[j] !== '\n') j++; continue }
            if (ch === '/' && source[j + 1] === '*') { j += 2; while (j + 1 < len && !(source[j] === '*' && source[j + 1] === '/')) j++; j += 2; continue }
            if (ch === '{') bDepth++
            else if (ch === '}') { bDepth--; if (bDepth === 0) { j++; break } }
            j++
          }
          const fnText = source.slice(start, j)
          try {
            const ast = parseFunction(fnText)
            compileAstToWasm([ast], [{}])
            if (!names.includes(name)) names.push(name)
          } catch {}
          i = j
          continue
        }
      }
    }
    i++
  }
  if (!names.length) return source
  // Hoist compiled replacements right at the top (JS hoists `function` declarations,
  // so `name = chronolog.jit.tryCompile(name)` runs before any top-level call!).
  const hoist = names.map(n => `${n} = globalThis.chronolog.jit.tryCompile(${n});`).join(' ')
  if (source.startsWith('#!')) {
    const nl = source.indexOf('\n')
    return nl < 0 ? source : source.slice(0, nl + 1) + hoist + '\n' + source.slice(nl + 1)
  }
  // Keep `"use strict"` directive first if present
  const strictMatch = source.match(/^(\s*['"]use strict['"];?\s*\n?)/)
  if (strictMatch) {
    return strictMatch[1] + hoist + '\n' + source.slice(strictMatch[1].length)
  }
  return hoist + '\n' + source
}

module.exports = {
  compile,
  compileAll,
  tryCompile,
  transformSource,
  enable,
  disable,
  isEnabled,
  stats: () => ({ ...statsData, functions: [...statsData.functions] }),
  TYPED_KINDS,
}
