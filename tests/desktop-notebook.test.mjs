import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { notebookPage, notebookPolicy } from '../scripts/desktop-apps/notebook.mjs'
import { nextCellAfterFreshRun } from '../scripts/desktop-apps/notebook-status.mjs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')

test('the Notebook page is offline: no network origin, bridge first, licenses inside', () => {
  const page = notebookPage({ script: 'console.log("</script>")', notices: 'MIT <b>' })
  const policy = page.match(/Content-Security-Policy" content="([^"]+)"/)[1]
  assert.equal(policy, notebookPolicy)
  assert.match(policy, /^default-src 'none';/)
  assert.doesNotMatch(policy, /https?:|\*|'self'|wasm/)
  assert.match(policy, /connect-src 'none';/)
  assert.ok(page.indexOf('chronolog-desktop/1') < page.indexOf('data:text/javascript;base64,'), 'bridge runs before the app')
  assert.ok(page.includes('MIT &lt;b&gt;'))
  assert.ok(!page.includes('console.log("</script>")'), 'the script travels as a data: URI')
  for (const act of ['run', 'run-all', 'interrupt', 'export', 'as-of', 'publish']) assert.match(page, new RegExp(`data-act="${act}"`))
})

test('the Notebook inputs are pinned and carry no Pyodide or Jupyter runtime', () => {
  const manifest = JSON.parse(read('../scripts/desktop-apps/notebook/package.json'))
  const lock = JSON.parse(read('../scripts/desktop-apps/notebook/package-lock.json'))
  for (const [name, version] of Object.entries(manifest.dependencies)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, name)
    assert.equal(lock.packages['node_modules/' + name]?.version, version, name)
  }
  const names = Object.keys(lock.packages).join(' ')
  assert.doesNotMatch(names, /pyodide|jupyterlab|jupyterlite/)
  const view = read('../scripts/desktop-apps/notebook-view.mjs')
  assert.match(view, /connectNotebook/)
  assert.doesNotMatch(view, /pyodide|fetch\(|XMLHttpRequest|WebSocket/i)
})

test('nextCellAfterFreshRun advances cursor past freshly run cells without pulling a further-down cursor backward', () => {
  const mk = (id, cell_type = 'code', execution_count = null, run = null) => ({
    id, cell_type, execution_count,
    metadata: run ? { chronolog: { run } } : {},
  })
  const base = [mk('intro', 'markdown'), mk('c1'), mk('c2'), mk('c3')]
  const afterC1 = [mk('intro', 'markdown'), mk('c1', 'code', 1, { operationId: 'op1', at: 100 }), mk('c2'), mk('c3')]
  const afterC2 = [mk('intro', 'markdown'), mk('c1', 'code', 1, { operationId: 'op1', at: 100 }), mk('c2', 'code', 2, { operationId: 'op2', at: 200 }), mk('c3')]
  // Cursor sitting on c1 (or earlier intro) advances to c2 when c1 is freshly run
  assert.equal(nextCellAfterFreshRun(base, afterC1, 'c1'), 'c2')
  assert.equal(nextCellAfterFreshRun(base, afterC1, 'intro'), 'c2')
  // Cursor already further down on c3 does not jump backward when c1 is run
  assert.equal(nextCellAfterFreshRun(base, afterC1, 'c3'), null)
  // Unchanged document does not move cursor
  assert.equal(nextCellAfterFreshRun(afterC1, afterC1, 'c1'), null)
  // Multi-cell catchup advances to the cell after the latest freshly run cell
  assert.equal(nextCellAfterFreshRun(base, afterC2, 'c1'), 'c3')
  // Fresh run of the final cell stays on that cell (does not invent an id)
  const afterC3 = [mk('intro', 'markdown'), mk('c1', 'code', 1, { operationId: 'op1', at: 100 }), mk('c2', 'code', 2, { operationId: 'op2', at: 200 }), mk('c3', 'code', 3, { operationId: 'op3', at: 300 })]
  assert.equal(nextCellAfterFreshRun(afterC2, afterC3, 'c3'), 'c3')
})
