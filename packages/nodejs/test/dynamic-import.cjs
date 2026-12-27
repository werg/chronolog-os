// import() from CommonJS, wherever it is written: top level, functions, after await, a timer, Function and eval.
const assert = require('assert');
process.exitCode = 1;
const path = './fixtures/default-export.mjs';
function inFunction() { return import('./fixtures/default-export.mjs'); }
const afterAwait = async () => { await null; return import('./fixtures/default-export.mjs'); };
Promise.all([
  import('./fixtures/default-export.mjs'),
  import(path),
  inFunction(),
  afterAwait(),
  new Promise((ok, no) => setTimeout(() => import('./fixtures/default-export.mjs').then(ok, no), 1)),
  eval('import("./fixtures/default-export.mjs")'),
  new Function('return import("node:fs")')(),
  import('node:os'),
]).then((all) => {
  assert.deepStrictEqual(all.slice(0, 6).map((m) => m.default), ['m', 'm', 'm', 'm', 'm', 'm']);
  assert.strictEqual(typeof all[6].readFileSync, 'function');
  assert.strictEqual(typeof all[7].EOL, 'string');
  process.exitCode = 0;
  console.log('ok');
});
