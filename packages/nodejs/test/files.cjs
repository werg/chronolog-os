// The file system, with links and recursive copies, compressed streams between files, and what node:os says.
const assert = require('assert'), fs = require('fs'), path = require('path'), os = require('os'), zlib = require('zlib');
const { pipeline } = require('stream/promises');
process.exitCode = 1;
(async () => {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'files-'))), d = path.join(top, 'd');
  fs.mkdirSync(d);
  fs.writeFileSync(d + '/x', 'hé');
  fs.appendFileSync(d + '/x', '!');
  assert.deepStrictEqual([fs.readFileSync(d + '/x', 'utf8'), fs.statSync(d + '/x').size, fs.readdirSync(d)], ['hé!', 4, ['x']]);
  fs.symlinkSync('x', d + '/l');
  assert.deepStrictEqual([fs.readlinkSync(d + '/l'), fs.realpathSync(d + '/l'), fs.lstatSync(d + '/l').isSymbolicLink()], ['x', d + '/x', true]);
  await fs.promises.mkdir(d + '/a/b/c', { recursive: true });
  await fs.promises.writeFile(d + '/a/b/c/f', '1');
  assert.deepStrictEqual((await fs.promises.readdir(d, { recursive: true })).sort(), ['a', 'a/b', 'a/b/c', 'a/b/c/f', 'l', 'x']);
  await fs.promises.cp(d + '/a', d + '/z', { recursive: true });
  assert.strictEqual(fs.readFileSync(d + '/z/b/c/f', 'utf8'), '1');
  await fs.promises.rm(d, { recursive: true });
  assert.strictEqual(fs.existsSync(d), false);

  await pipeline(fs.createReadStream(__filename), zlib.createGzip(), fs.createWriteStream(top + '/o.gz'));
  await pipeline(fs.createReadStream(top + '/o.gz'), zlib.createGunzip(), fs.createWriteStream(top + '/o'));
  assert.deepStrictEqual(fs.readFileSync(top + '/o'), fs.readFileSync(__filename));
  assert.strictEqual(String(zlib.brotliDecompressSync(zlib.brotliCompressSync('br'))), 'br');
  assert.strictEqual(String(zlib.zstdDecompressSync(zlib.zstdCompressSync(Buffer.from('zs')))), 'zs');
  await fs.promises.rm(top, { recursive: true });

  assert.strictEqual(os.platform(), 'linux');
  assert.strictEqual(os.cpus().length > 0, true);
  for (const s of [os.hostname(), os.homedir(), os.userInfo().username]) assert.notStrictEqual(s, '');
  process.exitCode = 0;
  console.log('ok');
})();
