// compiled.cjs: compiles every module of npm with the compile cache on, in a second node, and writes that cache as one file, brotli, to its output (patches/zzz-code-shipped.py)
const { spawnSync } = require('child_process'), fs = require('fs'), path = require('path'), { brotliCompressSync, constants } = require('zlib')
const npm = '/pkg/node/lib/npm', cache = '/tmp/compiled'
if (process.argv[2] !== 'c') {
  const { status, signal, stdout, stderr } = spawnSync(process.execPath, ['--expose-internals', '--no-warnings', __filename, 'c'], { env: { ...process.env, NODE_COMPILE_CACHE: cache }, encoding: 'utf8', maxBuffer: 1e8 })
  console.error(status, signal, stdout.slice(0, 1500), stderr.slice(0, 2000))
  const dir = path.join(cache, fs.readdirSync(cache)[0]), names = fs.readdirSync(dir).sort(), entries = names.map(name => fs.readFileSync(path.join(dir, name)))
  const index = Buffer.alloc(4 + 16 * names.length)
  let at = index.writeUInt32LE(names.length), from = index.length
  for (const [i, name] of names.entries()) { at = index.writeBigUInt64LE(BigInt('0x' + name), at); at = index.writeUInt32LE(from, at); at = index.writeUInt32LE(entries[i].length, at); from += entries[i].length }
  console.error(names.length, 'modules', from, 'bytes')
  if (status === 0) fs.writeSync(1, brotliCompressSync(Buffer.concat([index, ...entries]), { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }))
  process.exitCode = status ?? 1
} else {
  const { wrapSafe } = require('internal/modules/cjs/loader'), modules = [], refused = []
  const typed = dir => fs.existsSync(dir + '/package.json') ? JSON.parse(fs.readFileSync(dir + '/package.json', 'utf8')).type : typed(path.dirname(dir))
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name), kind = path.extname(file)
      if (entry.isDirectory()) walk(file)
      else if (kind === '.mjs' || kind === '.js' && typed(dir) === 'module') modules.push(file)
      else if (kind === '.js' || kind === '.cjs') try { wrapSafe(file, fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), undefined, 'commonjs') } catch (error) { refused.push(`${file}: ${String(error.message).slice(0, 60)}`) }
    }
  }
  walk(npm)
  Promise.allSettled(modules.map(file => import(file))).then(() => { console.log(refused.length, 'refused', refused.join('\n')); setImmediate(() => process.exit(0)) })
}
