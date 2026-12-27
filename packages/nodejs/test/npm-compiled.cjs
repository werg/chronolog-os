// npm's modules come compiled: each is taken from the pack beside it, with the compile cache off or on, and nothing is written for them
const assert = require('assert'), fs = require('fs'), os = require('os'), { spawnSync } = require('child_process')
const npm = '/pkg/node/lib/npm/bin/npm-cli.js', dir = fs.mkdtempSync(os.tmpdir() + '/cache-')
for (const env of [{ NODE_DISABLE_COMPILE_CACHE: '1' }, { NODE_COMPILE_CACHE: dir }]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [npm, '--version'], { env: { ...process.env, NODE_DEBUG_NATIVE: 'COMPILE_CACHE', ...env }, encoding: 'utf8' })
  assert.strictEqual(status, 0, stderr.slice(-2000))
  assert.match(stdout, /^\d+\.\d+\.\d+\n$/)
  const lines = stderr.split('\n').filter(line => line.includes(' for CommonJS /pkg/node/lib/npm/') || line.includes(' for ESM file:///pkg/node/lib/npm/'))
  assert.ok(lines.filter(line => line.includes('success, size=')).length > 50, stderr.slice(0, 2000))
  assert.deepStrictEqual(lines.filter(line => line.includes('writing cache') || line.includes('rejected')), [])
}
fs.rmSync(dir, { recursive: true })
console.log('ok')
