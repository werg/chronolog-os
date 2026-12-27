// A signal without a handler ends the process, also while another signal has one.
const assert = require('assert'), cp = require('child_process');
if (process.argv[2] === 'child') {
  process.on('SIGWINCH', () => {});
  setTimeout(() => process.kill(process.pid, 'SIGTERM'), 20);
  setTimeout(() => console.log('alive'), 2000);
} else {
  const run = cp.spawnSync(process.execPath, [__filename, 'child'], { encoding: 'utf8' });
  assert.deepStrictEqual([run.status, run.signal, run.stdout], [null, 'SIGTERM', '']);
  console.log('ok');
}
