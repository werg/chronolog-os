// SPDX-License-Identifier: MIT
// The command line: -e, -p, -c, --test, a script file, a program on stdin, or a prompt on a terminal.
const process = globalThis.process

const fail = text => { native.write(2, text + '\n'); native.exit(1) }

// Each name is read and compiled when the program first uses it.
function later(name, get) {
  if (Object.hasOwn(globalThis, name)) return
  const keep = value => { Object.defineProperty(globalThis, name, { configurable: true, writable: true, value }) }
  Object.defineProperty(globalThis, name, { configurable: true, get: () => { const value = get(); keep(value); return value }, set: keep })
}
function globals(name) {
  const module = new (load('modules').Module)(name)
  Object.assign(module, { filename: process.cwd() + '/' + name, paths: load('modules').Module._nodeModulePaths(process.cwd()) })
  Object.assign(globalThis, { module, exports: module.exports, __filename: name, __dirname: '.' })
  later('require', () => load('modules').makeRequire(process.cwd() + '/' + name, module))
  // As in Node's REPL and -e, the built-in modules are there by their names.
  for (const builtin of ['assert', 'async_hooks', 'buffer', 'child_process', 'diagnostics_channel', 'dns', 'events', 'http', 'https', 'net', 'os', 'perf_hooks', 'punycode', 'stream', 'string_decoder', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib',
    'querystring', 'readline', 'fs', 'path']) {
    later(builtin, () => load('modules').BUILTINS[builtin]())
  }
}

function evaluate(code, print, asModule) {
  const at = process.cwd() + '/[eval]'
  globals('[eval]')
  const src = load('jit').isEnabled() ? load('jit').transformSource(code) : code
  if (asModule || (!print && native.isModule(code))) {
    internal.setMain(native.runModule(src, at))
    return true
  }
  const value = native.compile(src, at)
  if (print) native.write(1, (typeof value === 'string' ? value : load('inspect').inspect(value)) + '\n')
  return false
}

function run(file) {
  const path = load('path')
  const modules = load('modules')
  const at = path.resolve(file)
  const found = modules.asPath(at)
  if (!found) fail(`node:internal/modules: Error: Cannot find module '${at}'\n    code: 'MODULE_NOT_FOUND'`)
  process.argv[1] = found
  const fs = load('fs')
  const source = fs.readFileSync(found, 'utf8')
  if (modules.kindOf(found, source) === 'module') {
    const src = load('jit').isEnabled() ? load('jit').transformSource(source) : source
    internal.setMain(native.runModule(src, found))
    return true
  }
  modules.loadFile(found)
  return false
}

const isTest = (name, inTestDir) => /(^|[._-])test\.[cm]?js$|^test-.*\.[cm]?js$/.test(name) || inTestDir && /\.[cm]?js$/.test(name)
function discover(roots) {
  const path = load('path')
  const fs = load('fs')
  const found = []
  const walk = (dir, inTest) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (name === 'node_modules' || name.startsWith('.')) continue
      const at = path.join(dir, name)
      const stat = fs.statSync(at, { throwIfNoEntry: false })
      if (stat?.isDirectory()) walk(at, inTest || name === 'test')
      else if (stat && isTest(name, inTest)) found.push(at)
    }
  }
  for (const root of roots.length ? roots : ['.']) {
    const at = path.resolve(root)
    const stat = fs.statSync(at, { throwIfNoEntry: false })
    if (stat?.isDirectory()) walk(at, path.basename(at) === 'test')
    else if (stat) found.push(at)
    else fail(`Could not find '${root}'`)
  }
  return found
}

function main(args) {
  let asModule = false, testing = false, check = false, prompt = false
  const preload = []
  process.argv = ['/pkg/node']
  let i = 0
  for (; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print' || arg === '-pe') {
      const code = args[i + 1]
      if (code === undefined) fail(`node: ${arg} requires an argument`)
      process.argv.push(...args.slice(i + (args[i + 2] === '--' ? 3 : 2)))
      for (const name of preload) load('modules').makeRequire(process.cwd() + '/[preload]')(name)
      return evaluate(code, arg.includes('p') && arg !== '--eval', asModule)
    }
    if (arg === '-v' || arg === '--version') { native.write(1, process.version + '\n'); return false }
    if (arg === '--test') testing = true
    else if (arg === '--jit') load('jit').enable()
    else if (arg === '-i' || arg === '--interactive') prompt = true
    else if (arg === '-c' || arg === '--check') check = true
    else if (arg === '-r' || arg === '--require' || arg === '--import') preload.push(args[++i])
    else if (arg === '--input-type=module') asModule = true
    else if (arg === '--') { i++; break }
    else if (arg.length < 2 || !arg.startsWith('-')) break
  }
  const rest = args.slice(i)
  for (const name of preload) load('modules').makeRequire(process.cwd() + '/[preload]')(name)
  if (testing) {
    const files = discover(rest)
    if (!files.length) fail('No test files found')
    process.argv.push(...files)
    load('node_test').runFiles(files)
    return false
  }
  if (check) {
    const source = load('fs').readFileSync(rest[0], 'utf8')
    if (load('modules').kindOf(load('path').resolve(rest[0]), source) === 'module') native.compile('async function f(){' + source.replace(/^\s*(import|export)\b.*$/gm, '') + '\n}', rest[0])
    else native.compile('(function(){' + source + '\n})', rest[0])
    return false
  }
  if (rest.length && rest[0] !== '-') {
    process.argv.push(load('path').resolve(rest[0]), ...rest.slice(1))
    return run(rest[0])
  }
  if (prompt || !rest.length && native.isatty(0)) {
    globals('repl')
    load('repl').terminal()
    return false
  }
  process.argv.push(...rest.slice(1))
  const source = new TextDecoder().decode(load('fs').readFileSync(0))
  return evaluate(source, false, asModule)
}
exports.main = main
