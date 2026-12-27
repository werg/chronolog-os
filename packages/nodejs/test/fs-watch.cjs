// fs.watch: what writes, renames and another process do in a folder, below it, to one file, and after close.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), { spawn } = require('child_process');
process.exitCode = 1;
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'));
const log = [], deep = [];
const top = fs.watch(d, (type, name) => log.push(`${type}:${name}`));
fs.mkdirSync(d + '/sub');
const below = fs.watch(d, { recursive: true }, (type, name) => deep.push(`${type}:${name}`));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const saw = (...wanted) => {
  const got = log.splice(0);
  for (const event of wanted) assert.ok(got.includes(event), `${event} is not in ${got.join(' ')}`);
};
(async () => {
  await sleep(50);
  log.splice(0);
  fs.writeFileSync(d + '/a', '1');
  await sleep(50);
  saw('rename:a');
  fs.renameSync(d + '/a', d + '/b');
  await sleep(50);
  saw('rename:a', 'rename:b');
  await new Promise((ok) => spawn('sh', ['-c', `echo hi > ${d}/child; rm ${d}/b`]).on('close', ok));
  await sleep(50);
  saw('rename:child', 'rename:b');
  fs.writeFileSync(d + '/sub/deep', '1');
  await sleep(300);
  assert.ok(deep.includes('rename:sub/deep') || deep.includes('change:sub/deep'), deep.join(' '));

  top.close();
  below.close();
  log.splice(0);
  fs.writeFileSync(d + '/z', '1');
  await sleep(50);
  assert.deepStrictEqual(log, []);
  await new Promise((ok) => {
    const one = fs.watch(d + '/z', (type, name) => { one.close(); assert.deepStrictEqual([type, name], ['change', 'z']); ok(); });
    fs.appendFileSync(d + '/z', '2');
  });
  await sleep(50);
  setTimeout(() => fs.writeFileSync(d + '/it', '1'), 20);
  for await (const event of fs.promises.watch(d, { signal: new AbortController().signal })) {
    assert.deepStrictEqual([event.eventType, event.filename], ['rename', 'it']);
    break;
  }
  assert.throws(() => fs.watch(d + '/none'), { code: 'ENOENT', syscall: 'watch' });
  fs.rmSync(d, { recursive: true });
  process.exitCode = 0;
  console.log('ok');
})();
