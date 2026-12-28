// From JavaScript into Bun's own crates and back by callbacks, with values that only the native stack holds in between: the bundler with plugins and
// macros, the transpiler, YAML, TOML, HTMLRewriter, SQLite, a server. `MACRO=1` runs the modules' functions at build time, `N` is how many modules
// there are; `BUN_JSC_scribbleFreeCells=1 BUN_JSC_slowPathAllocsBetweenGCs=40` collects garbage all the time. Ends with `stress ok`.
// With `MACRO=1 N=12` it found that a heap's block of 0 bytes had the address of the next block (`src/malloc/system.rs` in `bun.patch`).
import { mkdirSync, writeFileSync } from 'node:fs'
type Loaded = { path: string }
/** What this file uses of Bun's own globals. */
declare const Bun: {
  build(options: { entrypoints: string[]; minify: boolean; sourcemap: 'inline'; plugins: { name: string; setup(build: {
    onResolve(of: { filter: RegExp }, does: (args: Loaded) => { path: string; namespace: string }): void
    onLoad(of: { filter: RegExp; namespace: string }, does: (args: Loaded) => Promise<{ contents: string; loader: 'json' }>): void
  }): void }[] }): Promise<{ success: boolean; outputs: (Blob & Loaded)[] }>
  Transpiler: new (options: { loader: 'tsx' }) => { scan(code: string): { imports: Loaded[]; exports: string[] } }
  YAML: { parse(text: string): unknown; stringify(value: unknown): string }
  TOML: { parse(text: string): unknown }
  serve(options: { port: number; fetch(req: Request): Promise<Response> }): { url: URL; stop(now: boolean): void }
  Glob: new (pattern: string) => { scanSync(dir: string): Iterable<string> }
  inspect(value: unknown, options: { depth: number }): string
}
declare const HTMLRewriter: new () => {
  on(selector: string, handlers: { element(e: { setAttribute(name: string, value: string): void; append(text: string, options: { html: boolean }): void }): void; text(t: { text: string; replace(text: string): void }): void }): { transform(html: string): string }
}
type Statement = { run(...values: unknown[]): void; all(): { a: number; b: string }[] }
const { Database } = await import('bun:sqlite' as string) as { Database: new (path: string) => { run(sql: string): void; prepare(sql: string): Statement; query(sql: string): Statement; transaction(does: () => void): () => void } }
const dir = '/tmp/stress'; mkdirSync(dir + '/src', { recursive: true })
const N = Number(process.env.N ?? 12)
writeFileSync(dir + '/src/macro.ts', 'export function made(n: number) { return { list: Array.from({ length: n }, (_, i) => "m" + i), deep: { a: [1, { b: "c" }] } } }\n')
for (let i = 0; i < N; i++) writeFileSync(`${dir}/src/m${i}.ts`, `${process.env.MACRO ? "import { made } from './macro.ts' with { type: 'macro' }" : "import { made } from './macro.ts'"}\nimport v from 'virtual:${i}'\n${i ? `import { x as y } from './m${i - 1}'` : 'const y = 0'}\nexport const x: number = y + v.n; export const list = made(${i + 3}).list\n`)
writeFileSync(dir + '/src/a.css', ':root{--c:red}.a{color:var(--c);&:hover{color:blue}}@media(min-width:1px){.a{margin:0 0 0 0}}')
writeFileSync(dir + '/src/index.ts', `import './a.css'\nimport { x, list } from './m${N - 1}'\nconsole.log(x, list.length)\n`)
const said: string[] = [], check = (name: string, ok: unknown) => { if (said.at(-1) !== name) console.error(name); said.push(name); if (!ok) throw new Error('wrong: ' + name) }
let seen = 0
const built = await Bun.build({ entrypoints: [dir + '/src/index.ts'], minify: true, sourcemap: 'inline', plugins: [{ name: 'virtual', setup(build) {
  build.onResolve({ filter: /^virtual:/ }, args => ({ path: args.path.slice(8), namespace: 'v' }))
  build.onLoad({ filter: /.*/, namespace: 'v' }, async args => { seen++; await 1; return { contents: JSON.stringify({ n: Number(args.path), pad: 'p'.repeat(500) }), loader: 'json' } })
} }] })
check('build', built.success && seen === N)
const js = await built.outputs.find(o => o.path.endsWith('.js'))!.text()
const log = console.log, out: unknown[][] = []; console.log = (...a) => { out.push(a) }; new Function(js.replace(/\/\/# source.*/s, ''))(); console.log = log
check('built program', out[0]![0] === N * (N - 1) / 2 && out[0]![1] === N + 2)
const transpiler = new Bun.Transpiler({ loader: 'tsx' })
for (let i = 0; i < 60; i++) { const r = transpiler.scan(`import a${i} from 'x${i}'; export const b${i} = <a b={a${i}}/>`); check('scan', r.imports.some(x => x.path === 'x' + i) && r.exports[0] === 'b' + i) }
const doc = { a: [1, 2, { b: 'x'.repeat(50), c: [null, true] }], d: { e: 'f' } }
for (let i = 0; i < 40; i++) {
  check('yaml', JSON.stringify(Bun.YAML.parse(Bun.YAML.stringify(doc))) === JSON.stringify(doc))
  check('toml', (Bun.TOML.parse(`[a]\nb = [${i}, 2]\nc = "x${i}"`) as { a: { c: string } }).a.c === 'x' + i)
}
let texts = 0
const html = new HTMLRewriter().on('p', { element(e) { e.setAttribute('n', String(texts++)); e.append('<b>' + 'z'.repeat(30) + '</b>', { html: true }) }, text(t) { if (t.text) t.replace(t.text.toUpperCase()) } }).transform('<div>' + '<p class=a>hello</p>'.repeat(200) + '</div>')
check('rewriter', html.startsWith('<div><p class="a" n="0">HELLO<b>') || html.startsWith('<div><p class=a n="0">HELLO<b>'))
const db = new Database(':memory:'); db.run('create table t(a, b)')
const put = db.prepare('insert into t values (?, ?)'); db.transaction(() => { for (let i = 0; i < 500; i++) put.run(i, 'row ' + i) })()
const rows = db.query('select a, b from t order by a').all() as { a: number; b: string }[]
check('sqlite', rows.length === 500 && rows.every((r, i) => r.a === i && r.b === 'row ' + i))
const server = Bun.serve({ port: 0, async fetch(req) { const body = await req.json() as { n: number }; return Response.json({ twice: body.n * 2, h: req.headers.get('x-n') }) } })
const answers = await Promise.all(Array.from({ length: 30 }, async (_, n) => (await fetch(server.url, { method: 'POST', headers: { 'x-n': 'v' + n }, body: JSON.stringify({ n }) })).json() as Promise<{ twice: number; h: string }>))
check('serve', answers.every((a, n) => a.twice === 2 * n && a.h === 'v' + n)); server.stop(true)
check('glob', [...new Bun.Glob('**/*.ts').scanSync(dir)].length === N + 2)
check('inspect', Bun.inspect(doc, { depth: 9 }).includes("[ null, true ]"))
check('sort', Array.from({ length: 3000 }, (_, i) => ({ k: (i * 7919) % 3001 })).sort((a, b) => a.k - b.k).every((v, i, all) => !i || all[i - 1]!.k <= v.k))
console.log('stress ok', new Set(said).size)
