// Atomics.waitAsync: a promise for a change of shared memory, which JavaScript of any thread or WebAssembly (memory.atomic.notify) tells of
const assert = require('node:assert');
const { Worker } = require('node:worker_threads');
const shared = new SharedArrayBuffer(64), cells = new Int32Array(shared), big = new BigInt64Array(shared);
const log = [], ended = (worker) => new Promise((done) => worker.on('exit', done)); // asked for at once: it may end first
const wasm = () => { // (memory (import "e" "m") 1 1 shared) (func (export "n") (param i32 i32) (result i32) (memory.atomic.notify)) (func (export "w") (param i32) (result i32) (memory.atomic.wait32 0 -1))
  const bytes = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 12, 2, 96, 2, 127, 127, 1, 127, 96, 1, 127, 1, 127, 2, 9, 1, 1, 101, 1, 109, 2, 3, 1, 1, 3, 3, 2, 0, 1, 7, 9, 2, 1, 110, 0, 0, 1, 119, 0, 1,
    10, 25, 2, 10, 0, 32, 0, 32, 1, 254, 0, 2, 0, 11, 12, 0, 32, 0, 65, 0, 66, 127, 254, 1, 2, 0, 11]);
  return new WebAssembly.Module(bytes);
};
(async () => {
  assert.deepStrictEqual(Atomics.waitAsync(cells, 0, 1), { async: false, value: 'not-equal' });
  assert.deepStrictEqual(Atomics.waitAsync(cells, 0, 0, 0), { async: false, value: 'timed-out' });
  assert.throws(() => Atomics.waitAsync(new Int32Array(4), 0, 0), TypeError);
  assert.throws(() => Atomics.waitAsync(new Int16Array(shared), 0, 0), TypeError);
  assert.throws(() => Atomics.waitAsync(cells, 99, 0), RangeError);
  // on this thread: after the code that notifies, as one more task
  const one = Atomics.waitAsync(cells, 1, 0), two = Atomics.waitAsync(cells, 1, 0);
  assert.strictEqual(one.async, true);
  one.value.then((v) => log.push('one ' + v)); two.value.then((v) => log.push('two ' + v));
  assert.strictEqual(Atomics.notify(cells, 1, 1), 1);
  log.push('notified');
  await one.value;
  assert.deepStrictEqual(log, ['notified', 'one ok']);
  assert.strictEqual(Atomics.notify(cells, 1), 1);
  await two.value;
  assert.strictEqual(Atomics.notify(cells, 1), 0);
  // a limit, and one that was notified before its limit
  const start = Date.now(), keep = setInterval(() => {}, 1000);
  const early = Atomics.waitAsync(big, 2, 0n, 60);
  Atomics.notify(big, 2);
  const late = Atomics.waitAsync(big, 2, 0n, 120);
  assert.strictEqual(await early.value, 'ok');
  assert.strictEqual(await late.value, 'timed-out');
  assert.ok(Date.now() - start >= 119);
  // from another thread, and the other way round
  const worker = new Worker(`const {workerData: c} = require('worker_threads');
    const w = Atomics.waitAsync(c, 8, 0); const stay = setInterval(() => {}, 1000);
    w.value.then((v) => { Atomics.store(c, 9, v === 'ok' ? 7 : 1); Atomics.notify(c, 9); clearInterval(stay); });
    Atomics.store(c, 10, 1); Atomics.notify(c, 10);`, { eval: true, workerData: cells });
  const workerEnds = ended(worker);
  const ready = Atomics.waitAsync(cells, 10, 0);
  if (ready.async) assert.strictEqual(await ready.value, 'ok');
  const answer = Atomics.waitAsync(cells, 9, 0);
  assert.strictEqual(Atomics.notify(cells, 8), 1);
  if (answer.async) assert.strictEqual(await answer.value, 'ok');
  assert.strictEqual(cells[9], 7);
  await workerEnds;
  // WebAssembly notifies JavaScript, and JavaScript wakes WebAssembly
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }), m = new Int32Array(memory.buffer);
  const module = wasm(), { n } = new WebAssembly.Instance(module, { e: { m: memory } }).exports;
  const told = Atomics.waitAsync(m, 4, 0);
  assert.strictEqual(n(16, 5), 1);
  assert.strictEqual(await told.value, 'ok');
  const sleeper = new Worker(`const {workerData: {module, memory}, parentPort} = require('worker_threads');
    const {w} = new WebAssembly.Instance(module, {e: {m: memory}}).exports; parentPort.postMessage('up'); parentPort.postMessage(w(32));`, { eval: true, workerData: { module, memory } });
  const sleeperEnds = ended(sleeper);
  const got = []; sleeper.on('message', (x) => got.push(x));
  while (Atomics.notify(m, 8) === 0) await new Promise((r) => setTimeout(r, 5));
  await sleeperEnds;
  assert.deepStrictEqual(got, ['up', 0]);
  // a thread that ends with one waiting
  const gone = new Worker(`Atomics.waitAsync(require('worker_threads').workerData, 12, 0);`, { eval: true, workerData: cells });
  const goneEnds = ended(gone);
  await goneEnds;
  assert.strictEqual(Atomics.notify(cells, 12), 0);
  clearInterval(keep);
  Atomics.waitAsync(cells, 13, 0); // keeps nothing alive
  console.log('atomics ok');
})();
