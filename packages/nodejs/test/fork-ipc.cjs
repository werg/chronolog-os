// child_process.fork: messages both ways, and the child ends once it disconnects.
const assert = require('assert'), cp = require('child_process');
if (process.argv[2] === 'child') {
  process.on('message', (m) => { process.send({ got: m }); process.disconnect(); });
} else {
  process.exitCode = 1;
  const child = cp.fork(__filename, ['child']), received = [];
  child.on('message', (m) => received.push(m)).on('exit', (code) => {
    assert.deepStrictEqual([code, received], [0, [{ got: { a: [1, 'x'] } }]]);
    process.exitCode = 0;
    console.log('ok');
  });
  child.send({ a: [1, 'x'] });
}
