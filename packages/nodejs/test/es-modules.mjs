// An ES module: its imports, import.meta, top-level await and recent syntax.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import util from 'node:util';

process.exitCode = 1;
const require = createRequire(import.meta.url);
assert.equal(typeof readFileSync, 'function');
assert.match(import.meta.filename, /es-modules\.mjs$/);
assert.equal(require('path').join('a', 'b'), 'a/b');
assert.equal(await sleep(5, 'late'), 'late');
assert.equal((await import('node:os')).EOL, '\n');
assert.equal(typeof (await import('node:test')).test, 'function');
assert.equal(new URL('../x?y=1#z', 'http://a/b/c/').href, 'http://a/b/x?y=1#z');
assert.deepEqual(structuredClone(new Map([[1, { a: 1n }]])), new Map([[1, { a: 1n }]]));
assert.equal(util.inspect(new Set([1])), 'Set(1) { 1 }');
class A { #p = 1; static { this.z = 2; } get p() { return this.#p; } }
assert.deepEqual([new A().p, A.z, [3, 1, 2].toSorted()], [1, 2, [1, 2, 3]]);
assert.deepEqual({ ...Object.groupBy([1, 2, 3], (x) => x % 2 ? 'o' : 'e') }, { o: [1, 3], e: [2] });
const seen = [];
label: for await (const x of (async function* () { yield 1; yield 2; })()) { seen.push(x); continue label; }
assert.deepEqual(seen, [1, 2]);
process.exitCode = 0;
console.log('ok');
