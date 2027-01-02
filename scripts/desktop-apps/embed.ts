// SPDX-License-Identifier: MIT
// Pack one of the pinned, self-contained upstream Wasm builds for the public
// starter. It runs in an opaque sandbox with no access to the page's storage.
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { fixPuzzleMenu } from './puzzle-menu.ts'
import { installPuzzleTheme } from './puzzle-theme.ts'
import { installDesktopBridge } from './bridge.ts'

export async function embed(directory: string, destination: string) {
  const script = await readFile(join(directory, 'play/fifteen.js'))
  if (!script.includes('chronologDesktop')) throw Error('Rebuild puzzles with checkpoint support first.')
  // A consistent opening gives the demo a repeatable first move (9 slides left).
  const argument = 'decodeURIComponent(location.hash)'
  const start = script.indexOf(argument)
  if (start < 0) throw Error('Missing puzzle launch argument.')
  const demo = Buffer.concat([script.subarray(0,start),
    Buffer.from('"#4x4:8,11,3,6,14,13,4,2,0,9,12,10,5,1,7,15"'),
    script.subarray(start + argument.length)])
  const notices = await readFile(join(directory, 'licenses.txt'), 'utf8')
  const escape = (s: string) => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  // The menu bar becomes a valid list (puzzle-menu.ts); the page and its script change together
  const menu = fixPuzzleMenu(await readFile(join(directory, 'play/fifteen.html'), 'utf8'), demo, 'fifteen')
  const page = menu.html
    .replace('<head>', () => `<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' data:; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'"><script>(${installDesktopBridge})();(${installPuzzleTheme})()</script>`)
    .replace('src="fifteen.js"', () => 'src="data:text/javascript;charset=utf-8;base64,' + menu.script.toString('base64') + '"')
    .replace('<link rel="stylesheet" href="../puzzles.css">', `<style>
      html,body{margin:0;background:#f7f3e8;color:#152f26;font:14px/1.45 system-ui,sans-serif}
      body{padding:10px 12px 20px;text-align:center}h1,hr,.game-nav{display:none}
      main>p:has(#permalink-desc){display:none}
      .tip{margin:18px auto;max-width:29rem;border-radius:10px;padding:10px 12px;background:#dceddf;color:#164833}
      .tip strong{display:block;font-size:15px;margin-bottom:3px}
      main{margin:0 auto}#gamemenu{margin:4px auto 12px;max-width:100%}
      #statusbar{font:600 13px ui-monospace,monospace;color:#175640}
      details{text-align:left;max-width:35rem;margin:1rem auto}summary{cursor:pointer}
      pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}
      a{color:#165c43}#puzzlecanvas{border-radius:8px;touch-action:none}
    </style>`)
    .replace(/<p>\s*Slide the tiles[\s\S]*?towards the hole\./, `
      <div class="tip"><strong>One board, two futures</strong>
        Choose an earlier move in History, then <b>Fork</b> in the title bar.<br>
        Try a different tile in the copy. Both boards stay playable.</div>
      <p>Arrange tiles 1 to 15 in order with the space at bottom right.</p>`)
    .replace(/<nav class="game-nav".*?<\/nav>/, '<nav class="game-nav"></nav>')
    .replace(/<a href="\.\.\/manual.html#fifteen">Full instructions<\/a>/, () =>
      '<details><summary>About Fifteen · source and licenses</summary><pre>' + escape(notices) + '</pre></details>')
  if (!page.includes('src="data:text/javascript') || !page.includes('<details><summary>About Fifteen'))
    throw Error('Unexpected upstream game template.')
  const digest = createHash('sha256').update(page).digest('hex')
  const data = gzipSync(page, {level: 9}).toString('base64')
  await writeFile(join(destination, 'fifteen.json'), JSON.stringify({digest, data}) + '\n')
}
