// child_process: spawnSync, a child's pipes as they come, the end of its input, and kill.
const assert = require('assert'), cp = require('child_process'), { once } = require('events');
process.exitCode = 1;
(async () => {
  const sync = cp.spawnSync(process.execPath, ['-e', 'console.log("child", process.argv.length)'], { encoding: 'utf8' });
  assert.deepStrictEqual([sync.status, sync.signal, sync.stdout, sync.stderr], [0, null, 'child 1\n', '']);

  const child = cp.spawn(process.execPath, ['-e', 'let i=0;const t=setInterval(()=>{console.log("tick",++i);if(i==3)clearInterval(t)},100);process.stdin.on("data",d=>console.log("in",String(d).trim())).on("end",()=>console.log("eof"))']);
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.stdin.write('hello\n');
  setTimeout(() => child.stdin.end('bye\n'), 150);
  assert.deepStrictEqual(await once(child, 'close'), [0, null]);
  assert.strictEqual(err, '');
  assert.deepStrictEqual(out.split('\n').filter(Boolean).sort(), ['eof', 'in bye', 'in hello', 'tick 1', 'tick 2', 'tick 3']);

  const forever = cp.spawn(process.execPath, ['-e', 'console.log(1);setInterval(()=>{},1000)'], { stdio: ['pipe', 'pipe', 'inherit'] });
  forever.stdout.once('data', () => forever.kill());
  assert.deepStrictEqual(await once(forever, 'exit'), [null, 'SIGTERM']);
  process.exitCode = 0;
  console.log('ok');
})();
