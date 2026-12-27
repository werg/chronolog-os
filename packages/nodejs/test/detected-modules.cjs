// Files that only their text says are modules: no "type" in a package.json. Looking compiles the text once, and running it once more
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

process.exitCode = 1;
const dir = fs.mkdtempSync('/tmp/detected-');
const file = (name, text) => { const at = path.join(dir, name); fs.writeFileSync(at, text); return at; };
const meta = 'export const keys = Object.keys(import.meta), { url, main } = import.meta, later = () => import.meta.url;\n';
(async () => {
  for (const name of ['a.js', 'b.ts', 'c.mjs', 'd.mts']) {
    const at = file(name, name.endsWith('ts') ? `const n: number = 1;\n${meta}` : meta), href = pathToFileURL(at).href, got = await import(href);
    assert.deepEqual(got.keys, ['dirname', 'filename', 'main', 'resolve', 'url'], name);
    assert.deepEqual([got.url, got.main, got.later()], [href, false, href], name);
    // The same file under another address is another module
    const again = await import(`${href}?2`);
    assert.deepEqual([again.url, again.later(), got.later()], [`${href}?2`, `${href}?2`, href], name);
  }
  file('e.js', 'export const e = 1;\n');
  assert.equal((await (await import(pathToFileURL(file('f.js', 'export const get = () => import("./e.js");\n')).href)).get()).e, 1);
  // As the program
  const hint = (at) => `Warning: Failed to load the ES module: ${at}. Make sure to set "type": "module" in the nearest package.json file or use the .mjs extension.`;
  const run = (name, text, hinted = false) => {
    const at = file(name, text), r = spawnSync(process.execPath, [at], { encoding: 'utf8' });
    assert.equal(r.stderr.includes(hint(at)), hinted, `${name}: ${r.stderr}`);
    return [r.status, r.stdout, r.stderr.split('\n').find((line) => /Error/.test(line))];
  };
  assert.deepEqual(run('g.js', 'import "node:fs"; console.log(import.meta.main, import.meta.filename);\n'), [0, `true ${path.join(dir, 'g.js')}\n`, undefined]);
  // Where a file has to be a script, the message says what is wrong with it
  assert.deepEqual(run('h.cjs', 'export default 1;\n', true), [1, '', "SyntaxError: Unexpected token 'export'"]);
  assert.deepEqual(run('i.cjs', 'import fs from "node:fs";\n', true), [1, '', 'SyntaxError: Cannot use import statement outside a module']);
  assert.deepEqual(run('j.cjs', 'console.log(import.meta.url);\n', true), [1, '', "SyntaxError: Cannot use 'import.meta' outside a module"]);
  assert.deepEqual(run('k.cjs', 'function f () { await null }\n'), [1, '', 'SyntaxError: await is only valid in async functions and the top level bodies of modules']);
  assert.deepEqual(run('l.cjs', 'const await_1 = 1 2\n'), [1, '', 'SyntaxError: Unexpected number']);
  assert.deepEqual(run('m.cjs', 'let a = xawait b\n'), [1, '', "SyntaxError: Unexpected identifier 'b'"]);
  fs.rmSync(dir, { recursive: true });
  process.exitCode = 0;
  console.log('detected modules ok');
})();
