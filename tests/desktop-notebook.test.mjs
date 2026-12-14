import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { notebookPage, notebookPolicy } from '../scripts/desktop-apps/notebook.mjs'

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
