// SPDX-License-Identifier: MIT
import { embedPuzzleExecutable, patchPuzzleFrontend } from './puzzle-frontend.ts'
import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)
// chiark only keeps the newest daily snapshot and deletes older puzzles-*.tar.gz URLs (404).
// Pin the exact upstream release tarball mirrored permanently by SHA-256 on tarballs.nixos.org
// (from nixos-26.11 sgt-puzzles), with Gentoo's distfiles mirror of the same bytes as fallback.
const version = '20260923.616da16'
const archiveDigest = 'cc419c8060b4e22be398aa03e30651fbce146eee510645c303fb6f5f1b77b78e'
const upstreamPage = 'https://www.chiark.greenend.org.uk/~sgtatham/puzzles/'
const archiveUrls = [
  `https://tarballs.nixos.org/sha256/${archiveDigest}`,
  'https://distfiles.gentoo.org/distfiles/87/sgt-puzzles-20260923.tar.gz',
] as const
const archiveUrl = archiveUrls[0]
export const emscripten = '4.0.20 (6913738ec5371a88c4af5a80db0ab42bad3de681)'
const collection = 'Simon Tatham’s Portable Puzzle Collection'

interface PuzzleGameMeta {
  id: string
  name: string
  goal: string
}

function escapeHtml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function document(title: string, content: string) {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="puzzles.css">
<body class="collection">
${content}
</body>
</html>
`
}

function library(games: PuzzleGameMeta[]) {
  return document(collection, `<header class="collection-header">
  <h1>${collection}</h1>
  <nav aria-label="Collection"><a href="manual.html">Instructions</a><a href="licenses.txt">Licenses</a></nav>
</header>
<main>
  <ul class="puzzle-list">
${games.map(({ id, name, goal }) => `    <li><a href="play/${id}.html"><strong>${escapeHtml(name)}</strong><span>${escapeHtml(goal)}</span></a></li>`).join('\n')}
  </ul>
</main>`)
}

function manualPage(manual: string, games: PuzzleGameMeta[]) {
  const idsByTitle = new Map(games.map(game => [game.name, game.id]))
  const chapters = [...manual.matchAll(/^((?:Chapter \d+|Appendix [A-Z]): (.*))\n-+\n/gm)]
  const rendered = chapters.map((chapter, index) => {
    const [label, heading = '', name = ''] = chapter
    const id = idsByTitle.get(name) ?? name.toLowerCase().replace(/[^a-z]+/g, '-')
    const body = manual.slice(chapter.index + label.length, chapters[index + 1]?.index)
    const paragraphs = body.trimEnd().replace(/^ {7}/gm, '').trimStart()
    return `  <section><h2 id="${id}">${escapeHtml(heading)}</h2><pre>${escapeHtml(paragraphs)}</pre></section>`
  })
  return document(`Instructions · ${collection}`, `<header class="collection-header">
  <h1>Instructions</h1>
  <nav aria-label="Collection"><a href="index.html">All puzzles</a><a href="licenses.txt">Licenses</a></nav>
</header>
<main class="manual">
  <p>${collection}</p>
${rendered.join('\n')}
</main>`)
}

const styles = `
.collection { background: #f5f4ee; color: #172f2b; font: 16px/1.5 system-ui, sans-serif; margin: 0; }
.collection-header, .collection main { max-width: 70rem; margin-inline: auto; padding: 1.25rem clamp(1rem, 3vw, 2rem); }
.collection-header { display: flex; align-items: baseline; justify-content: space-between; gap: .75rem 1.75rem; flex-wrap: wrap; border-bottom: 1px solid #d4dfd6; }
.collection-header h1 { font-size: clamp(1.45rem, 3vw, 2.25rem); line-height: 1.15; margin: 0; }
.collection-header nav { display: flex; gap: 1rem; }
.collection-header a, .game-nav a { color: #245b4e; }
.puzzle-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: .65rem; padding: 0; margin: 0; list-style: none; }
.puzzle-list a { display: block; box-sizing: border-box; height: 100%; padding: .8rem 1rem; border: 1px solid #d4dfd6; border-radius: .45rem; color: inherit; background: #fffefa; text-decoration: none; }
.puzzle-list a:hover, .puzzle-list a:focus-visible { background: #e7f2e9; border-color: #568372; }
.puzzle-list strong, .puzzle-list span { display: block; }
.puzzle-list span { margin-top: .2rem; color: #3e554e; font-size: .85rem; }
.manual { max-width: 52rem !important; }
.manual pre { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
.manual section { padding-block: .5rem; border-top: 1px solid #d4dfd6; }
.game-nav { font: 14px/1.5 system-ui, sans-serif; margin: .75rem 0; }
`

async function sourceArchive(work: string) {
  const archive = join(work, 'puzzles.tar.gz')
  const cached = process.env.CHRONOLOG_PUZZLES_ARCHIVE
  if (cached) {
    await copyFile(cached, archive)
  } else {
    const errors: string[] = []
    let downloaded = false
    for (const url of archiveUrls) {
      try {
        await execFile('curl', ['--fail', '--location', '--retry', '3', '--max-time', '90', '--silent', '--show-error', '--output', archive, url])
        downloaded = true
        break
      } catch (error) {
        errors.push(`${url}: ${(error as Error).message}`)
      }
    }
    if (!downloaded) {
      throw new Error(`Failed to download puzzles ${version} archive:\n  ${errors.join('\n  ')}`)
    }
  }
  const actual = createHash('sha256').update(await readFile(archive)).digest('hex')
  if (actual !== archiveDigest) {
    throw new Error(`Puzzles archive SHA-256 mismatch: expected ${archiveDigest}, got ${actual}`)
  }
  return archive
}

async function writeLicenses(output: string, source: string) {
  const { stdout } = await execFile('em-config', ['EMSCRIPTEN_ROOT'])
  const sdk = stdout.trim()
  const notices: [string, string][] = [
    ['Simon Tatham’s Portable Puzzle Collection', join(source, 'LICENCE')],
    ['Emscripten', join(sdk, 'LICENSE')],
    ['Emscripten authors', join(sdk, 'AUTHORS')],
    ['musl libc', join(sdk, 'system/lib/libc/musl/COPYRIGHT')],
    ['LLVM compiler-rt', join(sdk, 'system/lib/compiler-rt/LICENSE.TXT')],
  ]
  const licenseTexts = await Promise.all(notices.map(async ([name, path]) => `${name}\n\n${await readFile(path, 'utf8')}`))
  await writeFile(join(output, 'licenses.txt'), `Puzzles ${version}\nUpstream: ${upstreamPage} (puzzles-${version}.tar.gz)\nSource: ${archiveUrl}\nSource SHA-256: ${archiveDigest}\nEmscripten ${emscripten}\n\n${licenseTexts.join('\n----------------------------------------\n\n')}`)
}

export async function build(out: string) {
  const destination = resolve(out)
  await mkdir(destination, { recursive: true })
  const work = await mkdtemp(join(destination, '.build-puzzles-'))
  try {
    const archive = await sourceArchive(work)
    const { stdout } = await execFile('emcc', ['--version'])
    if (!(stdout.split('\n')[0] ?? '').endsWith(emscripten)) {
      throw new Error(`Puzzles require Emscripten ${emscripten}, found ${stdout.split('\n')[0] ?? ''}`)
    }
    const source = join(work, 'source')
    const compiled = join(work, 'compiled')
    const output = join(work, 'public')
    const play = join(output, 'play')
    await mkdir(source)
    await execFile('tar', ['-xzf', archive, '--strip-components=1', '-C', source])
    await patchPuzzleFrontend(source)

    const entries = await readFile(join(source, 'CMakeLists.txt'), 'utf8')
    const games = [...entries.matchAll(/^puzzle\(([a-z]+)\n[\s\S]*?^  DISPLAYNAME "([^"]+)"[\s\S]*?^  OBJECTIVE "([^"]+)"\)/gm)]
      .map(([, id = '', name = '', goal = '']) => ({ id, name, goal: goal.replace(/\\?\n\s*/g, ' ').replace(/ {2,}/g, ' ') }))
    if (games.length !== 40 || new Set(games.map(game => game.id)).size !== 40) {
      throw new Error(`Expected 40 distinct upstream puzzles, found ${games.length}`)
    }
    const ids = games.map(game => game.id)

    // The pinned linker emits separate Wasm so checkpoint exports can be added before embedding.
    await execFile('emcmake', ['cmake', '-S', source, '-B', compiled, '-G', 'Ninja',
      '-DCMAKE_BUILD_TYPE=Release', '-DMIN_CHROME_VERSION=90', '-DMIN_FIREFOX_VERSION=90',
      '-DMIN_SAFARI_VERSION=150000'])
    await execFile('cmake', ['--build', compiled, '--parallel', String(Math.min(8, availableParallelism())), '--target', ...ids])

    await mkdir(play, { recursive: true })
    await writeFile(join(work, 'footer.html'), '')
    await execFile('perl', [join(source, 'html/jspage.pl'), join(work, 'footer.html'),
      ...ids.map(id => join(source, 'html', `${id}.html`))], { cwd: play })

    for (const id of ids) {
      const path = join(play, `${id}.html`)
      const page = await readFile(path, 'utf8')
      await writeFile(path, page
        .replace('<html>', '<html lang="en">')
        .replace('charset=ASCII', 'charset=UTF-8')
        .replace('</head>', '<meta name="viewport" content="width=device-width, initial-scale=1">\n<link rel="stylesheet" href="../puzzles.css">\n</head>')
        .replace('<body>', '<body>\n<nav class="game-nav" aria-label="Collection"><a href="../index.html">← All puzzles</a></nav>')
        .replace('<h2 align=center>from Simon Tatham\'s Portable Puzzle Collection</h2>\n', '')
        .replace(/\.\.\/doc\/[a-z]+\.html#([a-z]+)/, '../manual.html#$1')
        .replace(/\|\n<a href="\.\.\/">Back to main puzzles page<\/a>/, '')
        .replace(/(<code>[a-z]+\.js<\/code>) and\n<code>[a-z]+\.wasm<\/code>/, '$1'))
      const [js, wasm] = await Promise.all([
        readFile(join(compiled, `${id}.js`), 'utf8'),
        readFile(join(compiled, `${id}.wasm`)),
      ])
      await writeFile(join(play, `${id}.js`), embedPuzzleExecutable(js, wasm))
    }

    const manual = await readFile(join(source, 'puzzles.txt'), 'utf8')
    await Promise.all([
      writeFile(join(output, 'index.html'), library(games)),
      writeFile(join(output, 'manual.html'), manualPage(manual, games)),
      writeFile(join(output, 'puzzles.css'), styles),
      writeLicenses(output, source),
    ])
    await rename(output, join(destination, 'puzzles'))
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
