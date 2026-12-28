// fs.watchFile hears of a change and doesn't look by the clock (lib/stat-watcher.js; the same for Bun: packages/bun/port/test/watch-file.ts).
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const wait = ms => new Promise(done => setTimeout(done, ms));
async function said(file, does, options = {}) { // sizes before and after, 0 for a file that isn't there
  const heard = [], listener = (now, before) => heard.push(`${before.size}>${now.size}`);
  fs.watchFile(file, { interval: 50, ...options }, listener);
  for (const step of [() => {}, ...does]) { step(); await wait(200); }
  fs.unwatchFile(file, listener);
  return heard.join(' ');
}
(async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-')), file = `${d}/file`, write = (at, text) => () => fs.writeFileSync(at, text);
  fs.writeFileSync(file, '1');
  assert.strictEqual(await said(file, [write(file, '22'), write(file, '333')], { bigint: true }), '1>2 2>3');
  assert.strictEqual(await said(file, [() => { fs.writeFileSync(`${d}/new`, '4444'); fs.renameSync(`${d}/new`, file); }, () => fs.rmSync(file)]), '3>4 4>0');
  assert.strictEqual(await said(`${d}/a/b/c`, [() => fs.mkdirSync(`${d}/a/b`, { recursive: true }), write(`${d}/a/b/c`, '1')]), '0>0 0>1');
  fs.symlinkSync(`${d}/a/b/c`, `${d}/link`);
  assert.strictEqual(await said(`${d}/link`, [write(`${d}/a/b/c`, '22')]), '1>2');
  assert.strictEqual(await said(file, [write(`${d}/other`, '1')]), '0>0');
  fs.watchFile(`${d}/other`, { persistent: false }, () => assert.fail('nothing changed')); // and it holds nobody up
  console.log('ok');
})();
