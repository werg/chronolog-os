// A program below a global lib/node_modules keeps its compiled form in its package; any other, and one that may not write there, runs without
const assert = require('assert'), fs = require('fs'), os = require('os'), { spawnSync } = require('child_process')
const dir = fs.realpathSync(fs.mkdtempSync(os.tmpdir() + '/installed-'))
const put = (file, text) => { fs.mkdirSync(require('path').dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
const code = `console.log(require('module').getCompileCacheDir() ?? 'none', require('./other.js'))`
const run = (file, env = {}, flags = []) => { const { status, stdout, stderr } = spawnSync(process.execPath, [...flags, file], { env: { ...process.env, NODE_DEBUG_NATIVE: 'COMPILE_CACHE', ...env }, encoding: 'utf8' }); assert.strictEqual(status, 0, stderr); return { out: stdout.trim(), wrote: stderr.split('writing cache').length - 1, took: stderr.split('success, size=').length - 1 } }
for (const name of ['tool', '@who/tool']) {
  const home = `${dir}/.local/lib/node_modules/${name}`, cache = `${home}/node_modules/.cache/node-compile-cache`
  put(home + '/bin/tool.js', code); put(home + '/bin/other.js', 'module.exports = 1')
  fs.mkdirSync(dir + '/.local/bin', { recursive: true }); fs.rmSync(dir + '/.local/bin/tool', { force: true }); fs.symlinkSync(home + '/bin/tool.js', dir + '/.local/bin/tool')
  assert.deepStrictEqual(run(dir + '/.local/bin/tool'), { out: cache + ' 1', wrote: 2, took: 0 })
  assert.deepStrictEqual(run(dir + '/.local/bin/tool'), { out: cache + ' 1', wrote: 0, took: 2 })
  put(home + '/bin/other.js', 'module.exports = 2')
  assert.deepStrictEqual(run(dir + '/.local/bin/tool'), { out: cache + ' 2', wrote: 1, took: 1 })
  assert.deepStrictEqual(run(dir + '/.local/bin/tool', { NODE_DISABLE_COMPILE_CACHE: '1' }), { out: 'none 2', wrote: 0, took: 0 })
  assert.strictEqual(run(dir + '/.local/bin/tool', { NODE_COMPILE_CACHE: dir + '/mine' }).out, dir + '/mine 2')
}
put(dir + '/project/node_modules/tool/tool.js', code); put(dir + '/project/node_modules/tool/other.js', 'module.exports = 3')
assert.deepStrictEqual(run(dir + '/project/node_modules/tool/tool.js'), { out: 'none 3', wrote: 0, took: 0 })
// A folder where the cache would have to be: it can't be made, and the program runs all the same
const full = dir + '/x/lib/node_modules/tool'
put(full + '/tool.js', code); put(full + '/other.js', 'module.exports = 4'); put(full + '/node_modules', 'a file')
assert.deepStrictEqual(run(full + '/tool.js'), { out: 'none 4', wrote: 0, took: 0 })
fs.rmSync(dir, { recursive: true })
console.log('ok')
