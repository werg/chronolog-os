// SPDX-License-Identifier: MIT
// The programs a page stores carry no comments (scripts/build-reducers.mjs): a JSDoc type or a
// comment in a reducer costs a page nothing, and Node and browsers store the same bytes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'
import { ContentAddressedStore, decodePackageNode, MemoryBytesStore, readBlobDag } from '@chronolog/peer-session/kernel'
import { programOf, REDUCER_MODULES, staleReducers, stripModule } from '../scripts/build-reducers.mjs'
import { installOsHostFromBytes } from '../packages/wasm-os/src/os-browser.mjs'
import { installOsHost } from '../packages/wasm-os/src/os.mjs'
import { putProcTreeProgram } from '../packages/wasm-os/src/proc-tree.mjs'
import { REDUCERS } from '../packages/wasm-os/src/reducers.generated.mjs'
import { present } from './present.mjs'

const root = resolve(import.meta.dirname, '..')

/** The comments of a module, by TypeScript's parser: those before and after each of its tokens. */
function commentsOf(text) {
  const file = ts.createSourceFile('m.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const found = new Set()
  const visit = node => {
    for (const range of [...ts.getLeadingCommentRanges(text, node.pos) ?? [], ...ts.getTrailingCommentRanges(text, node.end) ?? []]) found.add(text.slice(range.pos, range.end))
    if (!ts.isTokenKind(node.kind)) node.getChildren(file).forEach(visit)
  }
  visit(file)
  return [...found]
}

test('stripping removes every comment and nothing that only looks like one; the program and its lines stay', async () => {
  const source = [
    '//! Header', '/** @typedef {{ a: string }} T */', '',
    'const url = "http://x/*no*/" // trailing', "const re = /[/*]\\/\\/ '`/u, half = 8 / 2 / 1 /* c */",
    'const text = `// kept ${ /* gone */ url + `/* kept ${half} */` } ',
    '  indented // kept`',
    'export const cast = /** @type {T} */ (/** @type {unknown} */ ({ a: text }))',
    'function f(/** @type {number} */ a, b = -/* c */-a) {', '  return /* a new line', '  here ends the statement */ a', '}',
    'const g = () => { /* nothing */ }',
    'let n = 1 /* a', '*/ ++n', 'export const out = [url, re.source, half, text, cast.a === text, f(3), g(), n, new Error().stack.split("\\n")[1].match(/:(\\d+):\\d+\\)?$/u)[1]]',
    '// end',
  ].join('\n')
  const stripped = stripModule(source)
  assert.deepEqual(commentsOf(stripped), [])
  assert.ok(commentsOf(source).length >= 10, 'the check sees the comments of the source')
  assert.deepEqual(programOf(stripped), programOf(source))
  assert.notDeepEqual(programOf(stripped.replace('half = 8 / 2', 'half = 8 * 2')), programOf(source), 'an operator is part of the program')
  const run = async text => (await import('data:text/javascript,' + encodeURIComponent(text))).out
  const want = ['http://x/*no*/', "[/*]\\/\\/ '`", 4, '// kept http://x/*no*//* kept 4 */ \n  indented // kept', true, undefined, undefined, 2, '16']
  assert.deepEqual(await run(source), want)
  assert.deepEqual(await run(stripped), want, 'the stripped module does the same, and an error names the same line')
  assert.equal(stripModule(stripped), stripped, 'stripping again changes nothing')
  assert.throws(() => stripModule('const = 1'), /REDUCER_SOURCE_INVALID/u)
})

test('the committed modules are what their sources give, each the same program without a comment', async () => {
  assert.deepEqual(staleReducers(), [], 'run npm run build:reducers')
  for (const [target, sources] of Object.entries(REDUCER_MODULES)) {
    const { REDUCERS: stored } = await import(resolve(root, target))
    assert.deepEqual(Object.keys(stored), sources.map(path => basename(path)))
    for (const path of sources) {
      const text = stored[basename(path)]
      assert.deepEqual(commentsOf(text), [], path)
      assert.deepEqual(programOf(text), programOf(readFileSync(resolve(root, path), 'utf8')), path)
    }
  }
})

test('Node and the browser build store one OS program, whose files are the comment-free modules', async () => {
  const node = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const browser = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const shellWasmBytes = new Uint8Array(readFileSync(resolve(root, 'packages/wasm-os/artifacts/chronolog-shell.wasm')))
  const { module } = await installOsHost(/** @type {any} each vendored package declares its own copy of the class */ (node), { packages: {} })
  assert.equal((await installOsHostFromBytes(/** @type {any} */ (browser), { shellWasmBytes })).module, module)
  const filesOf = async (cas, ref) => {
    const { files } = decodePackageNode(present(await cas.get(ref.slice('cas:sha256-'.length), 'public')).bytes)
    return Object.fromEntries(await Promise.all(Object.entries(present(files)).map(async ([name, file]) =>
      [name, new TextDecoder().decode(present(await readBlobDag(cas, String(file).replace(/^cas:sha256-/u, ''), 'public')))])))
  }
  assert.deepEqual(await filesOf(browser, module), { 'index.mjs': REDUCERS['os-topic.mjs'], 'accounts.mjs': REDUCERS['accounts.mjs'] })
  assert.deepEqual(await filesOf(node, await putProcTreeProgram(/** @type {any} */ (node))),
    { 'index.mjs': REDUCERS['proc-tree-topic.mjs'], 'staged-topic.mjs': REDUCERS['staged-topic.mjs'], 'kernel-runs.mjs': REDUCERS['kernel-runs.mjs'] })
})
