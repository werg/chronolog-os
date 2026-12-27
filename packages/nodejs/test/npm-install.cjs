// npm, the official package: install, run, ls, a global install and its command, against a registry in this program.
// Its argument is npm's npm-cli.js (on Linux, <node>/lib/node_modules/npm/bin/npm-cli.js).
const assert = require('assert'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const zlib = require('zlib'), crypto = require('crypto'), { spawn } = require('child_process');
process.exitCode = 1;
const npm = process.argv[2];
assert.ok(npm, "the argument is npm's npm-cli.js");
const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'npm-'))), work = path.join(top, 'w'), prefix = path.join(top, 'g');

// A package as the registry serves it: a gzipped tar with everything under package/
const tar = (files) => {
  const out = [];
  for (const [name, text, mode] of files) {
    const h = Buffer.alloc(512), body = Buffer.from(text);
    const octal = (v, at, width) => h.write(v.toString(8).padStart(width, '0') + '\0', at);
    h.write('package/' + name, 0);
    octal(mode ?? 0o644, 100, 7);
    octal(0, 108, 7);
    octal(0, 116, 7);
    octal(body.length, 124, 11);
    octal(0, 136, 11);
    h.write('        ', 148);
    h.write('0', 156);
    h.write('ustar\x0000', 257);
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    out.push(h, body, Buffer.alloc((512 - body.length % 512) % 512));
  }
  out.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(out));
};
const manifests = {
  dep: { name: 'dep', version: '1.2.0', main: 'i.js' },
  tool: { name: 'tool', version: '2.0.0', bin: { tool: 'c.js' }, dependencies: { dep: '^1.0.0' }, scripts: { postinstall: "node -e \"require('fs').writeFileSync('post','ran')\"" } },
};
const tarballs = {
  dep: tar([['package.json', JSON.stringify(manifests.dep)], ['i.js', "module.exports=n=>'dep '+n"]]),
  tool: tar([['package.json', JSON.stringify(manifests.tool)], ['c.js', "#!/usr/bin/env node\nconsole.log(require('dep')(process.argv.slice(2)),require('fs').readFileSync(__dirname+'/post','utf8'))\n", 0o755]]),
};
let base;
const registry = http.createServer((q, r) => {
  const name = q.url.slice(1).split('/')[0].split('?')[0];
  if (!manifests[name]) { r.statusCode = 404; return r.end('{}'); }
  if (q.url.endsWith('.tgz')) return r.end(tarballs[name]);
  const { version } = manifests[name];
  const dist = { tarball: `${base}${name}/-/${name}.tgz`, integrity: 'sha512-' + crypto.createHash('sha512').update(tarballs[name]).digest('base64') };
  r.setHeader('content-type', 'application/json');
  r.end(JSON.stringify({ name, 'dist-tags': { latest: version }, versions: { [version]: { ...manifests[name], hasInstallScript: !!manifests[name].scripts, dist } } }));
});

const run = (...args) => new Promise((done, failed) => {
  const env = {
    ...process.env, HOME: top, npm_config_registry: base, npm_config_prefix: prefix, npm_config_cache: path.join(top, 'c'), npm_config_userconfig: path.join(top, 'npmrc'),
    npm_config_update_notifier: 'false', PATH: [path.join(prefix, 'bin'), path.dirname(process.execPath), process.env.PATH].join(':'),
  };
  const child = spawn(process.execPath, args, { cwd: work, stdio: ['ignore', 'pipe', 'inherit'], env });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.on('close', (code, signal) => code === 0 ? done(out) : failed(new Error(`${args.join(' ')}: ${code} ${signal}\n${out}`)));
});

registry.listen(0, '127.0.0.1', async () => {
  base = `http://127.0.0.1:${registry.address().port}/`;
  try {
    fs.mkdirSync(path.join(work, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: 'w', version: '1.0.0', scripts: { hi: 'echo hi $npm_package_name && tool from-script' } }));
    await run(npm, 'install', 'tool', '--no-audit', '--no-fund');
    assert.strictEqual(fs.readFileSync(path.join(work, 'node_modules/tool/post'), 'utf8'), 'ran');
    assert.match(await run(npm, 'run', 'hi'), /^hi w\ndep from-script ran$/m);
    assert.match(await run(npm, 'ls'), /tool@2\.0\.0/);
    await run(npm, 'i', '-g', 'tool', '--no-audit', '--no-fund');
    assert.deepStrictEqual(fs.readdirSync(path.join(prefix, 'bin')), ['tool']);
    const said = await run('-e', "process.stdout.write(require('child_process').execSync('tool global; which tool'))");
    assert.strictEqual(said, `dep global ran\n${prefix}/bin/tool\n`);
    fs.rmSync(top, { recursive: true });
    process.exitCode = 0;
    console.log('ok');
  } finally {
    registry.close();
  }
});
