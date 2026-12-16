// SPDX-License-Identifier: MIT
// Build the Notebook as one offline Desktop document:
//   node scripts/desktop-apps/notebook.mjs [../tendriller]
// Installs the locked inputs in artifacts/desktop, bundles CodeMirror, marked,
// DOMPurify, the ipynb format lens and the demo notebook with esbuild, and
// writes notebook.json (plus notebook-N.json parts when large) into the
// Desktop template.
//
// Why not JupyterLite: it needs a service worker, browser storage and chunk
// fetches from its own origin, none of which an opaque-origin sandboxed
// document has, and its kernels are Pyodide or Xeus builds. Ours is the
// Chronolog OS CPython process, so the page is an editor and output renderer
// that speaks nbformat; the kernel runs as process operations via the Desktop.
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { installDesktopBridge } from './bridge.mjs'
import { packDocument, packageNotice } from './excalidraw.mjs'

const here = import.meta.dirname
const inputs = join(here, 'notebook')
// No network, no workers, no frames. Images are data: URIs from cell outputs.
export const notebookPolicy = "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; " +
  "img-src data:; font-src 'none'; connect-src 'none'; worker-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const style = `
:root{color-scheme:light dark;--bg:light-dark(#fdfdfb,#14191b);--fg:light-dark(#1d2327,#e3e7ea);--muted:light-dark(#5d6870,#97a3ab);
--line:light-dark(#dfe3e6,#2c3438);--panel:light-dark(#f3f5f6,#1b2226);--accent:#2f6fd0;--warn:light-dark(#8a5a00,#e3b45a);--error:light-dark(#b3261e,#f28b82)}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
body{display:flex;flex-direction:column}
#toolbar{display:flex;flex-wrap:wrap;gap:4px;align-items:center;padding:6px 8px;border-bottom:1px solid var(--line);background:var(--panel)}
#toolbar button,#toolbar select,#banner button{font:inherit;font-size:13px;padding:3px 9px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:inherit;cursor:pointer}
#toolbar button:disabled{opacity:.45;cursor:default}#toolbar .gap{flex:1}#toolbar .sep{width:1px;align-self:stretch;background:var(--line);margin:0 4px}
#kernel{padding:3px 10px;font-size:12px;color:var(--muted);border-bottom:1px solid var(--line);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;gap:6px}
#kernel.running{color:var(--accent)}
#banner{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px 10px;background:light-dark(#fff4d6,#3a2f12);border-bottom:1px solid var(--line)}
#banner[hidden]{display:none}#banner span{flex:1 1 280px}
#cells{flex:1;overflow:auto;padding:10px 12px 80px}
.cell{display:flex;gap:6px;padding:4px 6px;border:1px solid transparent;border-left:3px solid transparent;border-radius:4px;margin-bottom:6px;outline:none}
.cell.selected{border-left-color:var(--accent);background:light-dark(#f6f9fd,#182029)}
.cell.running{border-left-color:var(--accent);background:light-dark(#eef5ff,#162333)}
.cell.running .prompt,.cell.queued .prompt{color:var(--accent);font-weight:600}
@keyframes nb-spin{to{transform:rotate(360deg)}}
.spinner{display:inline-block;width:11px;height:11px;flex:0 0 11px;border:2px solid var(--line);border-top-color:var(--accent);border-radius:50%;animation:nb-spin .75s linear infinite}
@media (prefers-reduced-motion:reduce){.spinner{animation:none}}
.prompt{flex:0 0 52px;text-align:right;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);padding-top:6px}
.body{flex:1;min-width:0}.editor{border:1px solid var(--line);border-radius:4px;background:var(--panel)}
.markdown .editor{background:var(--bg)}.editor[hidden],.rendered[hidden]{display:none}
.cm-editor{background:transparent}.cm-editor.cm-focused{outline:1px solid var(--accent)}
.rendered{padding:2px 6px}.rendered h1{font-size:1.6em;margin:.3em 0}.rendered h2{font-size:1.3em;margin:.4em 0}
.rendered code{font:12.5px ui-monospace,monospace;background:var(--panel);padding:0 3px;border-radius:3px}
.outputs pre{margin:4px 0;font:12.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-word}
.outputs .stderr{background:light-dark(#fdeeee,#2c1a1a)}.outputs .error{background:light-dark(#fdeeee,#2c1a1a);padding:4px 6px;border-radius:4px}
.outputs img{max-width:100%;background:#fff;border-radius:4px}.outputs .rich{margin:4px 0;overflow-x:auto}
.outputs table{border-collapse:collapse;font-size:12.5px}.outputs th,.outputs td{border:1px solid var(--line);padding:2px 8px;text-align:right}
.note{font-size:12px;color:var(--muted)}.note:empty{display:none}.note.running{color:var(--accent);display:flex;align-items:center;gap:6px;padding:4px 0}.note.warn{color:var(--warn)}.note.error{color:var(--error)}
.ran{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:12px;color:var(--muted);margin:2px 0}.ran:empty{display:none}
.trust{padding:0 6px;border:1px solid var(--line);border-radius:9px;font-size:11px}.trust[data-tone=ok]{border-color:#2f7d5b;color:#2f7d5b}
.trust[data-tone=info]{border-color:#2f6db3;color:#2f6db3}.trust[data-tone=violet]{border-color:#7a4fb3;color:#7a4fb3}
.trust[data-tone=warn]{border-color:var(--warn);color:var(--warn)}.trust[data-tone=danger]{border-color:var(--error);color:var(--error)}
.stored{padding:10px;border:1px dashed var(--line);border-radius:4px;font-size:12px;color:var(--muted)}.stored img{display:block}
.cell{position:relative}.cell-link{position:absolute;top:2px;right:2px;opacity:0;font:inherit;font-size:11px;padding:0 6px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--muted)}
.cell:hover>.cell-link,.cell.selected>.cell-link,.cell-link:focus-visible{opacity:1}
.cell.revealed{outline:3px solid #e0a800;outline-offset:2px}@media (prefers-reduced-motion:no-preference){.cell.revealed{transition:outline-color .4s}}
.compare{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:8px;margin-top:4px}.compare:empty{display:none}
.compare>div{border:1px solid var(--line);border-radius:4px;padding:4px 8px;min-width:0}.compare h4{margin:2px 0 4px;font-size:12px;color:var(--muted)}
.compare>button{grid-column:1/-1;justify-self:start;font:inherit;font-size:12px;padding:2px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:inherit}
/* Phones (UX8a): one column, room for the on-screen keyboard and the home bar, and touch-sized controls */
@media (max-width:600px){.cell{flex-direction:column;gap:2px}.prompt{flex:none;text-align:left;padding-top:0}#cells{padding:8px 6px calc(80px + env(safe-area-inset-bottom))}.compare{grid-template-columns:1fr}#toolbar .sep,#toolbar .gap{display:none}}
@media (pointer:coarse){#toolbar button,#toolbar select,#banner button,.compare>button{min-height:40px;padding:6px 12px}.cm-content,select,input,textarea{font-size:16px}.cell-link{opacity:1}}
`

const markup = `<div id="toolbar" role="toolbar" aria-label="Notebook">
<button data-act="run" title="Run the cell and select the next (Shift+Enter)">▶ Run</button>
<button data-act="run-all" title="Run every code cell from the top">Run all</button>
<button data-act="interrupt" title="Abandon the run in progress; the kernel keeps its state from before it">■ Interrupt</button>
<span class="sep"></span>
<button data-act="add-code" title="Add a code cell below (B)">+ Code</button>
<button data-act="add-markdown" title="Add a text cell below">+ Text</button>
<button data-act="up" title="Move the cell up">↑</button><button data-act="down" title="Move the cell down">↓</button>
<button data-act="delete" title="Delete the cell">Delete</button>
<select id="cell-type" aria-label="Cell type"><option value="code">Code</option><option value="markdown">Text</option><option value="raw">Raw</option></select>
<span class="gap"></span>
<button data-act="as-of" title="Run the selected cell on a fork of the kernel as it was 5 minutes ago, beside the present one">As of 5 min ago</button>
<button data-act="export" title="Download this notebook as an .ipynb file, plots included">Export .ipynb</button>
<button data-act="publish" title="Download a page of the cells and their outputs, which anyone can open; nothing on it runs">Publish page</button>
<button data-act="notices" title="Licenses of the bundled software">Licenses</button>
</div>
<div id="kernel" role="status"></div>
<div id="banner" role="alert" hidden></div>
<main id="cells" aria-label="Cells"></main>`

export function notebookPage({ script, notices }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${notebookPolicy}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Notebook</title>
<script>(${installDesktopBridge})()</script>
<style>${style}</style>
<script type="text/plain" id="notices">${escape(notices)}</script>
<script>globalThis.chronologNotebookNotices=document.getElementById('notices').textContent</script>
</head><body>${markup}
<script src="data:text/javascript;base64,${Buffer.from(script).toString('base64')}"></script>
</body></html>`
}

async function notices(staging, inputsUsed) {
  const modules = join(staging, 'node_modules')
  const packages = new Set()
  for (const input of inputsUsed) {
    const match = input.replaceAll('\\', '/').match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//)
    if (match) packages.add(match[1])
  }
  const sections = ['Notebook for Chronolog Desktop',
    'An nbformat 4.5 editor and output renderer. Cells run in a Chronolog OS CPython process (chronolog_kernel).',
    'Bundled: CodeMirror 6 (MIT), Lezer (MIT), marked (MIT), DOMPurify (MPL-2.0 or Apache-2.0); no Jupyter code.', '']
  for (const name of [...packages].sort()) {
    const directory = join(modules, name)
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
    const files = []
    for (const entry of await readdir(directory)) {
      if (/^(licen[sc]e|copying)(\.|$)/i.test(entry)) files.push({ name: entry, text: await readFile(join(directory, entry), 'utf8') })
    }
    sections.push(packageNotice(manifest, files))
  }
  return { text: sections.join('\n'), packages: packages.size }
}

export async function buildNotebook(tendriller, artifacts = resolve(here, '../../artifacts/desktop')) {
  const helpers = join(tendriller, 'docs/tutorial/shared/helpers')
  const destination = join(tendriller, 'docs/tutorial/templates/desktop')
  await mkdir(artifacts, { recursive: true })
  const staging = await mkdtemp(join(artifacts, '.notebook-'))
  try {
    for (const file of ['package.json', 'package-lock.json']) await copyFile(join(inputs, file), join(staging, file))
    // The lockfile pins every package by integrity hash.
    await promisify(execFile)('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'],
      { cwd: staging, maxBuffer: 16 * 1024 * 1024 })
    const { build } = createRequire(join(staging, 'package.json'))('esbuild')
    const result = await build({
      entryPoints: [join(here, 'notebook-view.mjs')],
      absWorkingDir: staging, nodePaths: [join(staging, 'node_modules')],
      bundle: true, minify: true, write: false, metafile: true, outdir: join(staging, 'out'),
      format: 'iife', platform: 'browser', target: 'es2022', legalComments: 'none',
      alias: {
        'chronolog-ipynb-lens': join(helpers, 'ipynb-lens.mjs'),
        'chronolog-notebook-seed': join(destination, 'notebook-seed.mjs'),
      },
      logLevel: 'warning',
    })
    const script = result.outputFiles.find(file => file.path.endsWith('.js'))
    if (!script) throw Error('esbuild produced no script.')
    if (result.outputFiles.some(file => file.path.endsWith('.css'))) throw Error('The notebook styles itself; no style sheet expected.')
    const license = await notices(staging, Object.keys(result.metafile.inputs))
    const page = notebookPage({ script: script.text, notices: license.text })
    const { manifest, parts } = packDocument(page)
    for (const name of await readdir(destination)) if (/^notebook(-\d+)?\.json$/.test(name)) await rm(join(destination, name))
    for (const [i, part] of parts.entries()) await writeFile(join(destination, `notebook-${i}.json`), JSON.stringify(part) + '\n')
    await writeFile(join(destination, 'notebook.json'), JSON.stringify(manifest) + '\n')
    return { digest: manifest.digest, html: Buffer.byteLength(page), packed: JSON.stringify(manifest).length + parts.join('').length,
      parts: parts.length, packages: license.packages }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const report = await buildNotebook(resolve(process.argv[2] || join(here, '../../../tendriller')))
  console.log(JSON.stringify(report))
  if (report.parts) console.log(`Set parts:${report.parts} on the notebook entry in gui-catalog.mjs.`)
}
