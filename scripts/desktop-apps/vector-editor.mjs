// SPDX-License-Identifier: MIT
// Build from the same locked CodeMirror packages as the Desktop VFS editor.
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { installDesktopBridge } from './bridge.mjs';

const root = resolve(process.argv[2] || '../tendriller');
const { build } = createRequire(resolve(root, 'package.json'))('esbuild');
const result = await build({
  absWorkingDir: root, bundle: true, minify: true, write: false, metafile: true,
  stdin: { contents: await readFile(new URL('vector-view.mjs', import.meta.url), 'utf8'), resolveDir: root },
});
const packages = new Set(Object.keys(result.metafile.inputs).filter(name => name !== '<stdin>').map(name =>
  name.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/)[0]));
let notices = '';
for (const name of [...packages].sort()) {
  const license = await readFile(resolve(root, name, 'LICENSE'), 'utf8');
  notices += name.slice(13) + '\n' + license + '\n';
}
const page = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"
content="default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>Vector Studio</title>
<style>
*{box-sizing:border-box}body{margin:0;display:grid;grid-template-rows:auto minmax(0,1fr) auto;height:100dvh;background:#f7f7f2;color:#23372f;font:13px system-ui}
[data-desktop-theme=dark] body{background:#15201f;color:#dcedeb}
header,footer{display:flex;align-items:center;gap:8px;padding:8px 12px;flex-wrap:wrap}
button{color:inherit;background:transparent;border:1px solid #87978b77;font:inherit;border-radius:6px;padding:4px 9px;cursor:pointer}
button:hover{background:#80958830}b{margin-right:auto}main{display:grid;grid-template-columns:1fr 1fr;min-height:0}
#code,figure{min-width:0;min-height:0;overflow:hidden;margin:0}
figure{display:grid;place-items:center;background:radial-gradient(#91a79d38 1px,transparent 1px) 0 0/14px 14px,#101a25}
img{width:93%;height:93%;object-fit:contain;min-height:0}
.cm-editor{height:100%;font-size:13px}.cm-scroller{overflow:auto}.cm-gutters{background:transparent!important}
footer{font:12px monospace}details{margin-left:auto;cursor:pointer}pre{position:fixed;inset:10% 5% 12%;overflow:auto;background:white;color:#123;padding:18px;white-space:pre-wrap;z-index:5}
@media(max-width:590px){main{grid-template-columns:1fr;grid-template-rows:1fr 1fr}figure{grid-row:1}}
</style>
<header><b>Vector Studio</b><button id="sample">Next scene</button><button id="undo">Undo</button><button id="download">Save SVG</button></header>
<main><div id="code"></div><figure><img alt="SVG preview"></figure></main>
<footer><output></output><details><summary>CodeMirror 6 · licenses</summary><pre>${notices.replaceAll('&','&amp;').replaceAll('<','&lt;')}</pre></details></footer>
<script>(${installDesktopBridge})()</script><script src="data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}"></script>`;
const digest = createHash('sha256').update(page).digest('hex');
const data = gzipSync(page, { level: 9 }).toString('base64');
await writeFile(resolve(root,'docs/tutorial/templates/desktop/vector.json'), JSON.stringify({digest,data})+'\n');
console.log(digest, data.length, packages.size);
