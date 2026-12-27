// SPDX-License-Identifier: MIT
// real.mjs <node_modules> [name]...: packages that come as WebAssembly, doing what they are for; prints times
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
const [given, ...only] = process.argv.slice(2), root = resolve(given), at = (p) => join(root, p), require = createRequire(join(root, 'x.js')), ms = async (name, f) => { const t = performance.now(), r = await f(); console.log(`  ${name}: ${(performance.now() - t).toFixed(1)} ms`); return r }
const work = {
  async yoga () {
    const { loadYoga } = await import(at('yoga-layout/dist/src/load.js')), Yoga = await ms('load', () => loadYoga())
    const n = await ms('layout of 1,000 nodes', () => { const root = Yoga.Node.create(); root.setWidth(500); root.setFlexDirection(Yoga.FLEX_DIRECTION_ROW); root.setFlexWrap(Yoga.WRAP_WRAP); for (let i = 0; i < 1000; i++) { const c = Yoga.Node.create(); c.setWidth(50); c.setHeight(10); root.insertChild(c, i) } root.calculateLayout(undefined, undefined, Yoga.DIRECTION_LTR); return root })
    return [n.getComputedHeight(), n.getChild(999).getComputedLayout()]
  },
  async sql () {
    const init = require(at('sql.js/dist/sql-wasm.js')), SQL = await ms('load', () => init({ locateFile: (f) => at(`sql.js/dist/${f}`) })), db = new SQL.Database()
    await ms('10,000 inserts', () => { db.run('create table t(a integer primary key, b text)'); db.run('begin'); const s = db.prepare('insert into t values(?, ?)'); for (let i = 0; i < 10000; i++) s.run([i, `row ${i * 7919 % 10007}`]); s.free(); db.run('commit') })
    return ms('query', () => db.exec("select count(*), min(b), max(b), sum(length(b)) from t where b like '%9%'")[0].values)
  },
  async treesitter () {
    const T = await import(at('web-tree-sitter/tree-sitter.js')).catch(() => import(at('web-tree-sitter/web-tree-sitter.js'))), { Parser, Language } = T.Parser ? T : T.default
    await ms('load', () => Parser.init()); const js = await ms('load a language', () => Language.load(readFileSync(at('tree-sitter-javascript/tree-sitter-javascript.wasm')))), p = new Parser(); p.setLanguage(js)
    const text = readFileSync(at('yoga-layout/dist/src/wrapAssembly.js'), 'utf8').repeat(10), tree = await ms(`parse ${text.length} characters`, () => p.parse(text))
    let n = 0; const c = tree.walk(); await ms('walk', () => { const go = () => { n++; if (c.gotoFirstChild()) { do go(); while (c.gotoNextSibling()); c.gotoParent() } }; go() }); return [n, tree.rootNode.hasError]
  },
  async rollup () {
    const { rollup } = require(at('@rollup/wasm-node/dist/rollup.js'))
    const files = { a: "import { b } from 'b'; console.log(b)", b: 'export const b = 1; export const unused = 2' }
    const bundle = await ms('bundle', () => rollup({ input: 'a', plugins: [{ name: 'v', resolveId: (id) => id, load: (id) => files[id] }] })); return (await bundle.generate({ format: 'es' })).output[0].code
  },
  async swc () {
    const swc = await ms('load', () => { const s = require(at('@swc/wasm')); return s }); const text = 'const f = async <T,>(a: T): Promise<T> => a ?? (await g<T>());\n'.repeat(2000)
    return (await ms('transform', () => swc.transformSync(text, { jsc: { parser: { syntax: 'typescript', tsx: true }, target: 'es2015' } }))).code.length
  },
  async esbuild () {
    const esbuild = require(at('esbuild-wasm')); const source = 'interface A { a: number }\nexport const f = async <T extends A>(x: T): Promise<number> => { enum E { A = 1 } return x?.a ?? E.A }\n'
    const one = await ms('first transform', () => esbuild.transform(source, { loader: 'ts', target: 'es2018' })); const many = 'export const a_N = (x: number): string => `${x}`;\n'
    const big = Array.from({ length: 3000 }, (_, i) => many.replace('N', String(i))).join(''); const two = await ms(`transform ${big.length} characters`, () => esbuild.transform(big, { loader: 'ts', minify: true })); await esbuild.stop?.()
    return [one.code, two.code.length]
  }
}
for (const [name, f] of Object.entries(work)) if (!only.length || only.includes(name)) { console.log(name); try { console.log('  =', JSON.stringify(await ms('all', f))) } catch (e) { console.log(`  FAILED ${e?.stack ?? e}`); process.exitCode = 1 } }
process.exit()
