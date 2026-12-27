// The package: npm and npx are this program under other names, and what `npm i -g` puts somewhere can be run
const assert = require('assert'), fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const run = (command, args, options) => { const r = spawnSync(command, args, { encoding: 'utf8', ...options }); assert.strictEqual(r.status, 0, `${command} ${args}: ${r.error ?? r.stderr}`); return r.stdout.trim(); };

assert(fs.statSync(process.execPath).isFile());
assert.strictEqual(run(process.execPath, ['-p', '1+1']), '2');
assert.strictEqual(run(process.execPath, ['--version']), process.version);
const home = fs.mkdtempSync('/tmp/home-'), env = { ...process.env, HOME: home, PATH: `${home}/.local/bin:${path.dirname(process.execPath)}:/usr/bin:/bin` };
assert.match(run('npm', ['--version'], { env }), /^11\.\d+\.\d+$/);
assert.strictEqual(run('npx', ['--version'], { env }), run('npm', ['--version'], { env }));
// A program is searched for in the PATH that it is given, and nothing is said on standard error
if (process.arch === 'wasm32') assert.deepStrictEqual(spawnSync('npm', ['prefix', '-g'], { env, encoding: 'utf8' }).output, [null, `${home}/.local\n`, '']);
assert.strictEqual(spawnSync('node', ['-v'], { env: { PATH: '/nowhere' } }).error.code, 'ENOENT');
const from = path.join(home, 'tool');
fs.mkdirSync(from);
fs.writeFileSync(from + '/package.json', JSON.stringify({ name: 'a-tool', version: '1.0.0', bin: { 'a-tool': 'cli.js' } }));
fs.writeFileSync(from + '/cli.js', '#!/usr/bin/env node\nconsole.log("tool", process.argv.slice(2).join())', { mode: 0o755 });
const tar = run('npm', ['pack', '--silent'], { env, cwd: from });
run('npm', ['i', '-g', '--no-audit', '--no-fund', '--prefix', `${home}/.local`, path.join(from, tar)], { env, cwd: home });
assert.strictEqual(run('a-tool', ['x', 'y'], { env, cwd: home }), 'tool x,y');
console.log('ok');
