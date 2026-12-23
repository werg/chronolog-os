// SPDX-License-Identifier: MIT
// require() and import: Node's built-in modules, files, and packages in node_modules (CommonJS and ES).
const path = load('path')
const fs = load('fs')
const process = globalThis.process

const BUILTINS = {
  assert: () => load('assert'), 'assert/strict': () => load('assert').strict, buffer: () => load('buffer'),
  child_process: () => load('child_process'), crypto: () => load('crypto'), events: () => load('events').EventEmitter,
  fs: () => fs, 'fs/promises': () => fs.promises, http: () => load('http').http, https: () => load('http').http,
  module: () => moduleApi, os: () => load('os'), path: () => path, 'path/posix': () => path, process: () => process,
  perf_hooks: () => load('perf'), querystring: () => load('querystring'), readline: () => load('readline'), 'readline/promises': () => load('readline').promises,
  stream: () => load('stream'), 'stream/promises': () => load('stream').promises, 'stream/consumers': () => load('stream').consumers,
  string_decoder: () => load('string_decoder'), test: () => load('node_test'), timers: () => load('timers'),
  'timers/promises': () => load('timers').promises, tty: () => load('stdio').tty, url: () => load('url'),
  util: () => load('util'), 'util/types': () => load('util').types, v8: () => v8,
}
/** What programs ask of node:v8 here: no snapshot is being built, and flags change nothing. */
const v8 = { startupSnapshot: { isBuildingSnapshot: () => false }, setFlagsFromString() {} }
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

const cache = Object.create(null)
let mainModule
function loadFile(file, parent) {
  if (cache[file]) return cache[file].exports
  const source = fs.readFileSync(file, 'utf8')
  const kind = kindOf(file, source)
  if (kind === 'module') return native.requireEsm(file)
  const module = { id: file, filename: file, path: path.dirname(file), loaded: false, exports: {}, parent, children: [], paths: [] }
  mainModule ??= parent ? undefined : module
  cache[file] = module
  try {
    if (kind === 'json') module.exports = JSON.parse(source)
    else {
      const body = source.startsWith('#!') ? '//' + source : source
      const run = native.compile('(function (exports, require, module, __filename, __dirname) {' + body + '\n})', file)
      run.call(module.exports, module.exports, makeRequire(file, module), module, file, module.path)
    }
  } catch (error) {
    delete cache[file]
    throw error
  }
  module.loaded = true
  return module.exports
}
function makeRequire(base, parent) {
  const resolve = name => builtinName(name) ? name : resolveFile(base, name, ['require', 'node', 'default'])
  const require = name => {
    if (typeof name !== 'string') throw Object.assign(new TypeError('The "id" argument must be of type string'), { code: 'ERR_INVALID_ARG_TYPE' })
    const builtin = builtinName(name)
    if (builtin) return BUILTINS[builtin]()
    if (name.startsWith('node:')) throw Object.assign(new Error(`No such built-in module: ${name}`), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' })
    const file = resolve(name)
    return builtinName(file) ? BUILTINS[builtinName(file)]() : loadFile(file, parent ?? { filename: base })
  }
  require.resolve = resolve
  require.cache = cache
  require.main = mainModule
  return require
}
const moduleApi = { createRequire: from => makeRequire(load('url').toPath(from)), builtinModules: Object.keys(BUILTINS) }

function resolveImport(base, name) {
  const builtin = builtinName(name)
  if (builtin) return 'node:' + builtin
  if (name.startsWith('node:')) throw Object.assign(new Error(`No such built-in module: ${name}`), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' })
  base = base.replace(/^(?:eval at )+/, '') // code made by eval or new Function: from the file that made it
  return resolveFile(base.startsWith('/') ? base : path.resolve(base), name, ['import', 'node', 'default'])
}

const imported = new Map()
Object.defineProperty(globalThis, '__imported', { value: key => imported.get(key) })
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
    (names.length ? `const {${names.join(',')}} = m$; export {${names.join(',')}};` : '')
}
function moduleSource(name) {
  if (name.startsWith('node:')) return wrapper(name, BUILTINS[name.slice(5)]())
  let source
  try { source = fs.readFileSync(name, 'utf8') } catch { throw unknown(name, null, 'ERR_MODULE_NOT_FOUND') }
  const kind = kindOf(name, source)
  if (kind === 'module') return source
  if (kind === 'json') return 'export default ' + JSON.stringify(JSON.parse(source))
  return wrapper(name, makeRequire(name)(name))
}

Object.assign(exports, { makeRequire, resolveImport, moduleSource, resolveFile, loadFile, kindOf, asPath, builtinName, BUILTINS })
