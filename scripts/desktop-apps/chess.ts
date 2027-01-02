// SPDX-License-Identifier: MIT
// Builds the Desktop Chess app: one offline document with the board
// (cm-chessboard, MIT), the rules (chess.js, BSD-2-Clause) and the unmodified
// Stockfish.js 19 lite single-threaded release (GPL-3.0). The page also
// carries the engine's corresponding source; its network is recovered from
// the Wasm data segments on request (chess-game.ts embeddedNetwork).
//
//   node scripts/desktop-apps/chess.ts fetch                 verify the pinned upstream files
//   npm run desktop-apps:build -- chess                       write docs/tutorial/templates/desktop-assets/chess.json
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { installDesktopBridge } from './bridge.ts'
import { ENGINE, embeddedNetwork } from './chess-game.ts'
import { templateDirs } from './layout.ts'
import { excerptOf } from './excerpt.ts'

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
const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

type ChessUpstreamFiles = Record<'glue' | 'wasm' | 'source' | 'license', { path: string, bytes: Buffer }>

// Reuses verified files. A mismatching download never replaces a good copy.
export async function fetchUpstream(directory = defaultUpstreamDir()): Promise<ChessUpstreamFiles> {
  await mkdir(directory, { recursive: true })
  const files = {} as ChessUpstreamFiles
  for (const [key, { name, url, sha256: expected }] of Object.entries(upstream) as [keyof ChessUpstreamFiles, (typeof upstream)[keyof typeof upstream]][]) {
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

const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const inlineScript = (code: string) => code.replaceAll('</script', '<\\/script').replaceAll('<!--', '<\\!--')

async function bundle(tendriller: string) {
  const helpers = resolve(tendriller, 'docs/tutorial/shared/helpers')
  const { build } = createRequire(resolve(tendriller, 'package.json'))('esbuild') as {
    build: (options: Record<string, unknown>) => Promise<{
      outputFiles: { text: string }[]
      metafile: { inputs: Record<string, unknown> }
    }>
  }
  const result = await build({
    absWorkingDir: repo, entryPoints: [join(here, 'chess-view.ts')], bundle: true, minify: true,
    format: 'iife', target: 'es2022', write: false, metafile: true, legalComments: 'none',
    // The game is shared as a chess format lens document; the lens and its
    // merge rules come from the Tendriller checkout the app is built for.
    alias: {
      'chronolog-format-lens': join(helpers, 'format-lens.ts'),
      'chronolog-chess-lens': join(helpers, 'chess-lens.ts'),
      // The Desktop's trust words and design system, so engine moves carry the same badges
      'chronolog-trust': join(helpers, 'trust.ts'),
      'chronolog-desktop-design': resolve(tendriller, 'docs/tutorial/templates/desktop/desktop-design.ts'),
    },
  })
  const packages = new Set(Object.keys(result.metafile.inputs).flatMap(name =>
    name.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/) ?? []))
  const outFile = result.outputFiles[0]
  if (!outFile) throw Error('Missing esbuild output')
  return { code: outFile.text, packages: [...packages].sort() }
}

async function notices(packages: string[], license: string) {
  const parts = [`Chess for Chronolog Desktop
The app (scripts/desktop-apps/chess*.ts in Chronolog OS) is MIT licensed; its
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

const sprite = (id: string, svg: string) => `<div id="${id}" aria-hidden="true" style="position:absolute;transform:scale(0)">` +
  svg.replace(/^<\?xml[^>]*\?>/, '') + '</div>'

export async function buildChess(tendriller: string, files: ChessUpstreamFiles) {
  const view = await bundle(tendriller)
  for (const name of ['node_modules/chess.js', 'node_modules/cm-chessboard'])
    if (!view.packages.includes(name)) throw Error('Missing bundled package ' + name)
  const board = join(repo, 'node_modules/cm-chessboard/assets')
  const [css, markersCss, promotionCss, pieces, markers] = await Promise.all([
    readFile(join(board, 'chessboard.css'), 'utf8'),
    readFile(join(board, 'extensions/markers/markers.css'), 'utf8'),
    readFile(join(board, 'extensions/promotion-dialog/promotion-dialog.css'), 'utf8'),
    readFile(join(board, 'pieces/standard.svg'), 'utf8'),
    readFile(join(board, 'extensions/markers/markers.svg'), 'utf8'),
  ])
  const design = excerptOf(await readFile(join(tendriller, 'docs/tutorial/templates/desktop/index.html'), 'utf8'), 'os-design')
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
<style>${design}\n${css}\n${markersCss}\n${promotionCss}\n${style}</style>
<script>(${installDesktopBridge})()</script>
<body>${sprite('cm-chessboard-sprite', pieces)}${sprite('cm-chessboard-markers', markers)}
<main>
  <section class="board-wrap" aria-label="Board"><div id="eval" class="eval" role="img" hidden></div><div id="board" aria-hidden="true"></div><p id="board-text" class="sr-only"></p></section>
  <aside>
    <header><h1>Chess</h1><output id="status" role="status"></output><p id="last-move" class="sr-only" role="status"></p></header>
    <div id="prompt" class="prompt"><strong></strong><span></span></div>
    <p id="seats" class="seats" hidden></p>
    <div class="actions">
      <button id="engine-move" class="primary" type="button">Engine move</button>
      <button id="flip" type="button" title="Turn the board in this window only">Flip</button>
      <select id="new-game" aria-label="New game"><option value="">New game…</option></select>
    </div>
    <ol id="moves" aria-label="Moves"></ol>
    <div id="proof" class="proof" hidden>
      <div class="proof-head"><b></b><span class="trust"></span></div>
      <p class="analysis"><span id="score"></span> · depth <span id="depth"></span><br>Best line: <span id="pv"></span></p>
      <span class="detail"></span>
      <div class="verify-row"></div>
    </div>
    <details class="game-options">
      <summary>Players, strength &amp; options</summary>
      <div class="options-body">
        <div class="players">
          <label><span class="dot white"></span>White <select id="white-player"><option value="human">Human</option><option value="engine">Stockfish</option></select></label>
          <label><span class="dot black"></span>Black <select id="black-player"><option value="human">Human</option><option value="engine">Stockfish</option></select></label>
          <label>Strength <select id="nodes"><option value="20000">Quick · 20,000 nodes</option><option value="100000">Standard · 100,000 nodes</option><option value="400000">Deep · 400,000 nodes</option></select></label>
        </div>
        <label class="move-entry">Type move <input id="move-entry" autocomplete="off" spellcheck="false" placeholder="e4, Nf3, O-O" aria-describedby="status"></label>
        <div class="options-footer">
          <button id="pgn" type="button">Save PGN</button>
        </div>
      </div>
    </details>
    <footer>
      <details class="licenses"><summary>Source and licenses</summary>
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

// The window's colours. Text on each surface keeps 4.5:1 in both themes (tests/desktop-chess.test.ts):
// --on-accent is the Desktop's own (white on its light accent, #071911 on its dark one), and the
// notice, ok and bad colours are lighter in the dark theme, where the light ones were 2.2 to 3.2:1.
export const style = `
:root{color-scheme:light;--bg:#f4f1ea;--panel:#fffdf8;--ink:#1f2a24;--muted:#5d6b62;--line:#d9d2c3;--accent:#2f6f4f;--on-accent:#fff;--notice:#b5562c;--ok:#18703f;--bad:#b3261e;--light:#eeeed2;--dark:#769656}
[data-desktop-theme=dark]{color-scheme:dark;--bg:#161b19;--panel:#1e2522;--ink:#e3ebe6;--muted:#9aaba2;--line:#34403b;--accent:#6cc296;--on-accent:#071911;--notice:#f2b866;--ok:#6cc296;--bad:#fb7185}
*{box-sizing:border-box}[hidden]{display:none!important}html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--ink);font:13.5px/1.45 system-ui,sans-serif;overflow:hidden}
main{display:grid;grid-template-columns:minmax(0,1fr) minmax(250px,300px);height:100dvh}
.board-wrap{display:grid;place-items:center;padding:12px;min-width:0;min-height:0}
#board{width:min(100%,calc(100dvh - 24px));aspect-ratio:1}
.cm-chessboard.chronolog .board .square.white{fill:var(--light)}.cm-chessboard.chronolog .board .square.black{fill:var(--dark)}
.cm-chessboard.chronolog .coordinates .coordinate{fill:#5b6b52;font-size:7px;font-weight:600}
.cm-chessboard.chronolog .coordinates .coordinate.black{fill:var(--light)}.cm-chessboard.chronolog .coordinates .coordinate.white{fill:var(--dark)}
.cm-chessboard .markers .marker.marker-square{fill:#f6e05e;opacity:.45}
.cm-chessboard .markers .marker.marker-circle-danger{stroke:#d33;stroke-width:3px;opacity:.8}
.thinking #board{filter:saturate(.85)}
aside{display:flex;flex-direction:column;gap:8px;padding:12px 12px 10px 4px;min-height:0;overflow-y:auto}
header{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}h1{font-size:16px;margin:0}
#status{color:var(--ink);font-weight:650;font-size:12.5px;background:var(--panel);border:1px solid var(--line);border-radius:999px;padding:2px 9px}
.move-entry{display:flex;align-items:center;gap:.5rem;font-weight:600;font-size:12.5px}.move-entry input{flex:1;min-width:0;font:inherit;padding:.28rem .5rem;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--ink)}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}#status.notice{color:var(--notice);border-color:#b5562c66}
.prompt{background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--accent);border-radius:8px;padding:6px 9px;display:grid;gap:2px;font-size:12.5px}
.prompt strong{font-size:13px}.prompt span{color:var(--muted)}
.players{display:grid;gap:6px;font-size:12.5px}.players label{display:flex;align-items:center;gap:7px}
.players select{margin-left:auto;min-width:10.5em;padding:3px 7px;font-size:12.5px}
.dot{width:10px;height:10px;border-radius:50%;border:1px solid #777;flex:none}.dot.white{background:#fff}.dot.black{background:#222}
.actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.actions select{flex:1;min-width:96px}
button,select{font:inherit;color:inherit;background:var(--panel);border:1px solid var(--line);border-radius:7px;padding:5px 9px;cursor:pointer}
button:hover:not(:disabled),select:hover{border-color:var(--accent)}button:disabled{opacity:.55;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent);font-weight:600}
#moves{flex:1;min-height:96px;overflow:auto;margin:0;padding:6px;list-style:none;background:var(--panel);border:1px solid var(--line);border-radius:8px;font:13px/1.7 ui-monospace,monospace}
#moves li{display:grid;grid-template-columns:3em 1fr 1fr}#moves .n{color:var(--muted)}
#moves .m{padding:0 4px;border-radius:4px}#moves .m.last{background:#f6e05e55;font-weight:700}
.sf{font:600 10px system-ui;margin-left:5px;padding:1px 4px;border-radius:4px;background:#8883;vertical-align:1px;cursor:help}
.sf.ok,.proof.ok b{color:var(--ok)}.sf.ok{background:#2f9e5c26}.sf.bad,.proof.bad b{color:var(--bad)}.sf.bad{background:#b3261e22}
.proof{display:grid;gap:3px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel);font-size:12px}
.proof .detail,#verify-progress{color:var(--muted)}.proof-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.analysis{margin:0;font-variant-numeric:tabular-nums}.analysis #pv{font-family:ui-monospace,monospace}#verify-progress{margin:0}
.verify-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.seats{margin:0;color:var(--muted);font-size:12px;display:grid;gap:4px}
.seats .seat{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 8px;border-radius:7px;background:var(--panel);border:1px solid var(--line)}.seats .seat[data-state=mine]{color:var(--ink);font-weight:600;border-color:color-mix(in srgb,var(--accent) 45%,var(--line))}.seats .seat[data-state=idle]{font-style:italic}
.game-options{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:6px 9px;font-size:12.5px}
.game-options summary{cursor:pointer;color:var(--muted);font-weight:600;user-select:none}
.game-options[open] summary{margin-bottom:8px;color:var(--ink)}
.options-body{display:grid;gap:8px}
.options-footer{display:flex;gap:6px;flex-wrap:wrap}
.board-wrap:has(.eval:not([hidden])){grid-template-columns:auto minmax(0,1fr);gap:8px}
.eval{--white:50%;width:10px;align-self:stretch;max-height:calc(100dvh - 24px);border-radius:4px;border:1px solid var(--line);
background:linear-gradient(to top,#f4f4f4 var(--white),#2b2b2b var(--white))}
footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;font-size:12px}
details.licenses summary{cursor:pointer;color:var(--muted)}
details.licenses[open]{position:fixed;inset:6% 5%;z-index:9;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px;overflow:auto;box-shadow:0 10px 40px #0005}
pre{white-space:pre-wrap;font-size:11.5px}
@media (max-width:640px){body{overflow:auto}main{grid-template-columns:1fr;height:auto}
#board{width:min(100%,92dvh)}aside{padding:4px 12px 12px;overflow:visible}#moves{max-height:30dvh}}
`

export async function writeChess(tendriller: string, files: ChessUpstreamFiles) {
  const { page, packages } = await buildChess(tendriller, files)
  // The page's external assets directory: build.ts pins what is there by sha256 (desktop-assets.ts)
  const destination = templateDirs(tendriller).external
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
  if (process.argv[2] !== 'fetch' || process.argv.length > 3) throw Error('Use fetch. Build with: npm run desktop-apps:build -- chess')
  for (const [key, { path, bytes }] of Object.entries(await fetchUpstream())) console.log(key, path, bytes.length)
}
