// TypeScript files run with their types stripped; what stripping cannot do says so.
const assert = require('assert'), fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ts-')), run = (...args) => spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8' });
fs.writeFileSync(path.join(dir, 'lib.mts'), 'export interface A { n: number }\nexport const twice = (a: A): number => a.n * 2;\n');
fs.writeFileSync(path.join(dir, 'main.mts'), "import { twice, type A } from './lib.mts';\nconst a: A = { n: 21 };\nconsole.log(twice(a satisfies A));\n");
fs.writeFileSync(path.join(dir, 'enum.ts'), 'enum E { A }\nconsole.log(E.A);\n');
const main = run('main.mts');
assert.deepStrictEqual([main.stdout, main.status], ['42\n', 0], main.stderr);
const refused = run('enum.ts');
assert.match(refused.stderr, /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);
assert.strictEqual(run('--experimental-transform-types', 'enum.ts').stdout, '0\n');
assert.strictEqual(process.features.typescript, 'strip');
fs.rmSync(dir, { recursive: true });
console.log('ok');
