// SPDX-License-Identifier: MIT
// Builds the Desktop Chess app: one offline document with the board
// (cm-chessboard, MIT), the rules (chess.js, BSD-2-Clause) and the unmodified
// Stockfish.js 19 lite single-threaded release (GPL-3.0). The page also
// carries the engine's corresponding source; its network is recovered from
// the Wasm data segments on request (chess-game.mjs embeddedNetwork).
//
//   node scripts/desktop-apps/chess.mjs fetch                 verify the pinned upstream files
//   node scripts/desktop-apps/chess.mjs build [tendriller]    write docs/tutorial/templates/desktop/chess.json
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { installDesktopBridge } from './bridge.mjs'
import { ENGINE, embeddedNetwork } from './chess-game.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../..')
const commit = '6ab3d63f7fe06d609b113f1caff2eac039542843'
const release = 'https://github.com/nmrugg/stockfish.js/releases/download/v19.0.2/'
export const upstream = Object.freeze({
  glue: { name: 'stockfish-19-lite-single.js', url: release + 'stockfish-19-lite-single.js',
    sha256: '2ecba87750dc4dbd47085c1975610980f0cedba87ebab2e47a91f43ba5c3404c' },
  wasm: { name: 'stockfish-19-lite-single.wasm', url: release + 'stockfish-19-lite-single.wasm', sha256: ENGINE.wasm },
  source: { name: `stockfish.js-${commit.slice(0, 12)}.tar.gz`,
    url: `https://codeload.github.com/nmrugg/stockfish.js/tar.gz/${commit}`,
    sha256: '5ac4c607e2e16db3e1a09f1b68c08c5f1f8e9bf0e5ab5a02824bd6d8d947a419' },
  license: { name: 'Copying.txt', url: `https://raw.githubusercontent.com/nmrugg/stockfish.js/${commit}/Copying.txt`,
    sha256: '0b383d5a63da644f628d99c33976ea6487ed89aaa59f0b3257992deac1171e6b' },
})
export const defaultUpstreamDir = () => process.env.CHESS_UPSTREAM_DIR || join(repo, 'artifacts/desktop/chess-upstream')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// Reuses verified files. A mismatching download never replaces a good copy.
export async function fetchUpstream(directory = defaultUpstreamDir()) {
  await mkdir(directory, { recursive: true })
  const files = {}
  for (const [key, { name, url, sha256: expected }] of Object.entries(upstream)) {
    const path = join(directory, name)
    let bytes = await readFile(path).catch(() => null)
    if (!bytes || sha256(bytes) !== expected) {
      const response = await fetch(url, { signal: AbortSignal.timeout(120000) })
      if (!response.ok) throw Error(`Download failed for ${name}: HTTP ${response.status}`)
      bytes = Buffer.from(await response.arrayBuffer())
      const actual = sha256(bytes)
      if (actual !== expected) throw Error(`${name} SHA-256 mismatch: expected ${expected}, got ${actual}`)
      await writeFile(path + '.part', bytes)
      await rename(path + '.part', path)
    }
    files[key] = { path, bytes }
  }
  embeddedNetwork(new Uint8Array(files.wasm.bytes))
  return files
}

const escapeHtml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const inlineScript = code => code.replaceAll('</script', '<\\/script').replaceAll('<!--', '<\\!--')

async function bundle(tendriller) {
  const helpers = resolve(tendriller, 'docs/tutorial/shared/helpers')
  const { build } = createRequire(resolve(tendriller, 'package.json'))('esbuild')
  const result = await build({
    absWorkingDir: repo, entryPoints: [join(here, 'chess-view.mjs')], bundle: true, minify: true,
    format: 'iife', target: 'es2022', write: false, metafile: true, legalComments: 'none',
    // The game is shared as a chess format lens document; the lens and its
    // merge rules come from the Tendriller checkout the app is built for.
    alias: {
      'chronolog-format-lens': join(helpers, 'format-lens.mjs'),
      'chronolog-chess-lens': join(helpers, 'chess-lens.mjs'),
      // The Desktop's trust words and design system, so engine moves carry the same badges
      'chronolog-trust': join(helpers, 'trust.mjs'),
      'chronolog-desktop-design': resolve(tendriller, 'docs/tutorial/templates/desktop/desktop-design.mjs'),
    },
  })
  const packages = new Set(Object.keys(result.metafile.inputs).flatMap(name =>
    name.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/) ?? []))
  return { code: result.outputFiles[0].text, packages: [...packages].sort() }
}

async function notices(packages, license) {
  const parts = [`Chess for Chronolog Desktop
The app (scripts/desktop-apps/chess*.mjs in Chronolog OS) is MIT licensed; its
bundled code is readable in this page. It runs offline: the engine's only
"fetch" is answered with the Wasm bytes embedded in the page.

Stockfish 19 · Stockfish.js 19.0.2, lite single-threaded WebAssembly build
GNU General Public License v3 (full text below).
Stockfish (c) T. Romstad, M. Costalba, J. Kiiski, G. Linscott and the
Stockfish developers (see AUTHORS in the source). Stockfish.js (c) Nathan Rugg
and Chess.com, LLC. Lite network ${ENGINE.network.name} by Chris Bao (sscg13).
The engine files are the unmodified upstream release:
  ${upstream.glue.name}  sha256 ${upstream.glue.sha256}
  ${upstream.wasm.name}  sha256 ${upstream.wasm.sha256}
Corresponding source: the "Stockfish source" button saves the stockfish.js
repository at commit ${commit} (tag v19.0.2, also at
https://github.com/nmrugg/stockfish.js/tree/v19.0.2). Rebuild with
"node build.js --lite --single-threaded" and emscripten 6.0.9 (see README.md).
The build embeds ${ENGINE.network.name} (sha256 ${ENGINE.network.sha256});
the "Network" button saves that file, recovered byte for byte from the Wasm.

Chess pieces: cm-chessboard's standard set, from Wikimedia Commons by
Cburnett, CC BY-SA 3.0 (https://creativecommons.org/licenses/by-sa/3.0/).`]
  for (const name of packages) {
    const meta = JSON.parse(await readFile(join(repo, name, 'package.json'), 'utf8'))
    parts.push(`${meta.name} ${meta.version} · ${meta.license}\n\n` + await readFile(join(repo, name, 'LICENSE'), 'utf8'))
  }
  parts.push('GNU GENERAL PUBLIC LICENSE, version 3 (Stockfish)\n\n' + license)
  return parts.join('\n\n────────\n\n')
}

const sprite = (id, svg) => `<div id="${id}" aria-hidden="true" style="position:absolute;transform:scale(0)">` +
  svg.replace(/^<\?xml[^>]*\?>/, '') + '</div>'

export async function buildChess(tendriller, files) {
  const view = await bundle(tendriller)
  for (const name of ['node_modules/chess.js', 'node_modules/cm-chessboard'])
    if (!view.packages.includes(name)) throw Error('Missing bundled package ' + name)
  const board = join(repo, 'node_modules/cm-chessboard/assets')
  const [css, markersCss, promotionCss, pieces, markers] = await Promise.all([
    'chessboard.css', 'extensions/markers/markers.css', 'extensions/promotion-dialog/promotion-dialog.css',
    'pieces/standard.svg', 'extensions/markers/markers.svg'].map(file => readFile(join(board, file), 'utf8')))
  const assets = {
    glue: files.glue.bytes.toString('utf8'),
    wasm: files.wasm.bytes.toString('base64'),
    source: files.source.bytes.toString('base64'),
    sourceName: upstream.source.name,
    notices: await notices(view.packages, files.license.bytes.toString('utf8')),
  }
  const policy = "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; worker-src blob:; " +
    "style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'"
  const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Chess</title>
<style>${css}\n${markersCss}\n${promotionCss}\n${style}</style>
<script>(${installDesktopBridge})()</script>
<body>${sprite('cm-chessboard-sprite', pieces)}${sprite('cm-chessboard-markers', markers)}
<main>
  <section class="board-wrap" aria-label="Board"><div id="eval" class="eval" role="img" hidden></div><div id="board" aria-hidden="true"></div><p id="board-text" class="sr-only"></p></section>
  <aside>
    <header><h1>Chess</h1><output id="status" role="status"></output><p id="last-move" class="sr-only" role="status"></p></header>
    <div id="prompt" class="prompt"><strong></strong><span></span>
      <em>One position, two futures: Fork this window from its title bar, then play a different line in each copy.</em></div>
    <div class="players">
      <label><span class="dot white"></span>White <select id="white-player"><option value="human">Human</option><option value="engine">Stockfish</option></select></label>
      <label><span class="dot black"></span>Black <select id="black-player"><option value="human">Human</option><option value="engine">Stockfish</option></select></label>
      <label>Strength <select id="nodes"><option value="20000">Quick · 20,000 nodes</option><option value="100000">Standard · 100,000 nodes</option><option value="400000">Deep · 400,000 nodes</option></select></label>
    </div>
    <p id="seats" class="seats" hidden></p>
    <label class="move-entry">Your move <input id="move-entry" autocomplete="off" spellcheck="false" placeholder="e4, Nf3, O-O" aria-describedby="status"></label>
    <div class="actions">
      <button id="engine-move" class="primary" type="button">Engine move</button>
      <select id="new-game" aria-label="New game"><option value="">New game…</option></select>
      <button id="flip" type="button" title="Turn the board in this window only">Flip</button>
    </div>
    <ol id="moves" aria-label="Moves"></ol>
    <div id="proof" class="proof" hidden>
      <div class="proof-head"><b></b><span class="trust"></span></div>
      <p class="analysis"><span id="score"></span> · depth <span id="depth"></span><br>Best line: <span id="pv"></span></p>
      <span class="detail"></span>
      <div class="verify-row"></div>
    </div>
    <footer>
      <button id="pgn" type="button">Save PGN</button>
      <details><summary>Source and licenses</summary>
        <p><button id="engine-source" type="button">Stockfish source</button>
        <button id="engine-network" type="button">Network ${ENGINE.network.name}</button></p>
        <pre id="notices"></pre></details>
    </footer>
  </aside>
</main>
<script>globalThis.chessAssets=${JSON.stringify(assets).replaceAll('<', '\\u003c')}</script>
<script>${inlineScript(view.code)}</script>
</html>
`
  return { page, packages: view.packages }
}

const style = `
:root{color-scheme:light;--bg:#f4f1ea;--panel:#fffdf8;--ink:#1f2a24;--muted:#5d6b62;--line:#d9d2c3;--accent:#2f6f4f;--light:#eeeed2;--dark:#769656}
[data-desktop-theme=dark]{color-scheme:dark;--bg:#161b19;--panel:#1e2522;--ink:#e3ebe6;--muted:#9aaba2;--line:#34403b;--accent:#6cc296}
*{box-sizing:border-box}html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,sans-serif;overflow:hidden}
main{display:grid;grid-template-columns:minmax(0,1fr) minmax(260px,320px);height:100dvh}
.board-wrap{display:grid;place-items:center;padding:14px;min-width:0;min-height:0}
#board{width:min(100%,calc(100dvh - 28px));aspect-ratio:1}
.cm-chessboard.chronolog .board .square.white{fill:var(--light)}.cm-chessboard.chronolog .board .square.black{fill:var(--dark)}
.cm-chessboard.chronolog .coordinates .coordinate{fill:#5b6b52;font-size:7px;font-weight:600}
.cm-chessboard.chronolog .coordinates .coordinate.black{fill:var(--light)}.cm-chessboard.chronolog .coordinates .coordinate.white{fill:var(--dark)}
.cm-chessboard .markers .marker.marker-square{fill:#f6e05e;opacity:.45}
.cm-chessboard .markers .marker.marker-circle-danger{stroke:#d33;stroke-width:3px;opacity:.8}
.thinking #board{filter:saturate(.85)}
aside{display:flex;flex-direction:column;gap:10px;padding:14px 14px 10px 4px;min-height:0}
header{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}h1{font-size:17px;margin:0}
#status{color:var(--muted);font-weight:600}.move-entry{display:flex;align-items:center;gap:.5rem;font-weight:600}.move-entry input{flex:1;min-width:0;font:inherit;padding:.3rem .5rem}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}#status.notice{color:#b5562c}
.prompt{background:var(--panel);border:1px solid var(--line);border-left:4px solid var(--accent);border-radius:8px;padding:8px 10px;display:grid;gap:3px}
.prompt em{color:var(--muted);font-size:12.5px}
.players{display:grid;gap:6px}.players label{display:flex;align-items:center;gap:8px}
.players select{margin-left:auto;min-width:11.5em}
.dot{width:12px;height:12px;border-radius:50%;border:1px solid #777}.dot.white{background:#fff}.dot.black{background:#222}
.actions{display:flex;gap:6px;flex-wrap:wrap}
button,select{font:inherit;color:inherit;background:var(--panel);border:1px solid var(--line);border-radius:7px;padding:5px 10px;cursor:pointer}
button:hover:not(:disabled),select:hover{border-color:var(--accent)}button:disabled{opacity:.55;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
#moves{flex:1;min-height:60px;overflow:auto;margin:0;padding:6px;list-style:none;background:var(--panel);border:1px solid var(--line);border-radius:8px;font:13px/1.7 ui-monospace,monospace}
#moves li{display:grid;grid-template-columns:3.2em 1fr 1fr}#moves .n{color:var(--muted)}
#moves .m{padding:0 4px;border-radius:4px}#moves .m.last{background:#f6e05e55;font-weight:700}
.sf{font:600 10px system-ui;margin-left:5px;padding:1px 4px;border-radius:4px;background:#8883;vertical-align:1px;cursor:help}
.sf.ok,.proof.ok b{color:#1d7a46}.sf.ok{background:#2f9e5c26}.sf.bad,.proof.bad b{color:#b3261e}.sf.bad{background:#b3261e22}
.proof{display:grid;gap:2px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel);font-size:12.5px}
.proof .detail,#verify-progress{color:var(--muted)}.proof-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.analysis{margin:0;font-variant-numeric:tabular-nums}.analysis #pv{font-family:ui-monospace,monospace}#verify-progress{margin:0}
.verify-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.seats{margin:0;color:var(--muted);font-size:12.5px;display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center}
.seats .seat{display:inline-flex;align-items:center;gap:6px}.seats .seat[data-state=mine]{color:var(--ink);font-weight:600}.seats .seat[data-state=idle]{font-style:italic}
.board-wrap:has(.eval:not([hidden])){grid-template-columns:auto minmax(0,1fr);gap:8px}
.eval{--white:50%;width:12px;align-self:stretch;max-height:calc(100dvh - 28px);border-radius:4px;border:1px solid var(--line);
background:linear-gradient(to top,#f4f4f4 var(--white),#2b2b2b var(--white))}
footer{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px}
details{margin-left:auto}summary{cursor:pointer;color:var(--muted)}
details[open]{position:fixed;inset:6% 5%;z-index:9;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px;overflow:auto;box-shadow:0 10px 40px #0005}
pre{white-space:pre-wrap;font-size:11.5px}
@media (max-width:640px){body{overflow:auto}main{grid-template-columns:1fr;height:auto}
#board{width:min(100%,92dvh)}aside{padding:4px 12px 12px}#moves{max-height:30dvh}}
`

export async function writeChess(tendriller, files) {
  const { page, packages } = await buildChess(tendriller, files)
  const destination = join(tendriller, 'docs/tutorial/templates/desktop')
  const digest = sha256(page)
  const data = gzipSync(page, { level: 9 }).toString('base64')
  const maximumAsset = 8 * 1024 * 1024, pieceLength = 3 * 1024 * 1024
  const parts = data.length + 256 < maximumAsset ? 0 : Math.ceil(data.length / pieceLength)
  for (let i = 0; i < parts; i++)
    await writeFile(join(destination, `chess-${i}.json`), JSON.stringify(data.slice(i * pieceLength, (i + 1) * pieceLength)) + '\n')
  await writeFile(join(destination, 'chess.json'), JSON.stringify(parts ? { digest, parts } : { digest, data }) + '\n')
  for (const file of await readdir(destination)) {
    const shard = /^chess-(\d+)\.json$/.exec(file)
    if (shard && Number(shard[1]) >= parts) await rm(join(destination, file))
  }
  return { digest, parts, pageBytes: Buffer.byteLength(page), assetBytes: data.length, packages }
}

if (import.meta.main) {
  const [action = 'build', tendriller = resolve(repo, '../tendriller')] = process.argv.slice(2)
  if (!['fetch', 'build'].includes(action)) throw Error('Use fetch, or build [tendriller checkout]')
  const files = await fetchUpstream()
  if (action === 'fetch') {
    for (const [key, { path, bytes }] of Object.entries(files)) console.log(key, path, bytes.length)
  } else {
    console.log(JSON.stringify(await writeChess(resolve(tendriller), files), null, 1))
  }
}
