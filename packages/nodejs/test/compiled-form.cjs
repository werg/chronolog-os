// Functions read from a compiled form when they are first used: they do and say the same as ones that were just compiled
const assert = require('assert'), vm = require('vm'), fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const source = `#!/usr/bin/env node
{ const é = 'ä→😀';
function outer(a, b = 2) { /* ${'x'.repeat(50)} → */ return function inner(c) { return () => a + b + c; }; }
class Base { hi() { return 'base'; } }
class Child extends Base { #p = 7; static s = 'st'; get p() { return this.#p; } hi() { return super.hi() + '!'; } }
const tag = (s, ...v) => s.raw.join('|') + v;
const again = () => tag\`q\\n\${1}w\`;
function* gen() { yield* [1, 2]; }
async function later() { return 5; }
function direct(x) { return eval('x + 1'); }
function many() { const out = []; for (let i = 0; i < 3; i++) out.push(class { v() { return i; } }); return out.map((C) => new C().v()); }
function lost() { throw new Error('where'); }
globalThis.result = [é, outer(1)(3)(), new Child().hi(), new Child().p, Child.s, again() === again(), again(), [...gen()], direct(4), many(), 10n ** 20n + '', /a(?<n>b)/.exec('ab').groups.n];
globalThis.texts = [outer, outer(1), outer(1)(3), Child, Child.prototype.hi, gen, later].map(String);
globalThis.where = (() => { try { lost(); } catch (e) { return e.stack.split('\\n')[1].trim(); } })(); }`;
const run = (cachedData) => {
  const script = new vm.Script(source, { filename: '/some/file.js', cachedData });
  if (cachedData) assert.strictEqual(script.cachedDataRejected, false);
  script.runInThisContext();
  return { data: script.createCachedData(), said: { result: globalThis.result, texts: globalThis.texts, where: globalThis.where } };
};
const first = run(), second = run(first.data), third = run(second.data);
assert.deepStrictEqual(first.said.result, ['ä→😀', 6, 'base!', 7, 'st', true, 'q\\n|w1', [1, 2], 5, [0, 1, 2], '100000000000000000000', 'b']);
assert.strictEqual(first.said.texts[2], '() => a + b + c');
assert.ok(first.said.texts[0].startsWith('function outer(a, b = 2) { /* xxx') && first.said.texts[0].endsWith('; }'));
assert.strictEqual(first.said.texts[4], "hi() { return super.hi() + '!'; }");
assert.match(first.said.where, /^at lost .*\/some\/file\.js:12:/);
assert.deepStrictEqual(second.said, first.said);
assert.deepStrictEqual(third.said, first.said);
// Another text is refused, and a damaged form (V8 looks at that in its debug builds only)
assert.strictEqual(new vm.Script(source + ' ', { filename: '/some/file.js', cachedData: first.data }).cachedDataRejected, true);
const damaged = Buffer.from(first.data); damaged[damaged.length - 9] ^= 1;
if (process.arch === 'wasm32') assert.strictEqual(new vm.Script(source, { filename: '/some/file.js', cachedData: damaged }).cachedDataRejected, true);
// Files, through Node's compile cache: the second start reads what the first one wrote
const dir = fs.mkdtempSync('/tmp/compiled-');
fs.writeFileSync(path.join(dir, 'a.cjs'), '#!/bin/x\nfunction f(é) { return (() => é + "→")(); }\nexports.f = f; exports.own = () => String(f);');
fs.writeFileSync(path.join(dir, 'm.mjs'), 'import a from "./a.cjs";\nexport class K { static t = "ü"; m() { return import.meta.url.endsWith("m.mjs"); } }\nconsole.log(a.f("1"), a.own(), new K().m(), String(K), (await import("./a.cjs")).f(2));');
const starts = [0, 1].map(() => spawnSync(process.execPath, [path.join(dir, 'm.mjs')], { encoding: 'utf8', env: { ...process.env, NODE_COMPILE_CACHE: path.join(dir, 'cache'), NODE_DEBUG_NATIVE: 'COMPILE_CACHE' } }));
for (const { status, stdout, stderr } of starts) {
  assert.strictEqual(status, 0, stderr);
  assert.strictEqual(stdout.trim().split('\n').at(-1), '1→ function f(é) { return (() => é + "→")(); } true class K { static t = "ü"; m() { return import.meta.url.endsWith("m.mjs"); } } 2→');
}
const accepted = (s) => (s.stderr + s.stdout).match(/was accepted/g)?.length ?? 0;
assert.strictEqual(accepted(starts[0]), 0);
if (process.arch === 'wasm32') assert.strictEqual(accepted(starts[1]), 2);
console.log('ok');
