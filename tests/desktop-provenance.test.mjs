// SPDX-License-Identifier: MIT
// What a Desktop app bundle records of its sources (scripts/desktop-apps/provenance.mjs): the hash is
// the same on every run, changes when a source file's code changes, and ignores comments and layout.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { currentRecord } from '../scripts/desktop-apps/bundles.mjs'
import { repo } from '../scripts/desktop-apps/layout.mjs'
import {
  SCHEME, compareRecords, describeDifference, mergeInputs, recordIsConsistent, scanSource, sourceInputs, sourceRecord, stampBundle,
} from '../scripts/desktop-apps/provenance.mjs'
import { apps, compiles } from '../scripts/desktop-apps/registry.mjs'
import { tempDir } from './temp-dir.mjs'

const run = promisify(execFile)
const code = text => scanSource(text).code

async function write(root, files) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true })
    await writeFile(join(root, name), typeof text === 'string' ? text : JSON.stringify(text))
  }
}

test('the code of a file ignores its comments and the layout of its whitespace', () => {
  const plain = "import { a } from './a.mjs'\nexport function f(x) {\n  return a(x) + 1\n}\n"
  const documented = `// SPDX-License-Identifier: MIT
/** Adds one.
 * @param {number} x
 */
import {   a } from './a.mjs' // the helper

export function f(x) {
    /* the result */
    return a(x)   +  1   // done
}`
  assert.equal(code(documented), code(plain))
  assert.notEqual(code(plain.replace('+ 1', '+ 2')), code(plain), 'a changed constant is a change')
  assert.notEqual(code(plain.replace('a(x)', 'b(x)')), code(plain), 'a changed name is a change')
})

test('what is a string, a regular expression or a template is code, whatever it looks like inside', () => {
  // A comment marker inside a string is text
  assert.equal(code("const url = 'http://x.test' // the site"), "const url = 'http://x.test'")
  assert.notEqual(code("const url = 'http://x.test'"), code("const url = 'http://y.test'"))
  // A quote inside a regular expression does not open a string, so the comment after it still goes
  assert.equal(code(`const q = /["']/.test(s) // quotes\nconst t = 1`), `const q = /["']/.test(s)\nconst t = 1`)
  assert.equal(code('x = a / b / c // average'), 'x = a / b / c')
  assert.equal(code('if (ok) return /[/]\\//g // slashes'), 'if (ok) return /[/]\\//g')
  // A template's text is kept as written, comments markers and all; its expressions are code
  const template = 'const s = `// not a comment ${ a /* but this is */ + b } /* nor this */`'
  assert.equal(code(template), 'const s = `// not a comment ${a + b} /* nor this */`')
  assert.notEqual(code(template.replace('nor this', 'nor that')), code(template))
  // A line break is kept as one: automatic semicolon insertion reads it
  assert.notEqual(code('a\n++b'), code('a ++b'))
  assert.equal(code('a\n\n\n   ++b'), code('a\n++b'))
  assert.equal(code('a /* one\nline */ ++b'), code('a\n++b'), 'a comment holding a line break is one')
})

test('imports are those of the code: not a comment, a string or a template, and Buffer.from is not one', () => {
  const { specifiers } = scanSource(`
    import a from './a.mjs'
    import { b } from "../b.mjs"
    import './side-effect.mjs'
    export * from './re-export.mjs'
    const lazy = await import('./lazy.mjs')
    import fs from 'node:fs'
    import esbuild from 'esbuild'
    // import nope from './in-a-comment.mjs'
    /* export { x } from './in-a-block.mjs' */
    const text = "import nope from './in-a-string.mjs'"
    const template = \`import nope from './in-a-template.mjs' \${ await import('./in-a-substitution.mjs') }\`
    const bytes = Buffer.from('x')
    const computed = await import('./' + name + '.mjs')
  `)
  assert.deepEqual([...specifiers].sort(), ['../b.mjs', './a.mjs', './lazy.mjs', './re-export.mjs', './side-effect.mjs', 'esbuild', 'node:fs'])
})

const tendrillerRoot = 'tendriller'
async function fixture(t) {
  const root = tempDir(t, 'provenance-')
  const repoRoot = join(root, 'os')
  const tendriller = join(root, tendrillerRoot)
  await write(repoRoot, {
    'package-lock.json': { packages: { 'node_modules/chess.js': { version: '1.4.0' } } },
    'scripts/desktop-apps/app.mjs': "import { helper } from './helper.mjs'\nimport { tmp } from '../owned-temp-dir.mjs'\nimport os from 'node:os'\nimport { Chess } from 'chess.js'\nimport { lens } from 'app-lens'\nexport const app = helper + lens\n",
    'scripts/desktop-apps/helper.mjs': "import { shared } from '../shared/shared.mjs'\nexport const helper = shared + 1\n",
    'scripts/shared/shared.mjs': 'export const shared = 1\n',
    'scripts/owned-temp-dir.mjs': 'export const tmp = 1\n',
    'scripts/desktop-apps/port.c': 'int main() { return 0; }\n',
    'scripts/desktop-apps/locked/package.json': { dependencies: { marked: '1.0.0' } },
    'scripts/desktop-apps/locked/package-lock.json': { packages: { 'node_modules/marked': { version: '1.0.0' } } },
  })
  await write(tendriller, {
    'package-lock.json': { packages: { 'node_modules/esbuild': { version: '0.28.2' } } },
    'docs/lens.mjs': 'export const lens = 1\n',
  })
  const spec = { modules: ['scripts/desktop-apps/app.mjs'], files: ['scripts/desktop-apps/port.c'],
    aliases: { 'app-lens': 'docs/lens.mjs' }, packages: ['chess.js'], tendrillerPackages: ['esbuild'] }
  const hash = async (changed = spec) => sourceRecord(await sourceInputs(changed, { repo: repoRoot, tendriller }))
  return { repoRoot, tendriller, spec, hash }
}

test('the inputs of an app are its modules\' import closure, its files, its aliases and its packages', async t => {
  const { repoRoot, tendriller, spec } = await fixture(t)
  const { files, packages } = await sourceInputs(spec, { repo: repoRoot, tendriller })
  assert.deepEqual(Object.keys(files), [
    'chronolog-os/scripts/desktop-apps/app.mjs', 'chronolog-os/scripts/desktop-apps/helper.mjs',
    'chronolog-os/scripts/desktop-apps/port.c', 'chronolog-os/scripts/shared/shared.mjs', 'tendriller/docs/lens.mjs'])
  assert.deepEqual(packages, { 'chess.js': '1.4.0', 'tendriller:esbuild': '0.28.2' })
  assert.ok(!('chronolog-os/scripts/owned-temp-dir.mjs' in files), 'build plumbing is not an input')
  const locked = await sourceInputs({ lock: 'scripts/desktop-apps/locked' }, { repo: repoRoot })
  assert.deepEqual(Object.keys(locked.files), ['chronolog-os/scripts/desktop-apps/locked/package-lock.json', 'chronolog-os/scripts/desktop-apps/locked/package.json'])
  assert.deepEqual(locked.packages, { marked: '1.0.0' })
})

test('the hash is the same on every run and changes with the code of any input, a package or an alias', async t => {
  const { repoRoot, tendriller, spec, hash } = await fixture(t)
  const first = await hash()
  assert.deepEqual(await hash(), first, 'the same inputs hash the same')
  assert.equal(first.sha256, (await sourceRecord(await sourceInputs(mergeInputs(spec), { repo: repoRoot, tendriller }))).sha256)
  assert.ok(recordIsConsistent(first))

  // A comment, a blank line, an indent: not a change
  await write(repoRoot, { 'scripts/shared/shared.mjs': '// The shared constant.\n\nexport const shared   = 1 // one\n' })
  assert.equal((await hash()).sha256, first.sha256, 'documenting a file does not make its bundles stale')

  // Code is: a file two imports down
  await write(repoRoot, { 'scripts/shared/shared.mjs': 'export const shared = 2\n' })
  const changed = await hash()
  assert.notEqual(changed.sha256, first.sha256)
  assert.deepEqual(compareRecords(first, changed).changed, ['chronolog-os/scripts/shared/shared.mjs'])
  await write(repoRoot, { 'scripts/shared/shared.mjs': 'export const shared = 1\n' })
  assert.equal((await hash()).sha256, first.sha256, 'and changing it back changes it back')

  // A non-JavaScript file, byte for byte
  await write(repoRoot, { 'scripts/desktop-apps/port.c': 'int main() { return 1; }\n' })
  assert.notEqual((await hash()).sha256, first.sha256)
  await write(repoRoot, { 'scripts/desktop-apps/port.c': 'int main() { return 0; }\n' })

  // The Tendriller side: an aliased helper and the esbuild that bundles
  await write(tendriller, { 'docs/lens.mjs': 'export const lens = 2\n' })
  assert.deepEqual(compareRecords(first, await hash()).changed, ['tendriller/docs/lens.mjs'])
  await write(tendriller, { 'docs/lens.mjs': 'export const lens = 1\n', 'package-lock.json': { packages: { 'node_modules/esbuild': { version: '0.29.0' } } } })
  assert.deepEqual(compareRecords(first, await hash()).packages, ['tendriller:esbuild 0.28.2 -> 0.29.0'])
  await write(tendriller, { 'package-lock.json': { packages: { 'node_modules/esbuild': { version: '0.28.2' } } } })

  // A new import brings a new input
  await write(repoRoot, { 'scripts/desktop-apps/helper.mjs': "import { shared } from '../shared/shared.mjs'\nimport { more } from './more.mjs'\nexport const helper = shared + more\n",
    'scripts/desktop-apps/more.mjs': 'export const more = 1\n' })
  const grown = compareRecords(first, await hash())
  assert.deepEqual(grown.added, ['chronolog-os/scripts/desktop-apps/more.mjs'])
  assert.match(describeDifference(grown), /new inputs: chronolog-os\/scripts\/desktop-apps\/more\.mjs/)
})

test('an import the registry does not classify, or one that points nowhere, stops the hash', async t => {
  const { repoRoot, tendriller, spec } = await fixture(t)
  await write(repoRoot, { 'scripts/desktop-apps/helper.mjs': "import left from 'left-pad'\nexport const helper = left\n" })
  await assert.rejects(sourceInputs(spec, { repo: repoRoot, tendriller }), /imports 'left-pad', which the registry does not classify/)
  await write(repoRoot, { 'scripts/desktop-apps/helper.mjs': "import { gone } from './gone.mjs'\nexport const helper = gone\n" })
  await assert.rejects(sourceInputs(spec, { repo: repoRoot, tendriller }), /scripts\/desktop-apps\/helper\.mjs imports .*gone\.mjs, which does not exist/)
  await assert.rejects(sourceInputs({ modules: ['scripts/desktop-apps/nowhere.mjs'] }, { repo: repoRoot }), /The registry lists .*nowhere\.mjs, which does not exist/)
  await assert.rejects(sourceInputs({ aliases: { x: 'docs/lens.mjs' } }, { repo: repoRoot }), /give the Tendriller checkout/)
})

test('a record is its files and packages and one hash; a hand edit of either shows', async t => {
  const { hash } = await fixture(t)
  const record = await hash()
  assert.equal(record.scheme, SCHEME)
  assert.ok(recordIsConsistent(record))
  const edited = structuredClone(record)
  edited.files['chronolog-os/scripts/shared/shared.mjs'] = '0'.repeat(64)
  assert.ok(!recordIsConsistent(edited), 'a file hash edited without the record hash')
  assert.ok(!recordIsConsistent({ ...record, packages: { 'chess.js': '9.9.9' } }))
  assert.ok(!recordIsConsistent(undefined))
  assert.equal(compareRecords(record, record).fresh, true)
})

test('stamping puts the record beside the digest and leaves the document, and a restamp replaces it', async t => {
  const { hash } = await fixture(t)
  const record = await hash()
  const text = JSON.stringify({ digest: 'ab'.repeat(32), data: 'H4sI' + 'A'.repeat(1000) }) + '\n'
  const stamped = stampBundle(text, record)
  assert.deepEqual(Object.keys(JSON.parse(stamped)), ['digest', 'source', 'data'])
  assert.ok(stamped.startsWith('{"digest":"' + 'ab'.repeat(32) + '","source":{"scheme":1,'), 'the digest and the source come first')
  assert.equal(JSON.parse(stamped).data, JSON.parse(text).data)
  assert.ok(stamped.endsWith('\n'))
  assert.equal(stampBundle(stamped, record), stamped, 'stamping twice is stamping once')
  const other = { ...record, sha256: '1'.repeat(64) }
  assert.equal(JSON.parse(stampBundle(stamped, other)).source.sha256, '1'.repeat(64))
  assert.throws(() => stampBundle('{"data":"x"}', record), /digest/)
  // The manifest-style bundles too: parts and no data
  assert.deepEqual(Object.keys(JSON.parse(stampBundle('{"digest":"d","parts":3}', record))), ['digest', 'source', 'parts'])
})

// The real registry against the real sources: every app's inputs resolve and every import is classified.
// Tendriller's side is a stub tree with the files the registry names (its own test hashes the real ones).
async function stubTendriller(t) {
  const tendriller = tempDir(t, 'provenance-tendriller-')
  const targets = new Set(apps.flatMap(app => Object.values(app.inputs.aliases ?? {})))
  for (const target of targets) await write(tendriller, { [target]: `export const stub = '${target}'\n` })
  await write(tendriller, { 'package-lock.json': { packages: { 'node_modules/esbuild': { version: '0.0.0-test' } } } })
  return tendriller
}

test('the registry names every input of every app: each one hashes against the real sources', async t => {
  const tendriller = await stubTendriller(t)
  const expectations = {
    chess: ['bridge.mjs', 'chess.mjs', 'chess-view.mjs', 'chess-game.mjs', 'chess-text.mjs'],
    excalidraw: ['bridge.mjs', 'excalidraw.mjs', 'excalidraw-view.mjs', 'excalidraw/package-lock.json', 'excalidraw/OFL-1.1.txt'],
    notebook: ['bridge.mjs', 'notebook.mjs', 'notebook-view.mjs', 'notebook/package-lock.json', 'packages/wasm-os/src/notebook-outputs.mjs'],
    // the bundle is packed from the compiled puzzles: their build is an input of Fifteen and of the forty
    fifteen: ['bridge.mjs', 'embed.mjs', 'puzzle-menu.mjs', 'puzzle-theme.mjs', 'puzzles.mjs', 'puzzle-frontend.mjs', 'puzzle-checkpoint.mjs'],
    puzzles: ['bridge.mjs', 'puzzle-pack.mjs', 'puzzle-menu.mjs', 'puzzle-theme.mjs', 'puzzles.mjs', 'puzzle-frontend.mjs'],
    nethack: ['bridge.mjs', 'embed-nethack.mjs', 'nethack.mjs', 'nethack-checkpoint.mjs', 'nethack-portable.mjs'],
    life: ['life-engine-build.mjs', 'life-engine.wat', 'life-engine-runtime.mjs'],
    freedoom: ['doom-data.mjs'],
    doom: ['doom-engine-build.mjs', 'doom-engine-port.c', 'doom-engine-runtime.mjs', 'emport/embed.mjs', 'emport/capture.mjs', 'emport/wasm.mjs'],
  }
  assert.deepEqual(apps.map(app => app.id).sort(), Object.keys(expectations).sort(), 'every app is expected here')
  for (const app of apps) {
    const record = await currentRecord(app, { repo, tendriller })
    const hashed = Object.keys(record.files)
    for (const expected of expectations[app.id])
      assert.ok(hashed.some(name => name.endsWith('/' + expected)), `${app.id} hashes ${expected}; it hashes ${hashed.join(', ')}`)
    assert.ok(recordIsConsistent(record), app.id)
    for (const alias of Object.values(app.inputs.aliases ?? {}))
      assert.ok(`tendriller/${alias}` in record.files, `${app.id} hashes the Tendriller file ${alias}`)
  }
  for (const [id, compile] of Object.entries(compiles)) assert.ok(apps.some(app => app.compile === id), `${id} is the compile stage of some app`)
})

test('a run in another process from another directory hashes the same', async t => {
  const tendriller = await stubTendriller(t)
  const app = apps.find(candidate => candidate.id === 'fifteen')
  const here = await currentRecord(app, { repo, tendriller })
  const script = `
    import { currentRecord } from ${JSON.stringify(new URL('../scripts/desktop-apps/bundles.mjs', import.meta.url).href)}
    import { apps } from ${JSON.stringify(new URL('../scripts/desktop-apps/registry.mjs', import.meta.url).href)}
    const record = await currentRecord(apps.find(app => app.id === 'fifteen'), { tendriller: process.argv[1] })
    process.stdout.write(JSON.stringify(record))
  `
  const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script, tendriller], { cwd: dirname(tendriller), env: { ...process.env, TZ: 'Pacific/Auckland', LANG: 'C' } })
  assert.deepEqual(JSON.parse(stdout), here)
})
