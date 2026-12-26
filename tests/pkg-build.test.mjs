// SPDX-License-Identifier: MIT
// `pkg build` (packages/wasm-os/src/pkg-build.mjs): what it asks `nix` for, how a build is named, and
// a build in the OS from its derivation to an installed command. nix and nixpkgs themselves are
// tested in nix-eval.test.mjs, the reading of derivations in the crate chronolog-pkg-build.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { createOs } from '../packages/wasm-os/src/os.mjs'
import { openSandbox } from '../packages/wasm-os/src/sandbox.mjs'
import { openScratchLog } from '../packages/wasm-os/src/nix/smoke.mjs'
import { buildPackage, buildSource, createPackageBuilder, installPackageBuild, nixArguments, nixBuildSpec, servePackageBuilds } from '../packages/wasm-os/src/pkg-build.mjs'

const sha256 = (/** @type {Uint8Array | string} */ data) => createHash('sha256').update(data).digest('hex')
/** @param {string} name @param {string} seed */
const storePath = (name, seed) => `/nix/store/${seed.repeat(32)}-${name}`

test('a word names an attribute, a directory or a tarball, and nix is asked for its recipe', () => {
  assert.deepEqual(buildSource('nixpkgs#lua5_4'), { attr: 'lua5_4' })
  assert.deepEqual(buildSource('./src/../hello', '/mnt/home'), { dir: '/mnt/home/hello' })
  assert.deepEqual(buildSource('https://example.org/a-1.0.tar.gz#sha256=' + 'a'.repeat(64)), { url: 'https://example.org/a-1.0.tar.gz', sha256: 'a'.repeat(64) })
  assert.deepEqual(nixArguments({ attr: 'python3Packages.six' }), ['nixpkgs#python3Packages.six'])
  assert.deepEqual(nixArguments({ dir: '/mnt/p' }, { recipe: true }), ['--file', '/mnt/p/default.nix'])
  const [flag, expression] = nixArguments({ dir: '/mnt/it is "${x}"' })
  assert.equal(flag, '--expr')
  assert.ok(expression.includes('src = /. + "/mnt/it is \\"\\${x}\\""'), expression)
  assert.ok(nixArguments({ url: 'https://example.org/a-1.0.tar.gz', sha256: 'a'.repeat(64) })[1].includes('name = "a-1.0"'))
  for (const wrong of [{ attr: 'hello; rm' }, { dir: '/etc' }, { dir: '/mnt/../etc' }, { url: 'http://example.org/a.tar', sha256: 'a'.repeat(64) }, { url: 'https://example.org/a.tar' }]) {
    assert.throws(() => nixArguments(wrong), { code: 'PKG_BUILD_SOURCE_INVALID' }, JSON.stringify(wrong))
  }
})

test('a build is named by its derivation, the image and the packages that took the place of its tools', async () => {
  const build = { derivation: storePath('x-1.0.drv', '0'), uses: ['cp', 'sed'], image: 'image-1', packages: { sed: 'cas:sha256-a' } }
  const base = await nixBuildSpec(build)
  assert.deepEqual(await nixBuildSpec({ ...build, packages: { ...build.packages, figlet: 'cas:sha256-b' } }), base)
  for (const other of [{ derivation: storePath('x-1.0.drv', '1') }, { image: 'image-2' }, { packages: { sed: 'cas:sha256-c' } }]) {
    assert.notEqual((await nixBuildSpec({ ...build, ...other })).source, base.source, JSON.stringify(other))
  }
})

/** (module (memory (export "memory") 1) (func (export "_start"))), as large as programs are: a custom section of 1 MiB follows */
const PROGRAM = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1,
  7, 0x13, 2, 6, ...Buffer.from('memory'), 2, 0, 6, ...Buffer.from('_start'), 0, 0, 0x0a, 4, 1, 2, 0, 0x0b,
  0, 0x80, 0x80, 0xc0, 0, 1, 0x70, ...new Uint8Array(2 ** 20 - 2).fill(7)])
const ADDRESS = 'https://example.org/show.wasm'
const CACHED = `https://cache.nixos.org/${'1'.repeat(32)}.narinfo`

const WORD = `https://cache.nixos.org/${'8'.repeat(32)}.narinfo`

/** Answers the program at its address, and says that nixpkgs' cache has none. @param {URL | RequestInfo} url */
const web = async url => String(url).endsWith('.narinfo') ? new Response('', { status: 404 }) : new Response(PROGRAM)

/** A Nix archive of one file, in these directories. @param {Uint8Array} file @param {string[]} [within] */
function archive(file, within = []) {
  const strings = ['nix-archive-1', ...within.flatMap(name => ['(', 'type', 'directory', 'entry', '(', 'name', name, 'node']), '(', 'type', 'regular', 'contents', file, ')',
    ...within.flatMap(() => [')', ')'])].map(value => Buffer.from(value))
  return Buffer.concat(strings.flatMap(value => {
    const size = Buffer.alloc(8)
    size.writeUInt32LE(value.length)
    return [size, value, Buffer.alloc((8 - value.length % 8) % 8)]
  }))
}

/** A plan as `nix build --plan` writes it: a package that installs a program it fetches. @param {string} script @param {string} [seed] tells its derivation from another plan's */
function planOf(script, seed = '2') {
  const [fetched, word, out] = [storePath('show.wasm', '1'), storePath('word-1.0', '8'), storePath('show-2.0', seed)]
  const text = (/** @type {string} */ value) => JSON.stringify(value)
  /** @param {string} path @param {string} hash @param {string} inputs @param {string} builder @param {string[]} args @param {Record<string, string>} env */
  const derive = (path, hash, inputs, builder, args, env) => `Derive([("out",${text(path)},"${hash && 'sha256'}","${hash}")],[${inputs}],[],"x86_64-linux",${text(builder)},[${args.map(text).join(',')}],[${
    Object.entries({ ...env, out: path }).map(([key, value]) => `(${text(key)},${text(value)})`).join(',')}])`
  return JSON.stringify({ format: 'chronolog-nix-plan/v1', roots: [`${out}.drv`], packages: {}, sources: {}, derivations: {
    [`${fetched}.drv`]: derive(fetched, sha256(PROGRAM), '', 'builtin:fetchurl', [], { url: ADDRESS, executable: '1' }),
    [`${out}.drv`]: derive(out, '', `("${fetched}.drv",["out"]),("${word}.drv",["out"])`, '/bin/sh', ['-ec', script], { fetched, word, pname: 'show', version: '2.0' }),
    [`${word}.drv`]: derive(word, '', '', '/bin/sh', ['-ec', 'mkdir -p $out/include; echo "#define WORD \\"hello\\"" > $out/include/word.h'], { pname: 'word', version: '1.0' }),
  } })
}
const INSTALLS = 'echo building; mkdir -p $out/bin; cp $fetched $out/bin/show'

/** @type {ReturnType<typeof startOs> | undefined} */
let os
async function startOs() {
  const { app } = await openScratchLog(['vfs', 'os/dev'])
  await createOs(app, { name: 'dev' })
  return { app, sandbox: await openSandbox(app, { name: 'dev' }) }
}

/** The OS of these tests, with these plans on its drive. @param {Record<string, string>} plans */
async function openOs(plans) {
  const { app, sandbox } = await (os ??= startOs())
  for (const [name, plan] of Object.entries(plans)) await sandbox.fs.write(`/mnt/${name}.json`, plan)
  return { app, sandbox }
}

test('a package is built from its derivation in a private fork, installed, and not built again', async t => {
  const { app, sandbox } = await openOs({ plan: planOf(`${INSTALLS}; seq 1 50000`) })
  /** @type {string[]} */
  const asked = []
  const builder = await createPackageBuilder(app, { approve: ({ url }) => { asked.push(url); return 'once' }, fetchFn: web })
  t.after(() => builder.close())
  const built = await builder.build({ plan: '/mnt/plan.json' })
  assert.equal(built.built, true)
  assert.deepEqual([built.name, built.version, Object.keys(built.commands)], ['show', '2.0', ['show']])
  assert.match(built.log, /building\n1\n2\n[^]*\n50000\nbuilt show-2\.0/u)
  assert.deepEqual(asked, [WORD, CACHED, ADDRESS])
  assert.equal(await sandbox.fs.exists('/mnt/.chronolog/nix'), false, 'the build itself is on no one else\'s drive')

  assert.equal((await installPackageBuild(app, built)).outcome, 'accepted')
  assert.equal((await sandbox.exec('show && echo ran')).stdout, 'ran\n')

  const again = await builder.build({ plan: '/mnt/plan.json' })
  assert.deepEqual([again.built, again.ref, again.commands], [false, built.ref, built.commands])
})

const LIBRARY = [
  'mkdir -p $out/include/greet $out/lib/pkgconfig $out/nix-support; cd $out; echo $word > nix-support/propagated-build-inputs',
  "printf '#include <word.h>\\nconst char *greeting(void);\\n' > include/greet/greet.h",
  "printf 'const char *greeting(void) { return \"hello from a library\"; }\\n' > greet.c",
  '/bin/cc -O1 -c greet.c -o greet.o; /bin/ar rcs lib/libgreet.a greet.o; rm greet.c greet.o',
  "printf 'prefix=%s\\nName: greet\\nDescription: greets\\nVersion: 2.0\\nLibs: -L${prefix}/lib -lgreet\\nCflags: -I${prefix}/include\\n' $out > lib/pkgconfig/greet.pc",
].join('; ')

test('a library is installed for the programs that are built with it, and a recipe does not see it', async t => {
  const { app, sandbox } = await openOs({ library: planOf(LIBRARY, '7').replaceAll('show', 'greet') })
  const builder = await createPackageBuilder(app, { approve: () => 'once', fetchFn: web })
  t.after(() => builder.close())
  await sandbox.fs.write('/mnt/use.c', '#include <greet/greet.h>\n#include <stdio.h>\nint main(void) { puts(greeting()); puts(WORD); }\n')
  const before = await sandbox.exec('cd /mnt && cc use.c -lgreet -o use')
  assert.equal(before.exitCode, 1)
  assert.match(before.stderr, /pkg build <library>/u)

  const built = await builder.build({ plan: '/mnt/library.json' })
  assert.deepEqual([built.built, built.name, Object.keys(built.commands)], [true, 'greet', ['greet-dev', 'word-dev']], 'with the library that its header names')
  assert.equal((await installPackageBuild(app, built)).outcome, 'accepted')
  const sh = async (/** @type {string} */ command) => { const { stdout, stderr, exitCode } = await sandbox.exec(command); return exitCode ? stderr : stdout }
  assert.equal(await sh('cd /mnt && cc use.c -lgreet -o use && ./use'), 'hello from a library\nhello\n')
  assert.equal(await sh('cat /usr/lib/pkgconfig/greet.pc | head -1; pkg-config --modversion greet; pkg-config --libs greet'), 'prefix=/usr\n2.0\n-lgreet\n')
  // What a recipe does not name it does not find
  assert.match(await sh('cd /mnt && NIX_BUILD_TOP=/tmp cc use.c -lgreet -o use'), /greet\.h' file not found/u)
  const other = { derivation: 'd', uses: [], image: 'i' }
  assert.notEqual((await nixBuildSpec({ ...other, packages: { ...built.commands } })).source, (await nixBuildSpec({ ...other, packages: {} })).source)
})

test('a build that uses up its fuel tells what it printed until then', async t => {
  const { app } = await openOs({ loops: planOf('echo compiled one file; while :; do :; done', '3') })
  const builder = await createPackageBuilder(app, { approve: () => 'once', fetchFn: web, maxFuel: 2_000_000_000 })
  t.after(() => builder.close())
  const failed = await builder.build({ plan: '/mnt/loops.json' }).then(() => assert.fail('it was built'), error => error)
  assert.deepEqual([failed.code, /compiled one file/u.test(failed.log), /more than the 1980000000 instructions/u.test(failed.message)], ['PKG_BUILD_FAILED', true, true], failed.message)
})

test('a refused download, other bytes, a failed builder and a missing tool each end the build by name', async t => {
  const { app } = await openOs({ plan: planOf(INSTALLS, '5'), fails: planOf('echo no such luck; exit 3', '3'), cmake: planOf(INSTALLS, '4').replaceAll('show.wasm', 'cmake-4.1').replace('builtin:fetchurl', '/bin/sh').replace(',"sha256","', ',"","').replace(sha256(PROGRAM), '') })
  const fetchFn = web
  const once = () => /** @type {const} */ ('once')
  await assert.rejects(buildPackage(app, { plan: '/mnt/plan.json' }, { approve: () => 'denied', fetchFn }), { code: 'PKG_BUILD_DOWNLOAD', message: /example\.org: denied/u })
  await assert.rejects(buildPackage(app, { plan: '/mnt/plan.json' }, { approve: once, fetchFn: async () => new Response('other') }), { code: 'PKG_BUILD_FAILED', message: /show\.wasm is not what its recipe names/u })
  // What a failed build used is said, and counts from nothing again for the next one
  const builder = await createPackageBuilder(app, { approve: once, fetchFn })
  t.after(() => builder.close())
  const failure = () => builder.build({ plan: '/mnt/fails.json' }).then(() => assert.fail('it was built'), error => error)
  const [failed, again] = [await failure(), await failure()]
  assert.deepEqual([failed.code, /no such luck/u.test(failed.log), /ended with status 3/u.test(failed.message)], ['PKG_BUILD_FAILED', true, true])
  assert.ok(failed.fuel > 0 && again.fuel < 2 * failed.fuel, `${failed.fuel} then ${again.fuel}`)
  await assert.rejects(buildPackage(app, { plan: '/mnt/cmake.json' }, { approve: once, fetchFn }), { code: 'PKG_BUILD_IMPOSSIBLE', message: /needs cmake/u })
  await assert.rejects(buildPackage(app, { attr: 'hello' }, { approve: once, fetchFn }), { code: 'PKG_BUILD_NEEDS_NIX' })
  for (const device of [{ userAgentData: { mobile: true } }, { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148' }]) {
    await assert.rejects(buildPackage(app, { plan: '/mnt/plan.json' }, { approve: () => assert.fail('nothing is downloaded'), device }), { code: 'PKG_BUILD_PHONE', fuel: 0 })
  }
})

test('what a recipe fetches comes from the cache of nixpkgs, which cannot pass off another file for it', async () => {
  const { app } = await openOs({ plan: planOf(INSTALLS, '6') })
  /** @param {Uint8Array} file */
  const build = file => buildPackage(app, { plan: '/mnt/plan.json' }, { approve: () => 'once', fetchFn: async url => {
    if (String(url) === WORD) return web(url)
    if (String(url) === CACHED) return new Response('URL: nar/a1.nar\nCompression: none\n')
    assert.equal(String(url), 'https://cache.nixos.org/nar/a1.nar')
    return new Response(archive(file))
  } })
  await assert.rejects(build(PROGRAM.slice(0, -1)), { code: 'PKG_BUILD_FAILED', message: /show\.wasm is not what its recipe names/u })
  assert.equal((await build(PROGRAM)).built, true)
})

test('what only scripts and data are in comes built from the cache, with its signature and nothing else', async t => {
  const { app } = await openOs(Object.fromEntries(['cached', 'forged', 'changed', 'compiled', 'source'].map((name, i) => [name, planOf(`cat $word/include/word.h; ${INSTALLS}`, 'fghij'[i])])))
  const { publicKey, privateKey } = /** @type {CryptoKeyPair} */ (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']))
  const cacheKeys = { 'test-1': Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64') }
  /** SHA-256 in Nix's own digits @param {Uint8Array} bytes */
  const nix32 = bytes => {
    let left = BigInt('0x' + Buffer.from(createHash('sha256').update(bytes).digest()).reverse().toString('hex')), digits = ''
    for (let i = 0; i < 52; i++, left >>= 5n) digits = '0123456789abcdfghijklmnpqrsvwxyz'[Number(left & 31n)] + digits
    return digits
  }
  /** Builds a plan where the cache has this file as the header of `word`. @param {string} plan @param {string | Uint8Array} header @param {{ served?: Uint8Array, signed?: string, fromSource?: boolean }} [how] */
  const build = async (plan, header, { served, signed, fromSource } = {}) => {
    const path = storePath('word-1.0', '8'), content = archive(Buffer.from(header), ['include', 'word.h'])
    const said = `1;${path};sha256:${nix32(content)};${content.length};${path}`
    const signature = Buffer.from(await crypto.subtle.sign('Ed25519', privateKey, Buffer.from(signed ?? said))).toString('base64')
    /** @type {string[]} */
    const asked = []
    const builder = await createPackageBuilder(app, { approve: () => 'once', cacheKeys, fetchFn: async url => {
      asked.push(String(url))
      if (String(url) === WORD) return new Response(`StorePath: ${path}\nURL: nar/w.nar\nCompression: none\nNarHash: sha256:${nix32(content)}\nNarSize: ${content.length}\nReferences: ${path.slice(11)}\nSig: test-1:${signature}\n`)
      return String(url).endsWith('/w.nar') ? new Response(new Uint8Array(served ?? content)) : web(url)
    } })
    t.after(() => builder.close())
    const { log, built } = await builder.build({ plan: `/mnt/${plan}.json` }, { fromSource })
    return { log, built, asked: asked.filter(url => url === WORD || url.endsWith('/w.nar')).length }
  }
  const cached = await build('cached', '#define WORD "signed"\n')
  assert.match(cached.log, /took word-1\.0 from nixpkgs' cache\n[^]*#define WORD "signed"\nbuilding/u)
  assert.deepEqual([cached.built, /built word/u.test(cached.log), cached.asked], [true, false, 2])
  for (const other of [await build('forged', '#define WORD "forged"\n', { signed: 'something else' }), await build('compiled', '\x7fELF of another computer'),
    await build('source', '#define WORD "signed"\n', { fromSource: true })]) {
    assert.match(other.log, /built word-1\.0\n[^]*#define WORD "hello"\nbuilding/u, 'it is built here')
  }
  await assert.rejects(build('changed', '#define WORD "signed"\n', { served: archive(Buffer.from('#define WORD "other"\n'), ['include', 'word.h']) }),
    { code: 'PKG_BUILD_FAILED', message: /word-1\.0 is not what nixpkgs' cache signed/u })
})

test('two derivations that fetch one file are asked for once, and a recipe\'s placeholder is its output', async () => {
  const fetched = storePath('show.wasm', '1'), plan = JSON.parse(planOf(INSTALLS, 'a'))
  // The same file, fetched by a second derivation, as two scripts of nixpkgs fetch config.guess
  plan.derivations[`${storePath('show.wasm-again', 'b')}.drv`] = plan.derivations[`${fetched}.drv`].replace('("executable","1")', '("executable","1"),("preferLocalBuild","1")')
  // `builtins.placeholder "out"`, in an argument of the builder
  plan.derivations[`${storePath('show-2.0', 'a')}.drv`] = plan.derivations[`${storePath('show-2.0', 'a')}.drv`]
    .replace(`[("${fetched}.drv",["out"])]`, `[("${fetched}.drv",["out"]),("${storePath('show.wasm-again', 'b')}.drv",["out"])]`)
    .replaceAll('mkdir -p $out/bin', 'mkdir -p /1rz4g4znpzjwh1xymhjpm42vipw92pr73vdgl6xs1hycac8kf2n9/bin')
  const { app } = await openOs({ plan: JSON.stringify(plan) })
  /** @type {string[]} */
  const asked = []
  const built = await buildPackage(app, { plan: '/mnt/plan.json' }, { approve: ({ url }) => { asked.push(url); return 'once' }, fetchFn: web })
  assert.deepEqual([built.built, Object.keys(built.commands), asked], [true, ['show'], [WORD, CACHED, ADDRESS]])
})

test('the compiler that stands in for a recipe\'s says that this is a Unix', async () => {
  const compiler = storePath('gcc-wrapper-1.0', 'c')
  const source = ['#ifndef __unix__', '#error a recipe for Linux asks for a Unix', '#endif', 'int main(void) { return 0; }'].join('\\n')
  const plan = JSON.parse(planOf(`printf '${source}' > show.c; mkdir -p $out/bin; ${compiler}/bin/cc show.c -o $out/bin/show`, 'd'))
  const root = `${storePath('show-2.0', 'd')}.drv`
  plan.derivations[`${compiler}.drv`] = `Derive([("out","${compiler}","","")],[],[],"x86_64-linux","/bin/sh",[],[("out","${compiler}")])`
  plan.derivations[root] = plan.derivations[root].replace(',["out"])]', `,["out"]),("${compiler}.drv",["out"])]`)
  const { app } = await openOs({ plan: JSON.stringify(plan) })
  const built = await buildPackage(app, { plan: '/mnt/plan.json' }, { approve: () => 'once', fetchFn: web })
  assert.deepEqual([built.built, Object.keys(built.commands)], [true, ['show']])
})

test('`pkg build` in a terminal files a request, and the page answers it beside the request', async t => {
  const { app, sandbox } = await openOs({})
  const service = servePackageBuilds(app, { approve: () => 'denied', onError: error => { throw error } })
  service.start()
  t.after(() => service.stop())
  const asked = await sandbox.exec('pkg build hello')
  const id = /builds\/([0-9a-f]{16})\/result\.json/u.exec(asked.stdout)?.[1]
  assert.ok(id, asked.stdout + asked.stderr)
  await service.idle()
  const result = JSON.parse(await sandbox.fs.read(`/mnt/.chronolog/builds/${id}/result.json`) ?? 'null')
  assert.deepEqual([result.ok, result.code], [false, 'PKG_BUILD_NEEDS_NIX'], 'an OS without nix says so')
  for (const wrong of ['', '--help x', 'http://example.org/a.tar.gz']) assert.equal((await sandbox.exec(`pkg build ${wrong}`)).exitCode, 2, wrong)
})

test('a build keeps to the OS as it was at its beginning, and the next one takes what has changed', async t => {
  const { app, sandbox } = await openOs({ plan: planOf(`echo first; ${INSTALLS}`, 'k') })
  /** @type {string[]} */
  const asked = []
  const builder = await createPackageBuilder(app, { approve: () => 'once', fetchFn: async url => {
    if (!asked.length) await sandbox.fs.write('/mnt/plan.json', planOf(`echo second; ${INSTALLS}`, 'l'))
    asked.push(String(url))
    return web(url)
  } })
  t.after(() => builder.close())
  const first = await builder.build({ plan: '/mnt/plan.json' })
  assert.match(first.log, /first\nbuilding\nbuilt show-2\.0/u)
  const second = await builder.build({ plan: '/mnt/plan.json' })
  assert.match(second.log, /second\nbuilding\nbuilt show-2\.0/u)
  assert.deepEqual(asked, [WORD, CACHED, ADDRESS], 'what was downloaded serves both builds')
})

test('closing a builder stops the build that runs, and leaves nothing of it', async () => {
  const { app, sandbox } = await openOs({ plan: planOf(INSTALLS, '7') })
  const before = (await sandbox.exec('pkg list')).stdout
  /** @type {(value: Response) => void} */
  let answer = () => {}
  const asked = new Promise(resolve => {
    answer = /** @type {(value: Response) => void} */ (resolve)
  })
  const builder = await createPackageBuilder(app, { approve: () => 'once', fetchFn: async url => String(url) === ADDRESS ? asked : web(url), onProgress: what => { if (what.startsWith('downloading show')) void builder.close() } })
  const building = builder.build({ plan: '/mnt/plan.json' })
  setTimeout(() => answer(new Response(PROGRAM)), 1000)
  await assert.rejects(building)
  assert.equal(await sandbox.fs.exists('/mnt/.chronolog/nix'), false)
  assert.equal((await sandbox.exec('pkg list')).stdout, before)
})
