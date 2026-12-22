// SPDX-License-Identifier: MIT
// `npm run desktop-apps:build`: each bundle lands in the directory it belongs in with the record of
// its sources, the manifest follows the files, and a build that changed nothing (the chess and puzzle
// builders once wrote to the wrong directory and a rebuild did nothing) fails instead of passing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, readdir, unlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { buildDesktopApps, checkBundles, describeFindings, rebuildCommand } from '../scripts/desktop-apps/bundles.mjs'
import { templateDirs } from '../scripts/desktop-apps/layout.mjs'
import { manifestEntries, manifestMismatches, manifestSource, readManifest, writeManifest } from '../scripts/desktop-apps/manifest.mjs'
import { activateEmscripten, missingTools, which } from '../scripts/desktop-apps/toolchain.mjs'
import { apps as realApps } from '../scripts/desktop-apps/registry.mjs'
import { tempDir } from './temp-dir.mjs'
import { present } from './present.mjs'

const document = text => ({ digest: text.length.toString(16).padStart(64, '0'), data: Buffer.from(text).toString('base64') })

async function write(root, files) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true })
    await writeFile(join(root, name), text)
  }
}
const written = (dir, name, value) => writeFile(join(dir, name), JSON.stringify(value) + '\n')

/** A tiny checkout pair and a registry of apps whose builders write where the test says. */
async function world(t, /** @type {{ builders?: Record<string, any> }} */ { builders = {} } = {}) {
  const root = tempDir(t, 'desktop-bundles-')
  const repo = join(root, 'os')
  const tendriller = join(root, 'tendriller')
  const artifacts = join(root, 'artifacts')
  const dirs = templateDirs(tendriller)
  await mkdir(dirs.inline, { recursive: true })
  await mkdir(dirs.external, { recursive: true })
  await write(repo, {
    'src/shared.mjs': 'export const shared = 1\n',
    'src/chess.mjs': "import { shared } from './shared.mjs'\nexport const chess = shared\n",
    'src/fifteen.mjs': "import { shared } from './shared.mjs'\nexport const fifteen = shared\n",
    'src/compile.mjs': 'export const compile = 1\n',
  })
  const calls = []
  const apps = [
    { id: 'chess', title: 'Chess', dir: 'external', bundle: { match: /^chess\.json$/, count: 1 }, parts: /^chess-\d+\.json$/,
      inputs: { modules: ['src/chess.mjs'] },
      build: async ctx => { calls.push('chess'); await (builders.chess ?? (async ({ dirs }) => written(dirs.external, 'chess.json', document('chess'))))(ctx) } },
    { id: 'fifteen', title: 'Fifteen', dir: 'inline', bundle: { match: /^fifteen\.json$/, count: 1 }, generated: ['catalog.mjs'],
      compile: 'native', inputs: { modules: ['src/fifteen.mjs'] },
      build: async ({ dirs }) => { calls.push('fifteen'); await written(dirs.inline, 'fifteen.json', document('fifteen')); await write(dirs.inline, { 'catalog.mjs': 'export {}\n' }) } },
  ]
  const compiles = { native: { artifact: 'native', inputs: { modules: ['src/compile.mjs'] }, needs: { tools: ['cc'] },
    build: async ({ artifacts }) => { calls.push('compile'); await write(artifacts, { 'native/out.txt': 'built' }) } } }
  const options = { tendriller, repo, artifacts, apps, compiles, log: () => {}, missing: () => [] }
  return { root, repo, tendriller, artifacts, dirs, apps, compiles, calls, options }
}

test('a build puts each bundle in its directory with its sources, and the manifest agrees with the files', async t => {
  const w = await world(t)
  const { built, failed, manifest } = await buildDesktopApps(w.options)
  assert.deepEqual(failed.map(f => f.error.message), [])
  assert.deepEqual(built.map(entry => entry.id), ['chess', 'fifteen'])
  const chess = JSON.parse(await readFile(join(w.dirs.external, 'chess.json'), 'utf8'))
  assert.equal(chess.digest, document('chess').digest, 'the document and its digest are the builder\'s')
  assert.equal(chess.data, document('chess').data)
  assert.deepEqual(Object.keys(chess.source.files), ['chronolog-os/src/chess.mjs', 'chronolog-os/src/shared.mjs'])
  const fifteen = JSON.parse(await readFile(join(w.dirs.inline, 'fifteen.json'), 'utf8'))
  assert.deepEqual(Object.keys(fifteen.source.files), ['chronolog-os/src/compile.mjs', 'chronolog-os/src/fifteen.mjs', 'chronolog-os/src/shared.mjs'], 'the compile stage is an input')
  assert.deepEqual(await readdir(w.dirs.external), ['chess.json'])
  assert.ok((await readdir(w.dirs.inline)).includes('desktop-assets.mjs'), 'the manifest is a module of the page')
  // The manifest lists the external files only, as scripts/build.mjs would
  assert.deepEqual(Object.keys(await readManifest(w.dirs.manifest)), ['chess.json'])
  assert.equal(manifest.count, 1)
  assert.deepEqual(manifest.added, ['chess.json'])
  assert.deepEqual(await manifestMismatches(w.dirs), [])
  assert.deepEqual(await checkBundles(w.options), [])
})

test('a bundle whose sources changed is named stale, with the command that rebuilds it; a comment is not a change', async t => {
  const w = await world(t)
  await buildDesktopApps(w.options)
  await write(w.repo, { 'src/shared.mjs': '// One, for everyone.\nexport const shared   = 1\n' })
  assert.deepEqual(await checkBundles(w.options), [], 'documenting a source leaves the bundles fresh')
  await write(w.repo, { 'src/shared.mjs': 'export const shared = 2\n' })
  const findings = await checkBundles(w.options)
  assert.deepEqual(findings.map(f => [f.app, f.file, f.kind]), [['chess', 'chess.json', 'stale'], ['fifteen', 'fifteen.json', 'stale']])
  assert.match(findings[0].detail, /changed: chronolog-os\/src\/shared\.mjs/)
  const report = describeFindings(findings)
  assert.match(report, /stale: chess\.json: changed: chronolog-os\/src\/shared\.mjs/)
  assert.match(report, /Rebuild with: cd \.\.\/chronolog-os && npm run desktop-apps:build -- chess fifteen --tendriller \.\.\/tendriller/)
  assert.equal(rebuildCommand(['puzzles'], { chronologOs: null, tendriller: 'x' }), 'npm run desktop-apps:build -- puzzles --tendriller x')
  // Only the stale app is rebuilt on request, and then it is fresh
  await buildDesktopApps({ ...w.options, ids: ['chess'] })
  assert.deepEqual((await checkBundles(w.options)).map(f => f.file), ['fifteen.json'])
})

test('a bundle with no record, a hand-edited record, a copy in the wrong directory and a stranger are all findings', async t => {
  const w = await world(t)
  await buildDesktopApps(w.options)
  const path = join(w.dirs.external, 'chess.json')
  const bundle = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ digest: bundle.digest, data: bundle.data }) + '\n')
  assert.deepEqual((await checkBundles(w.options)).map(f => f.kind), ['no-source'])
  bundle.source.files['chronolog-os/src/shared.mjs'] = '0'.repeat(64)
  await writeFile(path, JSON.stringify(bundle) + '\n')
  assert.deepEqual((await checkBundles(w.options)).map(f => f.kind), ['inconsistent'], 'a file hash edited without the record\'s own')
  await buildDesktopApps(w.options)
  await written(w.dirs.inline, 'chess.json', document('misplaced copy'))
  await written(w.dirs.external, 'stranger.json', document('stranger'))
  const findings = await checkBundles(w.options)
  assert.deepEqual(findings.map(f => [f.file, f.kind]), [['chess.json', 'misplaced'], ['stranger.json', 'unregistered']])
  assert.match(findings[0].detail, new RegExp(w.dirs.external.replaceAll('/', '\\/')))
})

test('a builder that writes to the wrong directory fails the build instead of changing nothing', async t => {
  const w = await world(t, { builders: { chess: async ({ dirs }) => written(dirs.inline, 'chess.json', document('chess')) } })
  // The bundle the page loads is from an earlier build
  await written(w.dirs.external, 'chess.json', { ...document('old chess'), source: { stale: true } })
  const old = new Date(Date.now() - 3 * 24 * 3600 * 1000)
  await utimes(join(w.dirs.external, 'chess.json'), old, old)
  const { built, failed } = await buildDesktopApps(w.options)
  assert.deepEqual(built.map(entry => entry.id), ['fifteen'], 'the other app still builds')
  const chess = failed.filter(f => f.id === 'chess').map(f => f.error.message).join('\n')
  assert.match(chess, /chess\.json in .*desktop-assets was not rewritten by the build/)
  assert.match(chess, /chess\.json was written to .*templates\/desktop; chess belongs in .*desktop-assets/)
  const bundle = JSON.parse(await readFile(join(w.dirs.external, 'chess.json'), 'utf8'))
  assert.equal(bundle.digest, document('old chess').digest, 'the old bundle is untouched, and the failure says so')
  // The checkout still agrees with itself: the manifest follows the files
  assert.deepEqual(await manifestMismatches(w.dirs), [])
})

test('a builder that writes nothing at all fails too', async t => {
  const w = await world(t, { builders: { chess: async () => {} } })
  const { failed } = await buildDesktopApps({ ...w.options, ids: ['chess'] })
  assert.match(failed[0].error.message, /expected 1 bundle\(s\) .*chess.* in .*desktop-assets, found 0/)
})

test('sources that change while an app builds fail it: its bundle would not be what it says', async t => {
  const w = await world(t, { builders: { chess: async ({ dirs, repo }) => {
    await written(dirs.external, 'chess.json', document('chess'))
    await write(repo, { 'src/shared.mjs': 'export const shared = 3\n' })
  } } })
  const { failed } = await buildDesktopApps({ ...w.options, ids: ['chess'] })
  assert.match(failed[0].error.message, /sources of chess changed while it was built/)
})

test('a compile stage is reused while its sources are unchanged, redone when they change or when forced', async t => {
  const w = await world(t)
  await buildDesktopApps({ ...w.options, ids: ['fifteen'] })
  assert.deepEqual(w.calls, ['compile', 'fifteen'])
  assert.ok(JSON.parse(await readFile(join(w.artifacts, 'native/.source.json'), 'utf8')).files['chronolog-os/src/compile.mjs'])
  await buildDesktopApps({ ...w.options, ids: ['fifteen'] })
  assert.deepEqual(w.calls, ['compile', 'fifteen', 'fifteen'], 'the second build repacks only')
  await write(w.repo, { 'src/compile.mjs': 'export const compile = 2\n' })
  await buildDesktopApps({ ...w.options, ids: ['fifteen'] })
  assert.deepEqual(w.calls.slice(3), ['compile', 'fifteen'])
  await buildDesktopApps({ ...w.options, ids: ['fifteen'], force: true })
  assert.deepEqual(w.calls.slice(5), ['compile', 'fifteen'])
  // An artifact nobody recorded is out of date; adopting it says it is current, unless a source is newer
  await writeFile(join(w.artifacts, 'native/.source.json'), '{}')
  const [recent, past] = [new Date(), new Date(Date.now() - 24 * 3600 * 1000)]
  await utimes(join(w.repo, 'src/compile.mjs'), past, past)
  await utimes(join(w.artifacts, 'native'), recent, recent)
  const before = w.calls.length
  await buildDesktopApps({ ...w.options, ids: ['fifteen'], adopt: true })
  assert.deepEqual(w.calls.slice(before), ['fifteen'], 'adopted: not compiled again')
  await writeFile(join(w.artifacts, 'native/.source.json'), '{}')
  await utimes(join(w.repo, 'src/compile.mjs'), new Date(Date.now() + 60000), new Date(Date.now() + 60000))
  await assert.rejects(buildDesktopApps({ ...w.options, ids: ['fifteen'], adopt: true }), /Cannot adopt .*compile\.mjs is newer than the artifact/)
})

test('a failed compile stage fails the apps that need it and no others', async t => {
  const w = await world(t)
  w.compiles.native.build = async () => { throw Error('cmake failed') }
  const { built, failed } = await buildDesktopApps(w.options)
  assert.deepEqual(built.map(entry => entry.id), ['chess'])
  assert.match(present(failed.find(f => f.id === 'fifteen')).error.message, /cmake failed/)
})

test('missing tools and unknown apps stop the run before anything is built', async t => {
  const w = await world(t)
  await assert.rejects(buildDesktopApps({ ...w.options, missing: tools => tools.filter(tool => tool === 'cc') }), /Missing tools: cc\. .*nothing was built/)
  assert.deepEqual(w.calls, [])
  await assert.rejects(buildDesktopApps({ ...w.options, ids: ['chess', 'quake'] }), /Unknown app quake\. Choose from: chess, fifteen/)
  await assert.rejects(buildDesktopApps({ ...w.options, tendriller: join(w.root, 'nowhere') }), /--tendriller must name a Tendriller checkout/)
  // Emscripten is asked for only by what needs it, with the version the builder pins
  const asked = []
  w.apps[0].needs = { emscripten: async () => '4.0.20 (abc)' }
  await buildDesktopApps({ ...w.options, ids: ['chess'], activate: async ({ pin }) => { asked.push(pin); return { version: pin } } })
  assert.deepEqual(asked, ['4.0.20 (abc)'])
})

test('the manifest is what scripts/build.mjs emits: sha256, size and md5 of every json, sorted', async t => {
  const dir = tempDir(t, 'manifest-')
  await write(dir, { 'b.json': '{"b":1}', 'a-1.json': '[]', 'a.json': '{}', 'note.txt': 'not an asset' })
  const entries = await manifestEntries(dir)
  assert.deepEqual(Object.keys(entries), ['a-1.json', 'a.json', 'b.json'], 'in build.mjs\'s order (code unit order, so "-" before ".")')
  assert.deepEqual(entries['a.json'], { sha256: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a', size: 2, etag: '99914b932bd37a50b983c5e7c90ae93b' })
  const text = manifestSource(entries)
  assert.match(text, /^\/\/ Content-addressed external desktop app\/game assets/)
  assert.ok(text.endsWith(`export const EXTERNAL_DESKTOP_ASSETS = Object.freeze(${JSON.stringify(entries, null, 2)});\n`),
    'the export is the one scripts/build.mjs writes')
  const manifest = join(dir, 'desktop-assets.mjs')
  const first = await writeManifest({ external: dir, manifest })
  assert.deepEqual([first.count, first.added.length], [3, 3])
  assert.deepEqual(await manifestMismatches({ external: dir, manifest }), [])
  await write(dir, { 'a.json': '{"changed":true}', 'c.json': '1' })
  assert.deepEqual((await manifestMismatches({ external: dir, manifest })).sort(), ['a.json differs from the manifest (sha256)', 'c.json is not in the manifest'])
  const second = await writeManifest({ external: dir, manifest })
  assert.deepEqual([second.added, second.changed, second.removed], [['c.json'], ['a.json'], []])
  await write(dir, { 'gone.json': '1' })
  await writeManifest({ external: dir, manifest })
  await unlink(join(dir, 'gone.json'))
  assert.deepEqual(await manifestMismatches({ external: dir, manifest }), ['gone.json is in the manifest but not on disk'])
})

test('every registered app names its directory and a bundle pattern that does not overlap another app\'s', () => {
  for (const app of realApps) {
    assert.ok(['inline', 'external'].includes(app.dir), app.id)
    assert.ok(app.bundle.match instanceof RegExp && app.bundle.count > 0, app.id)
  }
  const samples = ['chess.json', 'chess-0.json', 'excalidraw.json', 'notebook.json', 'fifteen.json', 'puzzle-fifteen.json', 'puzzle-net.json',
    'nethack.json', 'nethack-0.json', 'freedoom.json', 'freedoom-0.json', 'freedoom-licenses.json', 'doom-engine.json', 'doom-source.json', 'life.json', 'life-engine.json']
  for (const sample of samples) {
    const owners = realApps.filter(app => app.bundle.match.test(sample) || app.parts?.test(sample) || app.extra?.includes(sample))
    assert.equal(owners.length, 1, `${sample} belongs to exactly one app, not ${owners.map(app => app.id).join(', ') || 'none'}`)
  }
})

test('Emscripten is found on PATH or in ~/emsdk, and its absence or wrong version is said plainly', async t => {
  const root = tempDir(t, 'emsdk-')
  const bin = join(root, 'bin')
  const home = join(root, 'home')
  await write(bin, { emcc: '#!/bin/sh\n' })
  await chmod(join(bin, 'emcc'), 0o755)
  const pin = '4.0.20 (abc123)'
  const version = async (_command, args) => ({ stdout: args[0] === '--version' ? `emcc (Emscripten gcc/clang-like replacement) ${pin}\nmore\n` : '' })
  assert.equal(which('emcc', bin), join(bin, 'emcc'))
  assert.equal(which('emcc', root), null)
  assert.deepEqual(missingTools(['emcc', 'no-such-tool-x', 'no-such-tool-x'], bin), ['no-such-tool-x'])
  // On PATH
  assert.deepEqual(await activateEmscripten({ env: { PATH: bin }, home, pin, exec: version }), { via: 'PATH', version: `emcc (Emscripten gcc/clang-like replacement) ${pin}` })
  // Neither
  await assert.rejects(activateEmscripten({ env: { PATH: root }, home, pin, exec: version }),
    (/** @type {any} */ error) => error.message.includes('emcc is not on PATH') && error.message.includes(join(home, 'emsdk/emsdk_env.sh')) && error.message.includes('./emsdk install 4.0.20'))
  // From emsdk_env.sh: its environment is merged
  await write(home, { 'emsdk/emsdk_env.sh': '# sourced\n' })
  const env = { PATH: root }
  const exec = async (command, args) => command === 'bash'
    ? { stdout: `FOO=1\0PATH=${bin}:${root}\0EMSDK=${home}/emsdk\0` }
    : version(command, args)
  const found = await activateEmscripten({ env, home, pin, exec })
  assert.equal(found.via, join(home, 'emsdk/emsdk_env.sh'))
  assert.deepEqual([env.EMSDK, env.FOO, env.PATH.startsWith(bin)], [`${home}/emsdk`, '1', true], 'children see the SDK\'s environment')
  // A script that does not put emcc on PATH
  await assert.rejects(activateEmscripten({ env: { PATH: root }, home, pin, exec: async () => ({ stdout: 'FOO=1\0' }) }), /did not put emcc on PATH/)
  // The wrong compiler
  await assert.rejects(activateEmscripten({ env: { PATH: bin }, home, pin: '4.0.21 (def)', exec: version }),
    /pin Emscripten 4\.0\.21 \(def\), but the emcc on PATH gives "emcc .* 4\.0\.20 \(abc123\)"/)
})
