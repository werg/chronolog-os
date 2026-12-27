// What a process says about itself, and a signal's handler: a stack overflow and an unhandled rejection in it are ordinary errors.
const assert = require('assert'), vm = require('vm');
process.exitCode = 1;
let overflow, rejected, signal;
assert.strictEqual(process.memoryUsage().rss > 0, true);
assert.strictEqual(process.uptime() >= 0, true);
assert.strictEqual(process.hrtime.bigint() > 0n, true);
assert.strictEqual(process.pid > 0, true);
assert.strictEqual(typeof process.cwd(), 'string');
assert.match(process.argv0, /node/);
assert.strictEqual(vm.runInNewContext('a+1', { a: 2 }), 3);
assert.throws(() => require('nope'), { code: 'MODULE_NOT_FOUND' });
process.on('unhandledRejection', (e) => { rejected = e.message; });
process.on('SIGUSR2', (s) => {
  signal = s;
  function f() { return f() + 1; }
  try { f(); } catch (e) { overflow = e.name; }
  Promise.reject(new Error('boom'));
});
process.kill(process.pid, 'SIGUSR2');
setTimeout(() => {
  assert.deepStrictEqual([signal, overflow, rejected], ['SIGUSR2', 'RangeError', 'boom']);
  process.exitCode = 0;
  console.log('ok');
}, 200);
