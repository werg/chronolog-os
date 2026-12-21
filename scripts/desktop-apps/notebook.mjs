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
import { syntaxVariables } from './notebook-theme.mjs'

const here = import.meta.dirname
const inputs = join(here, 'notebook')
// No network, no workers, no frames. Images are data: URIs from cell outputs.
export const notebookPolicy = "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; " +
  "img-src data:; font-src 'none'; connect-src 'none'; worker-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

const style = `
:root{color-scheme:light dark;--bg:light-dark(#fdfdfb,#14191b);--fg:light-dark(#1d2327,#e3e7ea);--muted:light-dark(#5d6870,#97a3ab);
--line:light-dark(#dfe3e6,#2c3438);--panel:light-dark(#f3f5f6,#1b2226);--accent:#2f6fd0;--warn:light-dark(#8a5a00,#e3b45a);--error:light-dark(#b3261e,#f28b82);
${syntaxVariables()}}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
body{display:flex;flex-direction:column}
#toolbar{display:flex;gap:4px;align-items:center;padding:6px 8px;border-bottom:1px solid var(--line);background:var(--panel)}
#toolbar button,#banner button,.cell-tools button,.cell-tools select{font:inherit;font-size:13px;padding:3px 9px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:inherit;cursor:pointer}
#toolbar button:hover:not(:disabled),.cell-tools button:hover:not(:disabled){background:var(--panel)}
#toolbar button:disabled,.cell-tools :disabled{opacity:.45;cursor:default}#toolbar .gap{flex:1}
#toolbar [hidden],.menu[hidden]{display:none}
#toolbar .primary{background:var(--accent);border-color:var(--accent);color:#fff}#toolbar .primary:hover:not(:disabled){background:#285fb3}
.split{display:inline-flex}.split>button:first-child,.split>button:nth-child(2){border-radius:6px 0 0 6px}
.split>.caret{border-radius:0 6px 6px 0;padding:3px 6px;border-left-color:color-mix(in srgb,#fff 35%,var(--accent))}
:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.menu{position:fixed;z-index:20;min-width:12rem;display:grid;padding:4px;border:1px solid var(--line);border-radius:8px;background:var(--bg);box-shadow:0 8px 28px rgba(0,0,0,.2)}
.menu [role=menuitem]{all:unset;box-sizing:border-box;padding:6px 10px;border-radius:5px;cursor:pointer;font-size:13px}
.menu [role=menuitem]:hover,.menu [role=menuitem]:focus-visible{background:var(--panel);outline:2px solid var(--accent);outline-offset:-2px}
#kernel-bar{display:flex;align-items:center;gap:4px;padding:2px 10px;border-bottom:1px solid var(--line);font-size:12px;color:var(--muted)}
#kernel{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;gap:6px}
#kernel.running{color:var(--accent)}#kernel .dot{color:#2f7d5b;font-size:10px}
#kernel-info{font:inherit;font-size:12px;line-height:1;padding:2px 5px;border:0;border-radius:9px;background:none;color:var(--muted);cursor:pointer}
#kernel-info[aria-expanded=true]{background:var(--panel);color:var(--fg)}
#kernel-more{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;padding:2px 10px 4px;font-size:12px;color:var(--muted);border-bottom:1px solid var(--line);overflow-wrap:anywhere}#kernel-more[hidden]{display:none}
#kernel-copy{font:inherit;font-size:11.5px;padding:1px 6px;border:1px solid var(--line);border-radius:4px;background:none;color:var(--muted);cursor:pointer}#kernel-copy[hidden]{display:none}
#banner{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px 10px;background:light-dark(#fff4d6,#3a2f12);border-bottom:1px solid var(--line)}
#banner[hidden]{display:none}#banner span{flex:1 1 280px}
#cells{flex:1;overflow:auto;padding:16px 12px 80px}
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
.ran{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:11.5px;color:var(--muted);opacity:.85;margin:2px 0}.ran:empty{display:none}
.trust{padding:0 6px;border:1px solid var(--line);border-radius:9px;font-size:11px}.trust[data-tone=ok]{border-color:#2f7d5b;color:#2f7d5b}
.trust.quiet{padding:0;border:0;font-size:12px;cursor:help}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.trust[data-tone=info]{border-color:#2f6db3;color:#2f6db3}.trust[data-tone=violet]{border-color:#7a4fb3;color:#7a4fb3}
.trust[data-tone=warn]{border-color:var(--warn);color:var(--warn)}.trust[data-tone=danger]{border-color:var(--error);color:var(--error)}
.stored{padding:10px;border:1px dashed var(--line);border-radius:4px;font-size:12px;color:var(--muted)}.stored img{display:block}
/* A cell's own actions float on its top edge while it is hovered, selected or focused */
.cell{position:relative}.cell-tools{position:absolute;z-index:2;top:-11px;right:8px;display:flex;gap:2px;padding:1px;border:1px solid var(--line);border-radius:7px;background:var(--bg);opacity:0;transition:opacity .12s}
/* Each control is at least 24px square (WCAG 2.5.8; axe: target-size) */
.cell-tools button,.cell-tools select{font-size:11.5px;padding:0 6px;min-height:24px;min-width:24px;border-color:transparent;color:var(--muted)}
.cell-tools button:hover:not(:disabled),.cell-tools select:hover{color:var(--fg)}.cell-tools [hidden]{display:none}
.cell:hover>.cell-tools,.cell.selected>.cell-tools,.cell-tools:focus-within{opacity:1}
.cell.revealed{outline:3px solid #e0a800;outline-offset:2px}@media (prefers-reduced-motion:no-preference){.cell.revealed{transition:outline-color .4s}}
.compare{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:8px;margin-top:4px}.compare:empty{display:none}
.conflict{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:2px 0 4px;padding:4px 8px;border:1px solid var(--warn);border-radius:4px;font-size:12px;color:var(--warn)}.conflict[hidden]{display:none}
.conflict span{flex:1 1 220px}.conflict button{font:inherit;font-size:12px;min-height:24px;padding:1px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg);cursor:pointer}
.compare>div{border:1px solid var(--line);border-radius:4px;padding:4px 8px;min-width:0}.compare h4{margin:2px 0 4px;font-size:12px;color:var(--muted)}
.compare>button{grid-column:1/-1;justify-self:start;font:inherit;font-size:12px;padding:2px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:inherit}
/* Phones (UX8a): one column, room for the on-screen keyboard and the home bar, and touch-sized controls */
@media (max-width:600px){.cell{flex-direction:column;gap:2px}.prompt{flex:none;text-align:left;padding-top:0}#cells{padding:14px 6px calc(80px + env(safe-area-inset-bottom))}.compare{grid-template-columns:1fr}}
/* Touch: no hover, so the selected cell keeps its actions in view and the others hide theirs */
@media (pointer:coarse){#toolbar button,#banner button,.compare>button,.conflict button,.menu [role=menuitem]{min-height:40px;padding:6px 12px}.cm-content,select,input,textarea{font-size:16px}
.cell-tools{opacity:0;pointer-events:none;top:-18px}.cell.selected>.cell-tools{opacity:1;pointer-events:auto}.cell-tools button,.cell-tools select{min-height:34px;min-width:34px}}
@media (prefers-reduced-motion:reduce){.cell-tools{transition:none}}
`

// One row: Run (a split button whose menu has Run all; ■ Stop while this window runs a cell), + Code,
// + Text, and ⋯ for the rest. Moving, retyping and deleting a cell are on the cell (.cell-tools).
const markup = `<div id="toolbar" role="toolbar" aria-label="Notebook">
<span class="split" role="group" aria-label="Run">
<button data-act="run" class="primary" title="Run the cell and select the next (Shift+Enter)" aria-keyshortcuts="Shift+Enter">▶ Run</button>
<button data-act="interrupt" class="primary" hidden title="Stop the run in progress; the kernel keeps its state from before it">■ Stop</button>
<button data-menu="run-menu" class="primary caret" aria-label="More ways to run" title="More ways to run" aria-haspopup="menu" aria-expanded="false" aria-controls="run-menu">▾</button>
</span>
<div class="menu" id="run-menu" role="menu" aria-label="Run" hidden>
<button role="menuitem" tabindex="-1" data-act="run-all" title="Run every code cell from the top">Run all</button>
</div>
<button data-act="add-code" title="Add a code cell below (B)">+ Code</button>
<button data-act="add-markdown" title="Add a text cell below">+ Text</button>
<span class="gap"></span>
<button data-menu="more-menu" aria-label="More notebook actions" title="Compare, export, publish and licenses" aria-haspopup="menu" aria-expanded="false" aria-controls="more-menu">⋯</button>
<div class="menu" id="more-menu" role="menu" aria-label="Notebook actions" hidden>
<button role="menuitem" tabindex="-1" data-act="as-of" title="Run the selected cell on a fork of the kernel as it was 5 minutes ago, beside the present one">Run as of 5 min ago</button>
<button role="menuitem" tabindex="-1" data-act="export" title="Download this notebook as an .ipynb file, plots included">Export .ipynb</button>
<button role="menuitem" tabindex="-1" data-act="publish" title="Download a page of the cells and their outputs, which anyone can open; nothing on it runs">Publish page</button>
<button role="menuitem" tabindex="-1" data-act="notices" title="Licenses of the bundled software">Licenses</button>
</div>
</div>
<div id="kernel-bar"><div id="kernel" role="status"></div><button type="button" id="kernel-info" aria-label="Kernel details" title="Kernel details" aria-expanded="false" aria-controls="kernel-more">ⓘ</button></div>
<div id="kernel-more" hidden><span id="kernel-facts"></span><button type="button" id="kernel-copy" hidden>Copy process id</button></div>
<div id="banner" role="alert" hidden></div>
<main id="cells" aria-label="Cells"></main>`

export function notebookPage(/** @type {{ script?: any, notices?: any }} */ { script, notices }) {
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
