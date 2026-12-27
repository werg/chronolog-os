// SPDX-License-Identifier: MIT
// The programs a page stores carry no comments (scripts/build-reducers.ts): a JSDoc type or a
// comment in a reducer costs a page nothing, and Node and browsers store the same bytes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import ts from 'typescript'
import { ContentAddressedStore, decodePackageNode, MemoryBytesStore, readBlobDag } from '@chronolog/peer-session/kernel'
import { programOf, stripModule } from '../scripts/build-reducers.ts'
import { installOsHostFromBytes } from '../packages/wasm-os/src/os-browser.ts'
import { installOsHost } from '../packages/wasm-os/src/os.ts'
import { putProcTreeProgram } from '../packages/wasm-os/src/proc-tree.ts'
import { REDUCERS } from '../packages/wasm-os/src/reducers.generated.ts'
import { present } from './present.ts'

const root = resolve(import.meta.dirname, '..')

/** The comments of a module, by TypeScript's parser: those before and after each of its tokens. */
function commentsOf(text: string) {
  const file = ts.createSourceFile('m.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const found = new Set<string>()
  const visit = (node: ts.Node) => {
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
  const run = async (text: string) => (await import('data:text/javascript,' + encodeURIComponent(text))).out
  const want = ['http://x/*no*/', "[/*]\\/\\/ '`", 4, '// kept http://x/*no*//* kept 4 */ \n  indented // kept', true, undefined, undefined, 2, '16']
  assert.deepEqual(await run(source), want)
  assert.deepEqual(await run(stripped), want, 'the stripped module does the same, and an error names the same line')
  assert.equal(stripModule(stripped), stripped, 'stripping again changes nothing')
  assert.throws(() => stripModule('const = 1'), /REDUCER_SOURCE_INVALID/u)
})

test('Node and the browser build store one OS program, whose files are the comment-free modules', async () => {
  const node = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const browser = new ContentAddressedStore({ store: new MemoryBytesStore() })
  const shellWasmBytes = new Uint8Array(readFileSync(resolve(root, 'packages/wasm-os/artifacts/chronolog-shell.wasm')))
  const { module } = await installOsHost(node as unknown as Parameters<typeof installOsHost>[0], { packages: {} })
  assert.equal((await installOsHostFromBytes(browser as unknown as Parameters<typeof installOsHostFromBytes>[0], { shellWasmBytes })).module, module)
  const filesOf = async (cas: ContentAddressedStore, ref: string) => {
    const { files } = decodePackageNode(present(await cas.get(ref.slice('cas:sha256-'.length), 'public')).bytes)
    return Object.fromEntries(await Promise.all(Object.entries(present(files)).map(async ([name, file]) =>
      [name, new TextDecoder().decode(present(await readBlobDag(cas, String(file).replace(/^cas:sha256-/u, ''), 'public')))])))
  }
  assert.deepEqual(await filesOf(browser, module), { 'index.mjs': REDUCERS['os-topic.mjs'], 'accounts.mjs': REDUCERS['accounts.mjs'], 'processes.mjs': REDUCERS['processes.mjs'] })
  assert.deepEqual(await filesOf(node, await putProcTreeProgram(node as unknown as Parameters<typeof putProcTreeProgram>[0])),
    { 'index.mjs': REDUCERS['proc-tree-topic.mjs'], 'staged-topic.mjs': REDUCERS['staged-topic.mjs'], 'kernel-runs.mjs': REDUCERS['kernel-runs.mjs'],
      'live-lines.mjs': REDUCERS['live-lines.mjs'], 'live-tree.mjs': REDUCERS['live-tree.mjs'], 'processes.mjs': REDUCERS['processes.mjs'] })
})
