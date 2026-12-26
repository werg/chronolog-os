// SPDX-License-Identifier: MIT
// require() and import: Node's built-in modules, files, and packages in node_modules (CommonJS and ES).
const path = load('path')
const fs = load('fs')
const process = globalThis.process

const BUILTINS = {
  assert: () => load('assert'), 'assert/strict': () => load('assert').strict, async_hooks: () => load('async_hooks'), buffer: () => load('buffer'),
  cluster: () => load('net').cluster, console: () => load('extras').console, constants: () => load('constants'), dgram: () => load('net').dgram, diagnostics_channel: () => load('diagnostics_channel'),
  dns: () => load('net').dns, 'dns/promises': () => load('net').dnsPromises, http2: () => load('net').http2, inspector: () => load('net').inspector, 'inspector/promises': () => load('net').inspectorPromises,
  net: () => load('net').net, 'path/win32': () => path.win32, punycode: () => load('punycode'), repl: () => load('repl'), 'stream/web': () => load('webstreams'), sys: () => load('util'), tls: () => load('net').tls,
  trace_events: () => load('net').trace_events, vm: () => load('vm'), wasi: () => load('net').wasi, worker_threads: () => load('worker_threads'), zlib: () => load('zlib'), jit: () => load('jit'),
  child_process: () => load('child_process'), crypto: () => load('crypto'), events: () => load('events').EventEmitter,
  fs: () => fs, 'fs/promises': () => fs.promises, http: () => load('http').http, https: () => load('http').https,
  module: () => Module, os: () => load('os'), path: () => path, 'path/posix': () => path, process: () => process,
  perf_hooks: () => load('perf'), querystring: () => load('querystring'), readline: () => load('readline'), 'readline/promises': () => load('readline').promises,
  stream: () => load('stream'), 'stream/promises': () => load('stream').promises, 'stream/consumers': () => load('stream').consumers,
  string_decoder: () => load('string_decoder'), test: () => load('node_test'), timers: () => load('timers'),
  'timers/promises': () => load('timers').promises, tty: () => load('stdio').tty, url: () => load('url'),
  util: () => load('util'), 'util/types': () => load('util').types, v8: () => load('extras').v8,
}
const builtinName = name => {
  const bare = name.startsWith('node:') ? name.slice(5) : name
  return Object.hasOwn(BUILTINS, bare) && (bare !== 'test' || bare !== name) ? bare : null
}
const unknown = (name, base, code = 'MODULE_NOT_FOUND') => Object.assign(
  new Error(`Cannot find ${code === 'MODULE_NOT_FOUND' ? 'module' : 'package'} '${name}'` + (base ? ` imported from ${base}` : '')), { code })

const isFile = p => fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true
const readJson = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null } }
function asFile(p) {
  for (const candidate of [p, p + '.js', p + '.json', p + '.mjs', p + '.cjs']) if (isFile(candidate)) return candidate
  return null
}
const asDirectory = p => {
  const main = readJson(path.join(p, 'package.json'))?.main
  if (main) {
    const hit = asFile(path.resolve(p, main)) ?? asFile(path.resolve(p, main, 'index'))
    if (hit) return hit
  }
  return asFile(path.join(p, 'index'))
}
const asPath = p => asFile(p) ?? asDirectory(p)

function pick(target, conditions, star) {
  if (typeof target === 'string') return star === undefined ? target : target.replaceAll('*', star)
  if (Array.isArray(target)) {
    for (const item of target) { const hit = pick(item, conditions, star); if (hit) return hit }
  } else if (target) {
    for (const key of Object.keys(target)) {
      if (conditions.includes(key)) { const hit = pick(target[key], conditions, star); if (hit) return hit }
    }
  }
  return null
}
function exportsEntry(exported, subpath, conditions) {
  const bySubpath = exported && typeof exported === 'object' && !Array.isArray(exported) && Object.keys(exported).some(k => k.startsWith('.'))
  return mapEntry(bySubpath ? exported : { '.': exported }, subpath, conditions)
}
/** What a package.json's "exports" or "imports" has for `subpath`. */
function mapEntry(map, subpath, conditions) {
  if (Object.hasOwn(map, subpath)) return pick(map[subpath], conditions)
  for (const key of Object.keys(map)) {
    const at = key.indexOf('*')
    if (at < 0) continue
    const [head, tail] = [key.slice(0, at), key.slice(at + 1)]
    if (subpath.length >= key.length && subpath.startsWith(head) && subpath.endsWith(tail)) {
      return pick(map[key], conditions, subpath.slice(at, subpath.length - tail.length))
    }
  }
  return null
}
function inPackage(dir, subpath, conditions) {
  const manifest = readJson(path.join(dir, 'package.json'))
  if (manifest?.exports !== undefined) {
    const entry = exportsEntry(manifest.exports, subpath ? './' + subpath : '.', conditions)
    return entry ? asFile(path.resolve(dir, entry)) : null
  }
  if (!subpath && manifest?.module && conditions.includes('import')) {
    const hit = asFile(path.resolve(dir, manifest.module))
    if (hit) return hit
  }
  return subpath ? asPath(path.join(dir, subpath)) : asPath(dir)
}

/** `#name`: a file or package that the nearest package.json lists under "imports". */
function resolveOwn(base, name, conditions) {
  for (let dir = path.dirname(path.resolve(base)); ; dir = path.dirname(dir)) {
    const manifest = readJson(path.join(dir, 'package.json'))
    if (manifest) {
      const entry = mapEntry(manifest.imports ?? {}, name, conditions)
      if (entry?.startsWith('./')) { const hit = asFile(path.resolve(dir, entry)); if (hit) return hit }
      else if (entry) return builtinName(entry) ? 'node:' + builtinName(entry) : resolveFile(path.join(dir, 'package.json'), entry, conditions)
      break
    }
    if (dir === '/') break
  }
  throw Object.assign(new TypeError(`Package import specifier "${name}" is not defined imported from ${base}`), { code: 'ERR_PACKAGE_IMPORT_NOT_DEFINED' })
}

let mapped
function resolveFile(base, name, conditions) {
  if (name.startsWith('file://')) name = load('url').fileURLToPath(name)
  if (name === '.' || name === '..' || /^\.{0,2}\//.test(name)) {
    const hit = asPath(path.resolve(path.dirname(base), name))
    if (hit) return hit
    throw unknown(path.resolve(path.dirname(base), name), base)
  }
  if (name.startsWith('#')) return resolveOwn(base, name, conditions)
  mapped ??= JSON.parse(process.env.CHRONOLOG_JS_MODULES || '{}')
  if (Object.hasOwn(mapped, name)) return mapped[name]
  const parts = name.split('/')
  const scoped = name.startsWith('@')
  const packageName = parts.slice(0, scoped ? 2 : 1).join('/')
  const subpath = parts.slice(scoped ? 2 : 1).join('/')
  const roots = []
  for (let dir = path.dirname(path.resolve(base)); ; dir = path.dirname(dir)) {
    roots.push(path.join(dir, 'node_modules', packageName))
    if (dir === '/') break
  }
  roots.push(path.join('/mnt/node_modules', packageName), path.join('/pkg', packageName, 'lib'))
  for (const root of roots) {
    const hit = inPackage(root, subpath, conditions)
    if (hit) return hit
  }
  throw unknown(name, base, conditions.includes('import') ? 'ERR_MODULE_NOT_FOUND' : 'MODULE_NOT_FOUND')
}

/** 'module', 'commonjs' or 'json': by the extension, else the package's "type", else what the source is. */
function kindOf(file, source) {
  if (file.endsWith('.mjs')) return 'module'
  if (file.endsWith('.cjs')) return 'commonjs'
  if (file.endsWith('.json')) return 'json'
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const manifest = readJson(path.join(dir, 'package.json'))
    if (manifest) {
      if (manifest.type === 'module' || manifest.type === 'commonjs') return manifest.type
      break
    }
    if (dir === '/') break
  }
  return native.isModule(source ?? fs.readFileSync(file, 'utf8')) ? 'module' : 'commonjs'
}

/** A CommonJS module. Its loader is Node's, with the parts packages replace: `_extensions` (babel and
 * ts-node put theirs there), `_resolveFilename`, `_load` and `prototype._compile`. */
function Module(id = '', parent) {
  Object.assign(this, { id, path: path.dirname(id), exports: {}, filename: null, loaded: false, children: [], paths: [] })
  Object.defineProperty(this, 'parent', { configurable: true, writable: true, value: parent })
  parent?.children?.push(this)
}
const cache = Object.create(null)
const REQUIRE = ['require', 'node', 'default']
Object.assign(Module.prototype, {
  require(name) {
    if (typeof name !== 'string') throw Object.assign(new TypeError('The "id" argument must be of type string'), { code: 'ERR_INVALID_ARG_TYPE' })
    return Module._load(name, this, false)
  },
  load(file) {
    this.filename = file
    this.paths = Module._nodeModulePaths(path.dirname(file))
    const found = Object.keys(Module._extensions).filter(ext => file.endsWith(ext)).sort((x, y) => y.length - x.length)[0]
    Module._extensions[found ?? '.js'](this, file)
    this.loaded = true
  },
  _compile(source, file) {
    const body = source.startsWith('#!') ? '//' + source : source
    const src = load('jit').isEnabled() ? load('jit').transformSource(body) : body
    const wrapped = Module.wrapper[0] + src + Module.wrapper[1]
    native.compile(wrapped, file).call(this.exports, this.exports, makeRequire(file, this), this, file, path.dirname(file))
  },
  isPreloading: false,
})
function loadFile(file, parent) {
  if (cache[file]) return cache[file].exports
  const module = new Module(file, parent)
  if (!parent) { process.mainModule = module; module.id = '.' }
  cache[file] = module
  try { module.load(file) } catch (error) { delete cache[file]; throw error }
  return module.exports
}
function builtinOf(name) {
  const builtin = builtinName(name)
  if (builtin) return BUILTINS[builtin]()
  if (name.startsWith('node:')) throw Object.assign(new Error(`No such built-in module: ${name}`), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' })
  return undefined
}
function makeRequire(base, parent) {
  parent ??= Object.assign(Object.create(Module.prototype), { id: base, filename: base, path: path.dirname(base), exports: {}, loaded: true, children: [], paths: Module._nodeModulePaths(path.dirname(base)) })
  const require = name => parent.require(name)
  require.resolve = (name, options) => Module._resolveFilename(name, parent, false, options)
  require.resolve.paths = name => builtinName(name) ? null : /^\.{1,2}(\/|$)/.test(name) ? [parent.path] : Module._nodeModulePaths(parent.path)
  require.cache = cache
  require.main = process.mainModule
  require.extensions = Module._extensions
  return require
}
Object.assign(Module, {
  Module, _cache: cache, _pathCache: Object.create(null), globalPaths: [], wrapper: ['(function (exports, require, module, __filename, __dirname) { ', '\n});'],
  wrap: source => Module.wrapper[0] + source + Module.wrapper[1],
  _extensions: {
    __proto__: null,
    '.js'(module, file) {
      const source = fs.readFileSync(file, 'utf8')
      if (kindOf(file, source) === 'module') module.exports = native.requireEsm(file)
      else module._compile(source, file)
    },
    '.json'(module, file) {
      const text = fs.readFileSync(file, 'utf8')
      try { module.exports = JSON.parse(text.replace(/^\ufeff/, '')) } catch (error) { error.message = file + ': ' + error.message; throw error }
    },
    '.node'(module, file) { process.dlopen(module, file) },
  },
  _resolveFilename(name, parent, _isMain, options) {
    if (builtinName(name)) return name
    const base = parent?.filename ?? path.join(process.cwd(), '[eval]')
    if (options?.paths) {
      for (const dir of options.paths) { try { return resolveFile(path.join(path.resolve(dir), '[resolve]'), name, REQUIRE) } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error } }
      throw unknown(name, base)
    }
    return resolveFile(base, name, REQUIRE)
  },
  _load(name, parent) {
    const builtin = builtinOf(name)
    if (builtin !== undefined) return builtin
    const file = Module._resolveFilename(name, parent, false)
    return builtinOf(file) ?? loadFile(file, parent)
  },
  _nodeModulePaths(from) {
    const out = []
    for (let dir = path.resolve(from); ; dir = path.dirname(dir)) { if (path.basename(dir) !== 'node_modules') out.push(path.join(dir, 'node_modules')); if (dir === '/') return out }
  },
  _resolveLookupPaths: (name, parent) => builtinName(name) ? null : Module._nodeModulePaths(parent?.path ?? process.cwd()),
  _findPath(name, paths) { for (const dir of paths ?? []) { const hit = asPath(path.resolve(dir, name)); if (hit) return hit } return false },
  _initPaths() {}, _preloadModules() {},
  createRequire: from => makeRequire(load('url').toPath(from)), builtinModules: Object.keys(BUILTINS), isBuiltin: name => builtinName(name) !== null,
  runMain: (file = process.argv[1]) => loadFile(path.resolve(file)), syncBuiltinESMExports() {}, register() {}, registerHooks: () => ({ deregister() {} }),
  findPackageJSON(name, base) {
    if (base === undefined) { base = name; name = '.' }
    const from = path.resolve(load('url').toPath(base))
    let dir = path.dirname(from)
    if (!name.startsWith('.')) { const wanted = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'); return Module._nodeModulePaths(dir).map(d => path.join(d, wanted, 'package.json')).find(isFile) }
    for (; ; dir = path.dirname(dir)) { if (isFile(path.join(dir, 'package.json'))) return path.join(dir, 'package.json'); if (dir === '/') return undefined }
  },
  constants: { compileCacheStatus: { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2, DISABLED: 3 } }, enableCompileCache: () => ({ status: 3 }), flushCompileCache() {}, getCompileCacheDir: () => undefined,
  findSourceMap: () => undefined, SourceMap: class SourceMap { constructor(payload) { this.payload = payload } findEntry() { return {} } }, getSourceMapsSupport: () => ({ enabled: false, nodeModules: false, generatedCode: false }), setSourceMapsSupport() {},
})
// A program's own first module, where one is an ES module
Module.prototype.constructor = Module

function resolveImport(base, name) {
  const builtin = builtinName(name)
  if (builtin) return 'node:' + builtin
  if (name.startsWith('node:')) throw Object.assign(new Error(`No such built-in module: ${name}`), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' })
  base = base.replace(/^(?:eval at )+/, '') // code made by eval or new Function: from the file that made it
  return resolveFile(base.startsWith('/') ? base : path.resolve(base), name, ['import', 'node', 'default'])
}

const imported = new Map()
Object.defineProperty(globalThis, '__imported', { value: (key, names) => {
  const value = imported.get(key)
  if (!names) return value
  // Reading each export here is not the program's use of it: one that warns when read stays quiet
  const before = process.noDeprecation
  process.noDeprecation = true
  try { return Object.fromEntries(names.map(name => { try { return [name, value[name]] } catch { return [name, undefined] } })) } finally { process.noDeprecation = before }
} })
const RESERVED = new Set(('default await break case catch class const continue debugger delete do else enum export extends false finally for function if ' +
  'import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public arguments eval').split(' '))
/** An ES module that hands on what `value` holds: a built-in, or a CommonJS module. */
function wrapper(key, value) {
  imported.set(key, value)
  const names = value !== null && (typeof value === 'object' || typeof value === 'function')
    ? Object.getOwnPropertyNames(value).filter(n => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(n) && !RESERVED.has(n) && n !== 'm$')
    : []
  if (typeof value === 'function') for (const n of ['length', 'name', 'prototype', 'caller']) { const at = names.indexOf(n); if (at >= 0) names.splice(at, 1) }
  return `const m$ = __imported(${JSON.stringify(key)}); export default m$;` +
    (names.length ? `const {${names.join(',')}} = __imported(${JSON.stringify(key)}, ${JSON.stringify(names)}); export {${names.join(',')}};` : '')
}
function moduleSource(name) {
  if (name.startsWith('node:')) return wrapper(name, BUILTINS[name.slice(5)]())
  let source
  try { source = fs.readFileSync(name, 'utf8') } catch { throw unknown(name, null, 'ERR_MODULE_NOT_FOUND') }
  const kind = kindOf(name, source)
  if (kind === 'module') return load('jit').isEnabled() ? load('jit').transformSource(source) : source
  if (kind === 'json') return 'export default ' + JSON.stringify(JSON.parse(source))
  return wrapper(name, loadFile(name, null))
}

Object.assign(exports, { Module, makeRequire, resolveImport, moduleSource, resolveFile, loadFile, kindOf, asPath, builtinName, BUILTINS })
