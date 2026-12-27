// worker_threads: messages both ways, shared memory and the worker's end.
const assert = require('assert'), { Worker, isMainThread, parentPort, workerData, threadId } = require('worker_threads');
if (isMainThread) {
  process.exitCode = 1;
  const sab = new SharedArrayBuffer(4), worker = new Worker(__filename, { workerData: { n: 5, sab } }), id = worker.threadId, received = [];
  worker.on('message', (m) => received.push(m)).on('exit', (code) => {
    assert.deepStrictEqual([code, new Int32Array(sab)[0], received], [0, 7, [{ m: 'ping', n: 10, threadId: id }]]);
    process.exitCode = 0;
    console.log('ok');
  });
  worker.postMessage('ping');
} else {
  parentPort.once('message', (m) => {
    Atomics.add(new Int32Array(workerData.sab), 0, 7);
    parentPort.postMessage({ m, n: workerData.n * 2, threadId });
  });
}
