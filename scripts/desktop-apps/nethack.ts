// SPDX-License-Identifier: MIT
import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { adaptNethackCheckpoints } from './nethack-checkpoint.ts'
import { ownedTempDir } from '../owned-temp-dir.ts'

const execFile = promisify(execFileCallback)
const frontend = 'ce394bbc4686d07db14fdacc6f14ab559e85acb4'
const engine = '400c458feef0c095451c8e7e7222eb4385bafced'
const frontendUrl = `https://codeload.github.com/guillaumebrunerie/nethackweb/tar.gz/${frontend}`
const engineUrl = `https://codeload.github.com/NetHack/NetHack/tar.gz/${engine}`
const luaUrl = 'https://www.lua.org/ftp/lua-5.4.8.tar.gz'

async function download(dir: string, name: string, url: string, expected: string) {
  const path = join(dir, name)
  if (process.env.DESKTOP_SOURCE_CACHE) await cp(join(process.env.DESKTOP_SOURCE_CACHE,name), path)
  else await execFile('curl', ['--fail', '--location', '--retry', '3', '--max-time', '90', '--silent', '--show-error', '--output', path, url])
  const actual = createHash('sha256').update(await readFile(path)).digest('hex')
  if (actual !== expected) {
    throw new Error(`${name} SHA-256 mismatch: expected ${expected}, got ${actual}`)
  }
  return path
}

export async function build(out: string) {
  const work = ownedTempDir('chronolog-desktop-nethack-')
  try {
    const frontendArchive = await download(work, 'nethackweb.tar.gz', frontendUrl, 'b6b7bd1fa6a7183bd72e862fde1ae821dd72d94b18e57c78b2a891bcb5cc618b')
    const engineArchive = await download(work, 'nethack-source.tar.gz', engineUrl, '3c59f27de318c50196c5a341f3b1485b7a10ac24022934e09865ea74f70fd288')
    const luaArchive = await download(work, 'lua-5.4.8.tar.gz', luaUrl, '4f18ddae154e793e46eeab727c59ef1c0c0c2b744e7b94219710d76f530629ae')
    const project = join(work, 'project')
    await mkdir(project)
    await execFile('tar', ['-xzf', frontendArchive, '--strip-components=1', '-C', project])
    await adaptNethackCheckpoints(project)

    // Keep asset URLs within the Desktop app and leave service-worker scope to
    // the Desktop. Use a fixed upstream build month for repeatable output.
    await writeFile(join(project, 'vite.desktop.config.mjs'), `
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
export default defineConfig({
  base: './',
  define: { __BUILD_MONTH__: JSON.stringify('June 2026') },
  plugins: [react()],
})
`)
    const manifestPath = join(project, 'public', 'manifest.webmanifest')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    manifest.start_url = './index.html'
    manifest.icons[0].src = './favicon.webp'
    await writeFile(manifestPath, JSON.stringify(manifest) + '\n')

    const htmlPath = join(project, 'index.html')
    const html = await readFile(htmlPath, 'utf8')
    await writeFile(htmlPath, html.replace('<title>NethackJS</title>', '<title>NetHack</title>'))
    const footerPath = join(project, 'src', 'Footer.tsx')
    const footer = await readFile(footerPath, 'utf8')
    await writeFile(footerPath, footer.replace('</div>', '<br />\n\t\t\t<a href="./licenses/index.html" target="_blank" rel="noopener">Licenses and source</a>\n\t\t</div>'))

    await execFile('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], { cwd: project })
    await execFile(process.execPath, ['node_modules/typescript/bin/tsc', '-b'], { cwd: project })
    await execFile(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--config', 'vite.desktop.config.mjs'], { cwd: project })

    const dist = join(project, 'dist')
    const licenses = join(dist, 'licenses')
    await mkdir(licenses)
    await cp(join(project, 'LICENSE.md'), join(licenses, 'NetHackWeb.txt'))
    await cp(join(project, 'build', 'LICENSE.NGPL'), join(licenses, 'NetHack.txt'))
    await cp(join(project, 'build', 'build-info.txt'), join(licenses, 'build-info.txt'))
    await cp(engineArchive, join(licenses, 'nethack-source.tar.gz'))
    await cp(luaArchive, join(licenses, 'lua-5.4.8.tar.gz'))
    for (const [file, dependency] of Object.entries({
      'DejaVu-Mono.txt': '@fontsource/dejavu-mono/LICENSE',
      'Immer.txt': 'immer/LICENSE',
      'React.txt': 'react/LICENSE',
      'React-DOM.txt': 'react-dom/LICENSE',
      'Scheduler.txt': 'scheduler/LICENSE',
      'Vite.txt': 'vite/LICENSE.md',
    })) {
      await cp(join(project, 'node_modules', dependency), join(licenses, file))
    }
    await writeFile(join(licenses, 'index.html'), `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NetHack licenses and source</title>
<h1>NetHack licenses and source</h1>
<ul>
  <li><a href="NetHack.txt">NetHack General Public License</a></li>
  <li><a href="nethack-source.tar.gz">NetHack engine source</a> (<a href="build-info.txt">Wasm build revision</a>)</li>
  <li><a href="lua-5.4.8.tar.gz">Lua 5.4.8 source and license</a></li>
  <li><a href="NetHackWeb.txt">NetHackWeb license</a> and <a href="${frontendUrl}">frontend source</a></li>
  <li><a href="DejaVu-Mono.txt">DejaVu Mono</a></li>
  <li><a href="Immer.txt">Immer</a></li>
  <li><a href="React.txt">React</a>, <a href="React-DOM.txt">React DOM</a>, and <a href="Scheduler.txt">Scheduler</a></li>
  <li><a href="Vite.txt">Vite</a></li>
</ul>
</html>
`)
    const destination = join(out, 'nethack')
    await rm(destination, { recursive: true, force: true })
    await cp(dist, destination, { recursive: true })
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
