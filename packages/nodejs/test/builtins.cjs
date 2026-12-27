// One use of each further part of Node's library: serialization, SQLite, file queries, hooks, streams of the web and more.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), util = require('util'), v8 = require('v8');
process.exitCode = 1;
const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'builtins-')));
(async () => {
  const value = { a: new Map([[1, new Date(0)]]), b: Buffer.from('x') };
  assert.deepStrictEqual(v8.deserialize(v8.serialize(value)), value);
  assert.strictEqual(v8.getHeapStatistics().total_heap_size > 0, true);

  const watched = path.join(top, 'w');
  fs.writeFileSync(watched, '1');
  const grew = new Promise((ok) => fs.watchFile(watched, { interval: 20 }, (now, before) => ok(now.size - before.size)));
  setTimeout(() => fs.writeFileSync(watched, '1234'), 40);
  assert.strictEqual(await grew, 3);
  fs.unwatchFile(watched);

  const { DatabaseSync } = require('node:sqlite'), db = new DatabaseSync(':memory:');
  db.exec('create table a(x);insert into a values(1),(2)');
  assert.strictEqual(db.prepare('select sum(x) s from a').all()[0].s, 3);
  assert.match(require('module').stripTypeScriptTypes('let a:number=1'), /^let a +=1$/);
  assert.strictEqual(require('zlib').crc32('abc'), 0x352441c2);

  assert.strictEqual('aBc'.replace(/(?<x>b)/iv, '[$<x>]'), 'a[B]c');
  assert.strictEqual(/(?<=\$)\d+/.exec('$42')[0], '42');
  assert.strictEqual(/\p{Lu}/u.test('É'), true);
  assert.strictEqual(new Set([1, 2]).union(new Set([3])).size, 3);
  assert.deepStrictEqual(Iterator.from([1, 2]).map((x) => x * 2).toArray(), [2, 4]);
  assert.strictEqual(Promise.try(() => 1) instanceof Promise, true);
  assert.strictEqual(Math.f16round(1.1), 1.099609375);

  async function thrower() { await null; throw new Error('x'); }
  await assert.rejects(thrower(), (e) => e.stack.split('\n').length > 1);
  const holder = {};
  Error.captureStackTrace(holder);
  assert.strictEqual(typeof holder.stack, 'string');
  Error.prepareStackTrace = (e, sites) => sites[0].getFileName();
  assert.strictEqual(new Error('x').stack, __filename);
  Error.prepareStackTrace = undefined;

  const { performance } = require('perf_hooks');
  performance.mark('a');
  performance.measure('m', 'a');
  assert.strictEqual(performance.getEntriesByType('measure').length, 1);
  const { AsyncLocalStorage } = require('async_hooks'), store = new AsyncLocalStorage();
  assert.strictEqual(await store.run(5, async () => { await null; await new Promise((r) => setTimeout(r, 1)); return store.getStore(); }), 5);

  assert.strictEqual(await new Blob(['a', 'b']).text(), 'ab');
  assert.strictEqual(new File(['x'], 'n').name, 'n');
  assert.strictEqual(new FormData().has('x'), false);
  const web = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('rs')); c.close(); } });
  assert.strictEqual(await new Response(web).text(), 'rs');

  assert.strictEqual((await util.promisify(require('child_process').exec)('echo hi')).stdout, 'hi\n');
  assert.strictEqual(require('cluster').isPrimary, true);
  assert.strictEqual(os.EOL, '\n');
  assert.strictEqual(os.type(), 'Linux');
  assert.strictEqual(os.totalmem() > 0, true);
  assert.strictEqual(os.loadavg().length, 3);
  assert.strictEqual(typeof os.release(), 'string');
  assert.strictEqual(typeof os.networkInterfaces(), 'object');
  assert.strictEqual(typeof require('repl').start, 'function');
  assert.strictEqual(require('inspector').url(), undefined);

  assert.strictEqual(fs.realpathSync.native(top), top);
  assert.strictEqual(fs.statfsSync(top).bsize > 0, true);
  assert.throws(() => fs.accessSync('/nope'), { code: 'ENOENT' });
  fs.mkdirSync(path.join(top, 'g/h'), { recursive: true });
  fs.writeFileSync(path.join(top, 'g/h/a.js'), '');
  assert.deepStrictEqual(fs.globSync('**/*.js', { cwd: path.join(top, 'g') }), ['h/a.js']);
  const names = [];
  for await (const entry of await fs.promises.opendir(path.join(top, 'g'))) names.push(entry.name);
  assert.deepStrictEqual(names, ['h']);

  process.title = 'abc';
  assert.strictEqual(process.title, 'abc');
  assert.strictEqual(typeof process.report.getReport(), 'object');
  assert.strictEqual(process.resourceUsage().userCPUTime >= 0, true);
  assert.throws(() => process.dlopen({ exports: {} }, path.join(top, 'no.node')), { code: 'ERR_DLOPEN_FAILED' });
  fs.rmSync(top, { recursive: true });
  process.exitCode = 0;
  console.log('ok');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
