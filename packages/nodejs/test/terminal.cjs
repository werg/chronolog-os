// readline on a terminal. It needs one: on Linux, `echo me | script -qec 'node terminal.cjs' /dev/null`; then type a line, or let the pipe.
const assert = require('assert'), tty = require('tty');
process.exitCode = 1;
assert.strictEqual(tty.isatty(0), true, 'standard input is no terminal');
assert.strictEqual(process.stdout.isTTY, true, 'standard output is no terminal');
assert.strictEqual(Number.isInteger(process.stdout.columns), true);
assert.strictEqual([1, 4, 8, 24].includes(process.stdout.getColorDepth()), true);
const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
rl.question('name? ', (name) => {
  assert.notStrictEqual(name, '');
  console.log('hi', name);
  rl.close();
  process.exitCode = 0;
  console.log('ok');
});
