// SPDX-License-Identifier: MIT
// `npm run desktop-apps:build`: each bundle lands in the directory it belongs in with the record of
// its sources, the manifest follows the files, and a build that changed nothing (the chess and puzzle
// builders once wrote to the wrong directory and a rebuild did nothing) fails instead of passing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { buildDesktopApps, checkBundles } from '../scripts/desktop-apps/bundles.ts'
import type { AppEntry } from '../scripts/desktop-apps/bundles.ts'
import { templateDirs } from '../scripts/desktop-apps/layout.ts'
import { manifestMismatches, readManifest } from '../scripts/desktop-apps/manifest.ts'
import { present } from './present.ts'
import { tempDir } from './temp-dir.ts'

const document = (text: string) => ({ digest: text.length.toString(16).padStart(64, '0'), data: Buffer.from(text).toString('base64') })

async function write(root: string, files: Record<string, string | Uint8Array>) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true })
    await writeFile(join(root, name), text)
  }
}
const written = (dir: string, name: string, value: unknown) => writeFile(join(dir, name), JSON.stringify(value) + '\n')

type Dirs = ReturnType<typeof templateDirs>
type BuildCtx = { dirs: Dirs }

/** A tiny checkout pair and a registry of apps whose builders write where the test says. */
async function world(t: { after(run: () => unknown): void }, { builders = {} }: { builders?: Record<string, (ctx: BuildCtx) => Promise<void>> } = {}) {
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
  const calls: string[] = []
  const apps: AppEntry[] = [
    { id: 'chess', title: 'Chess', dir: 'external', bundle: { match: /^chess\.json$/, count: 1 }, parts: /^chess-\d+\.json$/,
      inputs: { modules: ['src/chess.mjs'] },
      build: async (ctx: BuildCtx) => { calls.push('chess'); await (builders.chess ?? (async ({ dirs }: BuildCtx) => written(dirs.external, 'chess.json', document('chess'))))(ctx) } },
    { id: 'fifteen', title: 'Fifteen', dir: 'inline', bundle: { match: /^fifteen\.json$/, count: 1 }, generated: ['catalog.mjs'],
      compile: 'native', inputs: { modules: ['src/fifteen.mjs'] },
      build: async ({ dirs }: BuildCtx) => { calls.push('fifteen'); await written(dirs.inline, 'fifteen.json', document('fifteen')); await write(dirs.inline, { 'catalog.mjs': 'export {}\n' }) } },
  ]
  const compiles = { native: { artifact: 'native', inputs: { modules: ['src/compile.mjs'] }, needs: { tools: ['cc'] },
    build: async ({ artifacts }: { artifacts: string }) => { calls.push('compile'); await write(artifacts, { 'native/out.txt': 'built' }) } } }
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
  // Each pack's own digest is declared too, inline ones included, and an inline pack that changed is named
  assert.deepEqual(await readManifest(w.dirs.manifest, 'DESKTOP_PACK_DIGESTS'), { fifteen: document('fifteen').digest, chess: document('chess').digest })
  await written(w.dirs.inline, 'fifteen.json', document('another fifteen'))
  assert.deepEqual(await manifestMismatches(w.dirs), ["fifteen.json's digest differs from the manifest"])
})

test('a bundle whose sources changed is named stale, with the command that rebuilds it; a comment is not a change', async t => {
  const w = await world(t)
  await buildDesktopApps(w.options)
  await write(w.repo, { 'src/shared.mjs': '// One, for everyone.\nexport const shared   = 1\n' })
  assert.deepEqual(await checkBundles(w.options), [], 'documenting a source leaves the bundles fresh')
  await write(w.repo, { 'src/shared.mjs': 'export const shared = 2\n' })
  const findings = await checkBundles(w.options)
  assert.deepEqual(findings.map(f => [f.app, f.file, f.kind]), [['chess', 'chess.json', 'stale'], ['fifteen', 'fifteen.json', 'stale']])
  assert.match(present(findings[0]).detail, /changed: chronolog-os\/src\/shared\.mjs/)
  // Only the stale app is rebuilt on request, and then it is fresh
  await buildDesktopApps({ ...w.options, ids: ['chess'] })
  assert.deepEqual((await checkBundles(w.options)).map(f => f.file), ['fifteen.json'])
})

test('a builder that writes to the wrong directory fails the build instead of changing nothing', async t => {
  const w = await world(t, { builders: { chess: async ({ dirs }: BuildCtx) => written(dirs.inline, 'chess.json', document('chess')) } })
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

test('a compile stage is reused while its sources are unchanged and redone when they change', async t => {
  const w = await world(t)
  await buildDesktopApps({ ...w.options, ids: ['fifteen'] })
  assert.deepEqual(w.calls, ['compile', 'fifteen'])
  assert.ok(JSON.parse(await readFile(join(w.artifacts, 'native/.source.json'), 'utf8')).files['chronolog-os/src/compile.mjs'])
  await buildDesktopApps({ ...w.options, ids: ['fifteen'] })
  assert.deepEqual(w.calls, ['compile', 'fifteen', 'fifteen'], 'the second build repacks only')
  await write(w.repo, { 'src/compile.mjs': 'export const compile = 2\n' })
  await buildDesktopApps({ ...w.options, ids: ['fifteen'] })
  assert.deepEqual(w.calls.slice(3), ['compile', 'fifteen'])
})
