// SPDX-License-Identifier: MIT
// What a Desktop app bundle records of its sources (scripts/desktop-apps/provenance.mjs): the hash is
// the same on every run, changes when a source file's code changes, and ignores comments and layout.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { checkRegistryInputs } from '../scripts/desktop-apps/bundles.ts'
import { compareRecords, scanSource, sourceInputs, sourceRecord } from '../scripts/desktop-apps/provenance.ts'
import { tempDir } from './temp-dir.ts'

const code = (text: string) => scanSource(text).code

async function write(root: string, files: Record<string, string | Record<string, unknown>>) {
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

const tendrillerRoot = 'tendriller'
async function fixture(t: { after(run: () => unknown): void }) {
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
  const { repoRoot, tendriller, hash } = await fixture(t)
  const first = await hash()
  assert.deepEqual(await hash(), first, 'the same inputs hash the same')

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
})

test('TypeScript type-only imports and type edits are ignored, while runtime imports remain classified', async t => {
  const root = tempDir(t, 'provenance-ts-')
  const repoRoot = join(root, 'os')
  await write(repoRoot, {
    'package-lock.json': { packages: {} },
    'scripts/desktop-apps/app.ts': [
      "import type { ExternalType } from '@chronolog/peer-session/kernel'",
      "export type { OtherType } from '@chronolog/peer-session'",
      "import { helper } from './helper.ts'",
      "export type Shape = import('./types-only.ts').Shape",
      'export function run(x: number, _unused?: ExternalType): number { return helper(x) }',
    ].join('\n') + '\n',
    'scripts/desktop-apps/helper.ts': 'export const helper = (n: number): number => n + 1\n',
    'scripts/desktop-apps/types-only.ts': "export type Shape = import('chronolog/reducer').Shape\n",
  })
  const spec = { modules: ['scripts/desktop-apps/app.ts'] }
  const first = sourceRecord(await sourceInputs(spec, { repo: repoRoot, repoOnly: true }))
  assert.deepEqual(Object.keys(first.files), [
    'chronolog-os/scripts/desktop-apps/app.ts',
    'chronolog-os/scripts/desktop-apps/helper.ts',
  ], 'type-only relative imports are not followed')

  // Changing only a type annotation leaves the runtime hash unchanged
  await write(repoRoot, {
    'scripts/desktop-apps/helper.ts': 'export const helper = (n: number | bigint): number => Number(n) + 1\n',
  })
  const runtimeChanged = sourceRecord(await sourceInputs(spec, { repo: repoRoot, repoOnly: true }))
  assert.notEqual(runtimeChanged.sha256, first.sha256, 'a runtime change updates the hash')
  await write(repoRoot, {
    'scripts/desktop-apps/helper.ts': 'type Num = number\nexport const helper = (n: Num): Num => n + 1\n',
  })
  const typeOnly = sourceRecord(await sourceInputs(spec, { repo: repoRoot, repoOnly: true }))
  assert.equal(typeOnly.sha256, first.sha256, 'a type-only change leaves the hash unchanged')

  // An unclassified runtime import is still rejected
  await write(repoRoot, {
    'scripts/desktop-apps/helper.ts': "import { x } from 'unclassified-pkg'\nexport const helper = (n: number): number => n + x\n",
  })
  await assert.rejects(
    sourceInputs(spec, { repo: repoRoot, repoOnly: true }),
    /imports 'unclassified-pkg', which the registry does not classify/,
  )
})

test('every Desktop app in the real registry hashes its Chronolog OS inputs cleanly', async () => {
  assert.deepEqual(await checkRegistryInputs(), [])
})
