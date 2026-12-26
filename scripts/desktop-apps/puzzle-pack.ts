// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { installDesktopBridge } from './bridge.ts'
import { fixPuzzleMenu } from './puzzle-menu.ts'
import { installPuzzleTheme } from './puzzle-theme.ts'

const policy = "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' data:; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'"
const head = `<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">` +
  `<script>(${installDesktopBridge})();(${installPuzzleTheme})()</script>`

const styles = `<style>
  html,body { margin:0; background:#f7f3e8; color:#152f26; font:14px/1.45 system-ui,sans-serif; }
  body { padding:10px 12px 20px; text-align:center; }
  h1,hr,.game-nav,main>p:has(#permalink-desc) { display:none; }
  #gamemenu { margin:4px auto 12px; max-width:100%; }
  #resizable { max-width:100%; }
  #statusbar { font:600 13px ui-monospace,monospace; color:#175640; }
  #puzzlecanvas { border-radius:8px; touch-action:none; }
  details { margin:1rem auto; max-width:38rem; text-align:left; }
  summary { cursor:pointer; }
  pre { font-size:12px; overflow-wrap:anywhere; white-space:pre-wrap; }
</style>`

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }
const unescapeHtml = (text: string) => text.replace(/&(amp|lt|gt|quot|#39);/g, (match, name: string) => entities[name] ?? match)
const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

function replaceOnce(text: string, marker: string, replacement: string, id: string) {
  const first = text.indexOf(marker)
  if (first < 0 || text.indexOf(marker, first + marker.length) >= 0) {
    throw new Error(`Unexpected ${id} puzzle template marker ${marker}`)
  }
  return text.slice(0, first) + replacement + text.slice(first + marker.length)
}

// The bundles go to the page's external assets directory (`destination`); the catalog the page
// imports goes beside the page's modules (`pageDirectory`: its sibling desktop/ by default).
export async function bundlePuzzles(directory: string, destination: string, pageDirectory = join(destination, '../desktop')) {
  const [index, manual, notices] = await Promise.all([
    readFile(join(directory, 'index.html'), 'utf8'),
    readFile(join(directory, 'manual.html'), 'utf8'),
    readFile(join(directory, 'licenses.txt'), 'utf8'),
  ])
  const games = [...index.matchAll(/<a href="play\/([a-z]+)\.html"><strong>([^<]+)<\/strong><span>([^<]+)<\/span>/g)]
    .map(([, slug = '', title = '', goal = '']) => ({ slug, id: `puzzle-${slug}`, title: unescapeHtml(title),
      description: unescapeHtml(goal), file: `puzzle-${slug}.json` }))
  if (games.length !== 40 || new Set(games.map(game => game.id)).size !== 40) {
    throw new Error('Expected 40 distinct upstream puzzle games')
  }
  const chapters = new Map([...manual.matchAll(/<section><h2 id="([a-z-]+)">[^<]+<\/h2>(<pre>[\s\S]*?<\/pre>)<\/section>/g)]
    .map(([, slug = '', pre = '']) => [slug, pre] as const))
  const common = chapters.get('common-features')
  if (!common) throw new Error('Missing the common puzzle instructions')
  const escapedNotices = notices.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

  const packed = await Promise.all(games.map(async ({ slug, title, file }) => {
    const [html, script] = await Promise.all([
      readFile(join(directory, 'play', `${slug}.html`), 'utf8'),
      readFile(join(directory, 'play', `${slug}.js`)),
    ])
    const chapter = chapters.get(slug)
    if (!chapter || !html.includes(`>${escapeHtml(title)}</h1>`) || !script.includes('chronolog-puzzle-v1:')) {
      throw new Error(`Missing the ${title} puzzle engine, checkpoint adapter or instructions`)
    }
    // The menu bar becomes a valid list (puzzle-menu.ts); the page and its script change together
    const menu = fixPuzzleMenu(html, script, slug)
    let page = replaceOnce(menu.html, '<head>', head, slug)
    page = replaceOnce(page, `src="${slug}.js"`,
      `src="data:text/javascript;charset=utf-8;base64,${menu.script.toString('base64')}"`, slug)
    page = replaceOnce(page, '<link rel="stylesheet" href="../puzzles.css">', styles, slug)
    page = replaceOnce(page, '<nav class="game-nav" aria-label="Collection"><a href="../index.html">← All puzzles</a></nav>',
      '<nav class="game-nav"></nav>', slug)
    page = replaceOnce(page, `<p align="center">\n<a href="../manual.html#${slug}">Full instructions</a>`,
      `<details><summary>Full instructions</summary>${chapter}</details>\n` +
      `<details><summary>Controls and common features</summary>${common}</details>\n` +
      `<details><summary>Source and licenses</summary><pre>${escapedNotices}</pre></details>`, slug)

    const digest = createHash('sha256').update(page).digest('hex')
    const data = gzipSync(page, { level: 9 }).toString('base64')
    return { file, content: JSON.stringify({ digest, data }) + '\n' }
  }))

  const entries = games.map(({ id, title, description, file }) => ({ id, title, description, file }))
  const catalog = '// SPDX-License-Identifier: MIT\n// Generated by scripts/desktop-apps/puzzle-pack.ts.\n' +
    `export const puzzles = ${JSON.stringify(entries, null, 2)}\n`
  await mkdir(destination, { recursive: true })
  const stage = await mkdtemp(join(destination, '.puzzle-bundles-'))
  try {
    for (const { file, content } of packed) await writeFile(join(stage, file), content)
    for (const { file } of packed) await rename(join(stage, file), join(destination, file))
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
  await writeFile(join(pageDirectory, 'puzzle-catalog.mjs'), catalog)
  return entries
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [source = fileURLToPath(new URL('../../artifacts/desktop/puzzles', import.meta.url)),
    // The page's external assets directory: Tendriller's build pins what is there by sha256
    output = fileURLToPath(new URL('../../../tendriller/docs/tutorial/templates/desktop-assets', import.meta.url))] = process.argv.slice(2)
  const apps = await bundlePuzzles(source, output)
  console.log(`Packed ${apps.length} puzzles`)
}
