// SPDX-License-Identifier: MIT
// Default OS image includes directly-compiled WASI coding tools out of the box (zero presets):
// - chronolog-tools.wasm (native Rust WASI: zip, unzip, npm, npx, curl, wget, HTTPS Git)
// - js.wasm (QuickJS-NG -O2: node_modules, node:test, node --test, node:crypto, node:http loopback)
// - chronolog-shell.wasm (dd, chmod, ln, file, timeout + full native Chronolog/Tendril Git)
// - chronolog_pytest.py (zero-setup pytest-compatible runner)
// - serveOsPreview (live localhost HTTP preview directly from guest /mnt VFS)
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session'
import { seedStandardModules } from '@chronolog/materializer'
import { MemoryBytesStore } from '@chronolog/peer-session/kernel'
import { createOs, runOnOs, serveOsPreview } from '../packages/wasm-os/src/os.mjs'
import { installStarterPackages } from '../packages/wasm-os/src/packages.mjs'
import { tempDir } from './temp-dir.mjs';
import { imagePython } from './image-python.mjs';
import { present } from './present.mjs';
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.mjs'

/** `code` on the image's Python, with `modules` of the OS's sources and `files` beside them. */
function runPy(/** @type {string} */ code, /** @type {{ modules?: string[], files?: Record<string, string> }} */ { modules = [], files = {} } = {}) {
  const source = name => readFileSync(join(import.meta.dirname, '..', 'packages', 'wasm-os', 'src', name))
  return imagePython(code, { files: { ...files, ...Object.fromEntries(modules.map(name => [name, source(name)])) } })
}

test('in-guest chronolog_pytest discovers tests, supports raises/parametrize/skip/fixtures, and fails on unmet raises', async () => {
  const sample = [
    'import pytest',
    '@pytest.fixture',
    'def seed(): return 20',
    '@pytest.mark.parametrize("a,b,want", [(1, 2, 3), (4, 5, 9)])',
    'def test_add(a, b, want): assert a + b == want',
    'def test_fixtures(seed, tmp_path, monkeypatch, capsys):',
    '    p = tmp_path / "f.txt"; p.write_text("hi")',
    '    monkeypatch.setenv("CL_TEST_K", "ok")',
    '    print("hello-cap")',
    '    assert seed == 20 and p.read_text() == "hi" and capsys.readouterr().out.strip() == "hello-cap"',
    'def test_raises():',
    '    with pytest.raises(ValueError, match="boom"): raise ValueError("big boom")',
    '@pytest.mark.skip(reason="demo")',
    'def test_skipped(): assert False',
  ].join('\n')
  const raises = [
    'import pytest',
    'def test_must_fail():',
    '    with pytest.raises(ValueError): pass',
  ].join('\n')

  const out = await runPy(`
import chronolog_pytest as cp
assert cp.main(['-v', 'test_sample.py'], cwd='.', builtin_only=True) == 0
assert cp.main(['bad_raises.py'], cwd='.', builtin_only=True) == 1
print('OK')
`, { modules: ['chronolog_pytest.py'], files: { 'test_sample.py': sample, 'bad_raises.py': raises } })
  assert.match(out, /4 passed, 0 failed, 1 skipped/u)
  assert.match(out, /DID NOT RAISE/u)
  assert.equal(out.trim().split('\n').at(-1), 'OK')
})

test('guest OS shell runs native WASI chronolog-tools (zip, unzip, npm), dd, node --test, node:crypto, node:http loopback, and serveOsPreview', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, {
    creator,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()

  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()

  // Bare createOs with ONLY directly-compiled WASI coding tools (ZERO Python needed!)
  await createOs(app, { name: 'dev', packages: {} })
  await installStarterPackages(app, { name: 'dev', packages: ['js', 'node', 'oxc', 'fd', 'tree-sitter', 'wasm-tools', 'chronolog-tools'] })

  // 1. Shell coreutils (dd, chmod, ln, file, timeout, which) + JS node_modules, node --test, node:crypto, node:http loopback
  const core = await runOnOs(app, {
    name: 'dev',
    cmd: [
      'set -e',
      'mkdir -p /mnt/proj/node_modules/tiny-math /mnt/site',
      'printf \'{"name":"tiny-math","type":"module","exports":{".":"./index.mjs"}}\' > /mnt/proj/node_modules/tiny-math/package.json',
      'printf \'export const mul = (a, b) => a * b;\\n\' > /mnt/proj/node_modules/tiny-math/index.mjs',
      'printf \'import assert from "node:assert/strict"; import test from "node:test"; import crypto from "node:crypto"; import http from "node:http"; import { mul } from "tiny-math"; test("mul+crypto+http", async () => { assert.equal(mul(6, 7), 42); assert.equal(crypto.createHash("sha256").update("abc").digest("hex"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"); assert.match(crypto.randomUUID(), /^[0-9a-f-]{36}$/u); const srv = http.createServer((req, res) => { res.writeHead(200, {"content-type":"application/json"}); res.end(JSON.stringify({ url: req.url })); }).listen(0); const r = await fetch("http://127.0.0.1:" + srv.address().port + "/ping"); assert.equal(r.status, 200); assert.equal((await r.json()).url, "/ping"); srv.close(); });\\n\' > /mnt/proj/app.test.mjs',
      'chmod +x /mnt/proj/app.test.mjs',
      'ln -sf /mnt/proj/app.test.mjs /mnt/proj/link.mjs',
      'file /mnt/proj/node_modules/tiny-math/package.json',
      'dd if=/dev/zero bs=512 count=4 status=none | wc -c',
      'timeout 5 node --test /mnt/proj',
      'which node oxc fd chmod dd timeout npm curl wget zip unzip',
      'printf "<h1>hello preview</h1>" > /mnt/site/index.html',
    ].join(' && '),
  })
  assert.equal(core.result?.exitCode, 0, core.result?.stderr)
  assert.match(core.result.stdout, /JSON data/u)
  assert.match(core.result.stdout, /\b2048\b/u)
  assert.match(core.result.stdout, /✔ mul\+crypto\+http/u)
  assert.match(core.result.stdout, /\/pkg\/node/u)
  assert.match(core.result.stdout, /\/pkg\/chronolog-tools\/npm/u)
  assert.match(core.result.stdout, /builtin:dd/u)

  // 2. Native Rust WASI chronolog-tools: zip/unzip, npm init + npm run (zero Python!)
  const nativeTools = await runOnOs(app, {
    name: 'dev',
    cmd: [
      'set -e',
      'mkdir -p /mnt/work && cd /mnt/work',
      'printf "seed\\n" > in.txt',
      'cp in.txt out.txt',
      'zip -q bundle.zip in.txt out.txt',
      'unzip -q -d unpacked bundle.zip',
      'cat unpacked/out.txt',
      'npm init -y >/dev/null',
      'printf \'{"name":"w","scripts":{"hello":"echo npm-script-ok"}}\' > package.json',
      'npm run hello',
      'fd . /mnt/proj && oxc ast /mnt/proj/node_modules/tiny-math/index.mjs >/dev/null',
    ].join(' && '),
  })
  assert.equal(nativeTools.result?.exitCode, 0, nativeTools.result?.stderr)
  assert.match(nativeTools.result.stdout, /npm-script-ok/u)
  assert.match(nativeTools.result.stdout, /app\.test\.mjs/u)

  // 3. Live localhost HTTP preview server directly over guest VFS (/mnt/site) + path traversal rejection
  const { get: httpGet } = await import('node:http')
  const preview = await serveOsPreview(app, { dir: '/mnt/site' })
  t.after(() => preview.close())
  const okRes = await fetch(preview.url + '/')
  assert.equal(okRes.status, 200)
  assert.equal(await okRes.text(), '<h1>hello preview</h1>')
  const badStatus = await new Promise((res, rej) => {
    httpGet({ host: preview.host, port: preview.port, path: '/../proj/app.test.mjs' }, r => { r.resume(); res(r.statusCode) }).on('error', rej)
  })
  assert.equal(badStatus, 400, 'PREVIEW_TRAVERSAL_REJECTED')
})

test('native Chronolog/Tendril Git supports switch, restore, reset, rm, mv, stash, tag, clean, blame, amend, 3-way merge, conflicts, ls-remote, fetch, and chronolog/source sync', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const alice = createLogIdentity()
  const bob = createLogIdentity()
  const genesis = await createLog(host, {
    creator: alice,
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs', 'source'] }],
  })
  await admitPrincipal(host, genesis.logId, { admitter: alice, principalHex: bob.publicKeyHex, role: 'writer', accountId: 'bob' })

  const submitter = await LogApplicationSession.open({
    genesis, host, identity: alice, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
  })
  const truster = await LogApplicationSession.open({
    genesis, host, identity: bob, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'trust', trustedSigners: new Set([alice.id]), threshold: 1 }, attest: false },
  })
  t.after(() => submitter.close())
  t.after(() => truster.close())
  await submitter.sync()

  const std = await seedStandardModules(submitter.cas)
  assert.equal((await submitter.session.bindTopic({ domain: 'os', topic: 'source', module: std['chronolog/source'], exportName: 'sourceRepo', imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await submitter.sync()
  await createOs(submitter, { name: 'dev', packages: {} })

  // 1. Core workflow
  const r1 = await runOnOs(submitter, {
    name: 'dev',
    cmd: [
      'set -e',
      'mkdir -p /mnt/repo && cd /mnt/repo',
      'git init -b main >/dev/null',
      'git config user.name Alice && git config user.email alice@example.test',
      'printf "line1\\nline2\\n" > app.txt',
      'printf "keep\\n" > old.txt',
      'git status --porcelain',
      'git add app.txt old.txt',
      'git diff --staged --stat',
      'GIT_AUTHOR_DATE="1700000000 +0000" GIT_COMMITTER_DATE="1700000000 +0000" git commit -m "init" >/dev/null',
      'GIT_AUTHOR_DATE="1700000005 +0000" GIT_COMMITTER_DATE="1700000005 +0000" git commit --amend -m "init-amended" >/dev/null',
      'git log -1 --oneline',
      'git rev-parse --abbrev-ref HEAD',
      'git rev-parse --show-toplevel',
      'git show HEAD:app.txt',
      'git blame app.txt',
      'git mv old.txt renamed.txt',
      'GIT_AUTHOR_DATE="1700000010 +0000" GIT_COMMITTER_DATE="1700000010 +0000" git commit -m "rename old" >/dev/null',
      'git tag v1.0',
      'git tag',
      'printf "temp\\n" > junk.tmp',
      'git clean -n',
      'git clean -f',
      'test ! -f junk.tmp',
      'printf "wip-change\\n" >> app.txt',
      'git stash push -m "save-wip"',
      'git stash list',
      'grep -q "^line2$" app.txt && ! grep -q "wip-change" app.txt',
      'git stash pop',
      'grep -q "wip-change" app.txt',
      'git restore app.txt',
      '! grep -q "wip-change" app.txt',
      'git rm renamed.txt >/dev/null',
      'git restore --staged renamed.txt',
      'git restore renamed.txt',
      'test -f renamed.txt',
    ].join(' && '),
  })
  assert.equal(r1.result?.exitCode, 0, r1.result?.stderr)
  assert.match(r1.result.stdout, /\?\? app\.txt/u)
  assert.match(r1.result.stdout, /init-amended/u)
  assert.match(r1.result.stdout, /^main$/mu)
  assert.match(r1.result.stdout, /^\/mnt\/repo$/mu)
  assert.match(r1.result.stdout, /Alice/u)
  assert.match(r1.result.stdout, /^v1\.0$/mu)
  assert.match(r1.result.stdout, /Would remove junk\.tmp/u)
  assert.match(r1.result.stdout, /stash@\{0\}: .*save-wip/u)

  // 2. Branching + 3-way merge + push merge commit & tag to tendril::source + ls-remote + clone + fetch
  const r2 = await runOnOs(submitter, {
    name: 'dev',
    writes: ['source'],
    cmd: [
      'set -e',
      'cd /mnt/repo',
      'git switch -c feat >/dev/null',
      'printf "feature-only\\n" > feat.txt',
      'git add feat.txt',
      'GIT_AUTHOR_DATE="1700000020 +0000" GIT_COMMITTER_DATE="1700000020 +0000" git commit -m "add feat" >/dev/null',
      'git switch main >/dev/null',
      'printf "main-only\\n" > main.txt',
      'git add main.txt',
      'GIT_AUTHOR_DATE="1700000030 +0000" GIT_COMMITTER_DATE="1700000030 +0000" git commit -m "add main" >/dev/null',
      'GIT_AUTHOR_DATE="1700000040 +0000" GIT_COMMITTER_DATE="1700000040 +0000" git merge feat -m "merge feat into main"',
      'git diff HEAD~1..HEAD --stat',
      'git remote add origin tendril::source',
      'git push origin main >/dev/null',
      'git branch -d feat',
      'git rev-parse HEAD',
    ].join(' && '),
  })
  assert.equal(r2.result?.exitCode, 0, r2.result?.stderr)
  const mergeSha = present(r2.result.stdout.trim().split('\n').at(-1))
  assert.match(mergeSha, /^[0-9a-f]{40}$/u)

  const r2Tag = await runOnOs(submitter, {
    name: 'dev',
    writes: ['source'],
    cmd: 'cd /mnt/repo && git push origin refs/tags/v1.0 >/dev/null',
  })
  assert.equal(r2Tag.result?.exitCode, 0, r2Tag.result?.stderr)

  const r2Clone = await runOnOs(submitter, {
    name: 'dev',
    cmd: [
      'set -e',
      'git ls-remote tendril::source',
      'git clone tendril::source /mnt/cloned >/dev/null',
      'cd /mnt/cloned',
      'cat feat.txt main.txt',
      'git fetch origin',
      'git rev-parse origin/main',
    ].join(' && '),
  })
  assert.equal(r2Clone.result?.exitCode, 0, r2Clone.result?.stderr)
  assert.match(r2Clone.result.stdout, /refs\/heads\/main/u)
  assert.match(r2Clone.result.stdout, /refs\/tags\/v1\.0/u)
  assert.match(r2Clone.result.stdout, /feature-only/u)
  assert.match(r2Clone.result.stdout, /main-only/u)
  assert.equal(r2Clone.result.stdout.trim().split('\n').at(-1), mergeSha)

  const mainResolved = await submitter.query('source', { kind: 'resolve', ref: 'main' })
  assert.equal(mainResolved.sha, mergeSha)
  const tagResolved = await submitter.query('source', { kind: 'resolve', ref: 'refs/tags/v1.0' })
  assert.match(tagResolved.sha ?? '', /^[0-9a-f]{40}$/u)
  const mergeLog = await submitter.query('source', { kind: 'log', ref: mergeSha, limit: 1 })
  assert.equal(mergeLog?.commits?.[0]?.parents?.length, 2, 'merge commit preserves both parents in chronolog/source')

  await truster.sync()
  assert.equal((await truster.query('source', { kind: 'resolve', ref: 'main' })).sha, mergeSha)
  assert.equal((await truster.query('source', { kind: 'resolve', ref: 'refs/tags/v1.0' })).sha, tagResolved.sha)

  // 3. Nearest rejected operation: conflicting 3-way merge writes conflict markers & exits non-zero; reset --hard recovers
  const r3 = await runOnOs(submitter, {
    name: 'dev',
    cmd: [
      'cd /mnt/repo',
      'git switch -c side >/dev/null',
      'printf "side-version\\n" > app.txt',
      'git add app.txt',
      'GIT_AUTHOR_DATE="1700000050 +0000" GIT_COMMITTER_DATE="1700000050 +0000" git commit -m "side edit" >/dev/null',
      'git switch main >/dev/null',
      'printf "main-version\\n" > app.txt',
      'git add app.txt',
      'GIT_AUTHOR_DATE="1700000060 +0000" GIT_COMMITTER_DATE="1700000060 +0000" git commit -m "main edit" >/dev/null',
      'git merge side; rc=$?; echo "MERGE_RC=$rc"',
      'cat app.txt',
      'git reset --hard HEAD~1 >/dev/null',
      'git rev-parse HEAD',
      'git tag -d v1.0',
    ].join('; '),
  })
  assert.equal(r3.result?.exitCode, 0, r3.result?.stderr)
  assert.match(r3.result.stdout, /MERGE_RC=1/u)
  assert.match(r3.result.stdout, /<<<<<<< HEAD/u)
  assert.match(r3.result.stdout, /main-version/u)
  assert.match(r3.result.stdout, /side-version/u)
  assert.match(r3.result.stdout, />>>>>>> side/u)
  assert.match(r3.result.stdout, new RegExp(mergeSha, 'u'))
  assert.match(r3.result.stdout, /Deleted tag 'v1\.0'/u)
})

// Each expected output is what Node 24 prints for the same program.
test('node answers as Node 24 does: inspect, the event loop, require and child_process, node:fs/promises, stdin and node --test', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { creator, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }] })
  const app = await LogApplicationSession.open({
    genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0, derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev', packages: {} })
  await installStarterPackages(app, { name: 'dev', packages: ['node'] })

  const sh = async (/** @type {string} */ cmd) => {
    const { result } = await runOnOs(app, { name: 'dev', cmd, cwd: '/mnt' })
    return { stdout: present(result).stdout, stderr: present(result).stderr, exitCode: present(result).exitCode }
  }
  const prints = async (/** @type {string} */ cmd, /** @type {string[]} */ lines) => {
    const got = await sh(cmd)
    assert.equal(got.stdout, lines.join('\n') + '\n', got.stderr)
  }

  await prints(`node -p '[..."aab"].reduce((m, c) => (m[c] = (m[c] ?? 0) + 1, m), {})'`, ['{ a: 2, b: 1 }'])
  await prints(`node -e 'class Box { x = 1 }; const c = {}; c.self = c; console.log(Object.groupBy([1,2,3], n => n % 2 ? "odd" : "even"), new Map([["a", 1]]), new Box(), { f() {}, d: { e: { g: {} } } }, c); console.log([true,false,true,false,true,false,true])'`, [
    `[Object: null prototype] { odd: [ 1, 3 ], even: [ 2 ] } Map(1) { 'a' => 1 } Box { x: 1 } { f: [Function: f], d: { e: { g: {} } } } <ref *1> { self: [Circular *1] }`,
    '[', '  true, false,', '  true, false,', '  true, false,', '  true', ']'])
  await prints(`node -e 'setImmediate(() => console.log("immediate")); setTimeout(() => console.log("timer"), 5); Promise.resolve().then(() => console.log("micro")); process.nextTick(() => console.log("tick")); console.log("sync")'`,
    ['sync', 'tick', 'micro', 'immediate', 'timer'])
  await prints(`echo '{"a":1}' | node -e 'let s = ""; process.stdin.on("data", d => s += d).on("end", () => console.log(JSON.parse(s).a + 1))'`, ['2'])
  await prints(`node -e 'console.log(Buffer.from("hé").toString("base64"), new URL("/b?x=1", "https://h.test/a").href, structuredClone({ d: 1 }), require("crypto").createHash("sha1").update("abc").digest("hex").slice(0, 8))'`,
    ['aMOp https://h.test/b?x=1 { d: 1 } a9993e36'])

  await prints(`cat > c.cjs <<'E'
const { EventEmitter } = require('events'); const util = require('util')
const e = new EventEmitter(); e.once('x', v => console.log('got', v)); e.emit('x', 1); console.log(e.emit('x', 2), util.format('%s %d %j', 'a', 1.5, { b: 2 }))
module.exports = { q: 1 }
E
node c.cjs; node -e 'console.log(require("./c.cjs").q)'; node -e 'const {execSync, spawnSync} = require("child_process"); console.log(execSync("echo sub").toString().trim(), spawnSync("sh", ["-c", "echo out; exit 5"]).status, execSync("tr a-z A-Z", { input: "in", encoding: "utf8" }))'`,
    ['got 1', 'false a 1.5 {"b":2}', 'got 1', 'false a 1.5 {"b":2}', '1', 'sub 5 IN'])

  // Commands the shell has built in start as programs do.
  await prints(`node -e 'const c = require("child_process"); console.log(c.execFileSync("ls", ["-d", "/pkg"], { encoding: "utf8" }).trim(), c.spawnSync("sort", [], { input: "b\\na\\n", encoding: "utf8" }).stdout.split("\\n"), c.spawnSync("nosuch").error.code)'`,
    ["/pkg [ 'a', 'b', '' ] ENOENT"])

  await prints(`cat > app.mjs <<'E'
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises'
await mkdir('data/x', { recursive: true }); await writeFile('data/x/a.json', JSON.stringify({ n: [1, 2] }))
console.log(JSON.parse(await readFile('data/x/a.json', 'utf8')), await readdir('data'), process.argv.slice(2))
await readFile('missing').catch(error => console.log(error.code))
process.exitCode = 4
E
node app.mjs one 'two three'; echo $?`, ['{ n: [ 1, 2 ] } [ \'x\' ] [ \'one\', \'two three\' ]', 'ENOENT', '4'])

  const failed = await sh(`mkdir -p suite/test && cd suite && echo "import test from 'node:test'; test('good', () => {})" > test/good.test.mjs && node --test >/dev/null; echo $?; echo "import test from 'node:test'; test('bad', () => { throw new Error('x') }); test('later', () => {})" > test/bad.test.mjs; node --test; echo $?`)
  assert.match(failed.stdout, /^0\n✖ bad \(/u, failed.stderr)
  assert.match(failed.stdout, /\n✔ later \([\s\S]*\nℹ tests 3\n[\s\S]*ℹ pass 2\nℹ fail 1\n[\s\S]*✖ failing tests:[\s\S]*\n1\n$/u)

  const thrown = await sh(`node -e 'throw new TypeError("bad thing")'`)
  assert.equal(thrown.exitCode, 1)
  assert.match(thrown.stderr, /^TypeError: bad thing\n/u)
  assert.equal((await sh(`node -e 'Promise.reject(new Error("unhandled"))'`)).exitCode, 1)
  assert.equal((await sh(`node -e 'process.exit(9)'`)).exitCode, 9)
})

test('node streams print what Node prints, and commands of npm packages get their arguments, their input and their own imports', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { creator, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }] })
  const app = await LogApplicationSession.open({
    genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0, derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev', packages: {} })
  await installStarterPackages(app, { name: 'dev', packages: ['node', 'chronolog-tools'] })
  const sh = async (/** @type {string} */ cmd) => present((await runOnOs(app, { name: 'dev', cmd, cwd: '/mnt' })).result)

  const program = readFileSync(new URL('../packages/wasm-os/crates/chronolog-js/test/streams.mjs', import.meta.url), 'utf8')
  const dir = tempDir(t, 'node-streams-')
  writeFileSync(join(dir, 'streams.mjs'), program)
  writeFileSync(join(dir, 'hello.mjs'), "export default 'hello'\n")
  const expected = execFileSync(process.execPath, ['streams.mjs'], { cwd: dir, encoding: 'utf8' })
  assert.match(expected, /\nto stdout\n$/u)
  const streams = await sh(`echo "export default 'hello'" > hello.mjs; cat > streams.mjs <<'PROGRAM'\n${program}\nPROGRAM\nnode streams.mjs`)
  assert.equal(streams.stdout, expected, streams.stderr)

  // Every other module of Node's, and WebAssembly: the same answers, line for line
  for (const [name, last] of /** @type {const} */ ([['modules.mjs', /\nprocess \[/u], ['webassembly.mjs', /\nCompileError true\n$/u]])) {
    const source = readFileSync(new URL(`../packages/wasm-os/crates/chronolog-js/test/${name}`, import.meta.url), 'utf8')
    writeFileSync(join(dir, name), source)
    const answers = execFileSync(process.execPath, ['--no-warnings', name], { cwd: dir, encoding: 'utf8' })
    assert.match(answers, last)
    const same = await sh(`cat > ${name} <<'PROGRAM'\n${source}\nPROGRAM\nnode --no-warnings ${name}`)
    assert.equal(same.stdout, answers, same.stderr)
  }

  // As `npm install` leaves a package with a command
  const packaged = await sh(`mkdir -p node_modules/.bin node_modules/tool/src
printf '#!/bin/sh\\nexec node "$(dirname "$0")/../tool/cli.mjs" "$@"\\n' > node_modules/.bin/tool
echo '{"name":"tool","imports":{"#case":{"browser":"./no.js","default":"./src/case.mjs"},"#p":"node:path"}}' > node_modules/tool/package.json
echo 'export const upper = s => s.toUpperCase()' > node_modules/tool/src/case.mjs
cat > node_modules/tool/cli.mjs <<'E'
import { upper } from '#case'
import { basename } from '#p'
let input = ''
for await (const chunk of process.stdin) input += chunk
console.log(basename(process.argv[1]), process.argv.slice(2).join('|'), upper(input.trim()))
E
echo '{"name":"app","scripts":{"up":"tr a-z A-Z","prebuild":"echo before","build":"tool built"}}' > package.json
echo piped | npx tool v7 'two words'; npx tool none; npm run build -- 'it is'; echo script | npm run up; echo "import '#absent'" > absent.mjs; node absent.mjs`)
  assert.match(packaged.stdout, /^cli\.mjs v7\|two words PIPED\ncli\.mjs none \n[\s\S]*before\n[\s\S]*cli\.mjs built\|it is \n[\s\S]*SCRIPT\n$/u, packaged.stderr)
  assert.match(packaged.stderr, /ERR_PACKAGE_IMPORT_NOT_DEFINED/u)

  // Nothing is cut short, random bytes are new each time, and a loop without an end stops
  const files = await sh(`dd if=/dev/zero of=big bs=1M count=20 status=none; wc -c < big
[ "$(head -c 9 /dev/urandom | base64)" != "$(head -c 9 /dev/urandom | base64)" ] && echo new
timeout 0.5 sh -c 'while :; do :; done'; echo "ended $?"`)
  assert.equal(files.stdout, '20971520\nnew\nended 124\n', files.stderr)

  // TypeScript needs over 100 MiB; past the limit a program is told why it stopped
  const room = await sh(`node -e 'const all = []; for (let i = 0; i < 120; i++) all.push(new Uint8Array(1 << 20).fill(1)); console.log(all.length)'`)
  assert.equal(room.stdout, '120\n', room.stderr)
  const full = await sh(`node -e 'const all = []; for (;;) all.push(new Array(1e5).fill(1.5))'`)
  assert.notEqual(full.exitCode, 0)
  assert.match(full.stderr, /out of memory/u)
})

// Each expected line is what CPython 3.13 prints for the same program on Linux.
test('python3 has sqlite3, runs asyncio, and starts itself and the shell\'s commands with subprocess', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() })
  const creator = createLogIdentity()
  const genesis = await createLog(host, { creator, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['os/dev', 'vfs'] }] })
  const app = await LogApplicationSession.open({
    genesis, host, identity: creator, store: new MemoryBytesStore(), syncIntervalMs: 0, derive: { policy: { mode: 'execute' } },
  })
  t.after(() => app.close())
  await app.sync()
  const std = await seedStandardModules(app.cas)
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: { takesFrom: COMMAND_SENDERS } })).ok, true)
  await app.sync()
  await createOs(app, { name: 'dev' })

  const python = async (/** @type {string} */ program) => {
    const { result } = await runOnOs(app, { name: 'dev', cmd: `python3 - <<'E'\n${program}\nE`, cwd: '/mnt' })
    return [present(result).stdout, present(result).exitCode, present(result).stderr]
  }
  const prints = async (/** @type {string} */ program, /** @type {string[]} */ lines) => {
    const [stdout, exitCode, stderr] = await python(program)
    assert.equal(stdout, lines.join('\n') + '\n', String(stderr))
    assert.equal(exitCode, 0)
  }

  await prints(`import sqlite3
db = sqlite3.connect('shop.db')
with db:
    db.execute('create table item(name text primary key, price real)')
    db.executemany('insert into item values (?, ?)', [('a', 2), ('b', 3.5)])
try:
    with db:
        db.execute('insert into item values (?, ?)', ('c', 1)); db.execute('insert into item values (?, ?)', ('a', 9))
except sqlite3.IntegrityError as error:
    print(error)
db.close()
print(sqlite3.connect('shop.db').execute('select count(*), sum(price), json_group_array(name) from item').fetchone())`,
    ['UNIQUE constraint failed: item.name', `(2, 5.5, '["a","b"]')`])

  await prints(`import asyncio
async def one(n):
    await asyncio.sleep(0.01 * (3 - n)); return n
async def main():
    async with asyncio.TaskGroup() as group: tasks = [group.create_task(one(i)) for i in range(3)]
    print([task.result() for task in tasks], await asyncio.gather(one(1), one(2)), await asyncio.to_thread(pow, 2, 5))
    child = await asyncio.create_subprocess_exec('sort', stdin=-1, stdout=-1)
    print((await child.communicate(b'b\\na\\n'))[0], child.returncode)
    print(await (await asyncio.create_subprocess_shell('exit 7')).wait())
    try: await asyncio.wait_for(asyncio.sleep(10), 0.01)
    except TimeoutError: print('timed out')
asyncio.run(main())`, ['[0, 1, 2] [1, 2] 32', `b'a\\nb\\n' 0`, '7', 'timed out'])

  await prints(`import subprocess, sys, shutil
print(subprocess.check_output([sys.executable, '-c', 'print(6 * 7)'], text=True).strip())
done = subprocess.run(['sort'], input='b\\na\\n', capture_output=True, text=True); print(done.args, done.stdout.split())
with subprocess.Popen(['sort'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as child:
    print(child.communicate('2\\n1\\n')[0].split())
print(bool(shutil.which('git')), bool(shutil.which('sh')), shutil.which('nosuch'))
try: subprocess.run(['nosuch'])
except FileNotFoundError as error: print(error.filename)`, ['42', `['sort'] ['a', 'b']`, `['1', '2']`, 'True True None', 'nosuch'])

  const [, failed, stderr] = await python('import asyncio\nasync def main(): raise ValueError("bad")\nasyncio.run(main())')
  assert.equal(failed, 1)
  assert.match(String(stderr), /\nValueError: bad\n$/u)
})
