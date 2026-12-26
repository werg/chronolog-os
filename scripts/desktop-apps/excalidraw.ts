// SPDX-License-Identifier: MIT
// Build Excalidraw as one offline Desktop document:
//   npm run desktop-apps:build -- excalidraw
// Installs the locked inputs in artifacts/desktop, bundles React, Excalidraw,
// its fonts and the format lens with esbuild, and writes excalidraw.json (plus
// excalidraw-N.json parts when large) into the template's external assets directory.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { installDesktopBridge } from './bridge.ts'
import { templateDirs } from './layout.ts'

const here = import.meta.dirname
const inputs = join(here, 'excalidraw')
const policy = "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' data:; style-src 'unsafe-inline' data:; " +
  "img-src data: blob:; font-src data:; connect-src data: blob:; worker-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'"
export const partSize = 3 * 1024 * 1024
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

// Excalidraw names each font file as "./fonts/<Family>/<file>.woff2" and uses
// a data: URI as is. Xiaolai (CJK, 13 MB) is left out: an empty data URI fails
// at once and the browser falls back to a system font, with no request.
export function inlineFonts(js: string, read: (path: string) => Uint8Array | null | undefined) {
  const used = new Set<string>()
  const out = js.replace(/(["'`])\.\/fonts\/([A-Za-z]+)\/([\w.-]+\.woff2)\1/g, (_match, quote: string, family: string, file: string) => {
    used.add(family)
    if (family === 'Xiaolai') return quote + 'data:font/woff2;base64,' + quote
    const bytes = read(family + '/' + file)
    if (!bytes?.length) throw Error('Missing Excalidraw font ' + family + '/' + file)
    return quote + 'data:font/woff2;base64,' + Buffer.from(bytes).toString('base64') + quote
  })
  return { js: out, families: [...used].sort() }
}

const mit = (holder: string) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`
const isc = (holder: string) => `ISC License

Copyright (c) ${holder}

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
`

interface PackageManifest {
  name: string
  version: string
  author?: string | { name?: string }
  license?: string
  licenses?: { type?: string }[]
}
interface FontsTracker {
  families: Set<string>
  read: (file: string) => Uint8Array
}

// The license shipped for one bundled package: its own license file, or the
// standard MIT/ISC text with its declared author. Anything else stops the build.
export function packageNotice(manifest: PackageManifest, files: { name: string, text: string }[]) {
  const name = manifest.name + ' ' + manifest.version
  const file = files.find(entry => /^(licen[sc]e|copying)(\.|$)/i.test(entry.name))
  if (file) return name + '\n' + file.text.trim() + '\n'
  const author = typeof manifest.author === 'string' ? manifest.author : manifest.author?.name
  const holder = name.startsWith('@excalidraw/') ? '2020 Excalidraw' : author || 'the ' + manifest.name + ' authors'
  const lic = manifest.license ?? (Array.isArray(manifest.licenses) ? manifest.licenses[0]?.type : undefined)
  if (lic === 'MIT') return name + '\n' + mit(holder)
  if (lic === 'ISC') return name + '\n' + isc(holder)
  if (lic === 'CC0-1.0') return name + '\nCC0 1.0 Universal public domain dedication by ' + holder + '.\n'
  throw Error('No license text for ' + name + ' (' + lic + ')')
}

export function fontNotice(families: string[], ofl: string) {
  const known: Record<string, string | null> = {
    Assistant: 'Assistant, The Assistant Project Authors (SIL OFL 1.1)',
    Cascadia: 'Cascadia Code, Microsoft Corporation (SIL OFL 1.1)',
    ComicShanns: 'Comic Shanns, Shannon Miwa (MIT)',
    Excalifont: 'Excalifont, Excalidraw (SIL OFL 1.1)',
    Liberation: 'Liberation Sans, Red Hat, Inc. (SIL OFL 1.1)',
    Lilita: 'Lilita One, Juan Montoreano (SIL OFL 1.1)',
    Nunito: 'Nunito, The Nunito Project Authors (SIL OFL 1.1)',
    Virgil: 'Virgil, Ellinor Rapp (SIL OFL 1.1)',
    Xiaolai: null,
  }
  const lines = families.map(family => {
    if (!Object.hasOwn(known, family)) throw Error('Unreviewed Excalidraw font ' + family)
    return known[family]
  }).filter((line): line is string => Boolean(line))
  return 'Fonts embedded from @excalidraw/excalidraw (Xiaolai, the CJK fallback, is not included):\n' +
    lines.map(line => '- ' + line).join('\n') + '\n\n' + ofl.trim() + '\n'
}

export function excalidrawPage({ script, css, notices }: { script: string, css: string, notices: string }) {
  if (/["'`]\.\/fonts\//.test(script)) throw Error('A font still points to a network path.')
  const style = css.replace(/<\/style/gi, '<\\/style')
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Excalidraw</title>
<script>(${installDesktopBridge})()</script>
<style>html,body,#root{margin:0;height:100%;overflow:hidden}
.library-menu-browse-button,.library-menu-control-buttons a,.dropdown-menu-item[href],.sidebar-trigger.default-sidebar-trigger,.excalidraw .HelpDialog__btn{display:none!important}</style>
<style>${style}</style>
<script type="text/plain" id="notices">${escape(notices)}</script>
<script>globalThis.chronologExcalidrawNotices=document.getElementById('notices').textContent</script>
</head><body><div id="root"></div>
<script src="data:text/javascript;base64,${Buffer.from(script).toString('base64')}"></script>
</body></html>`
}

// The Desktop loader checks the SHA-256 of the decompressed page.
export function packDocument(page: string, split = partSize) {
  const digest = createHash('sha256').update(page).digest('hex')
  const data = gzipSync(page, { level: 9 }).toString('base64')
  if (data.length <= split) return { manifest: { digest, data }, parts: [] }
  const parts: string[] = []
  for (let i = 0; i < data.length; i += split) parts.push(data.slice(i, i + split))
  return { manifest: { digest, parts: parts.length }, parts }
}

interface EsbuildPluginBuild {
  onResolve: (opts: { filter: RegExp }, cb: (args: { path: string, importer: string }) => unknown) => void
  onLoad: (opts: { filter: RegExp, namespace?: string }, cb: (args: { path: string }) => unknown) => void
}
function offline(fonts: FontsTracker) {
  return {
    name: 'chronolog-offline',
    setup(build: EsbuildPluginBuild) {
      // Mermaid import is the only part that needs a large parser; leave it out.
      build.onResolve({ filter: /^@excalidraw\/mermaid-to-excalidraw$/ }, () => ({ path: 'mermaid', namespace: 'offline' }))
      build.onLoad({ filter: /.*/, namespace: 'offline' }, ({ path }) => ({
        contents: path === 'mermaid'
          ? "export async function parseMermaidToExcalidraw(){throw new Error('Mermaid import is not part of this offline build.')}"
          : 'export default {}',
        loader: 'js',
      }))
      // English only: the other translations load on demand from separate files.
      build.onResolve({ filter: /\/locales\/[\w-]+\.js$/ }, ({ path, importer }) =>
        importer.includes('@excalidraw') && !/\/(en|percentages)-[\w]+\.js$/.test(path)
          ? { path: basename(path), namespace: 'offline' } : undefined)
      build.onLoad({ filter: /@excalidraw[\\/]excalidraw[\\/]dist[\\/]prod[\\/].*\.js$/ }, async ({ path }) => {
        const { js, families } = inlineFonts(await readFile(path, 'utf8'), file => fonts.read(file))
        for (const family of families) fonts.families.add(family)
        return { contents: js, loader: 'js', resolveDir: dirname(path) }
      })
    },
  }
}

async function notices(staging: string, inputsUsed: string[], fonts: FontsTracker) {
  const modules = join(staging, 'node_modules')
  const packages = new Set<string>()
  for (const input of inputsUsed) {
    const match = input.replaceAll('\\', '/').match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//)
    if (match?.[1]) packages.add(match[1])
  }
  const sections = ['Excalidraw for Chronolog Desktop',
    'Source: https://github.com/excalidraw/excalidraw (npm @excalidraw/excalidraw 0.18.1)',
    'Chronolog changes: offline build, English only, no Mermaid import, no collaboration, AI, embeds or library downloads.',
    'The Excalidraw package also bundles fonteditor-core (MIT), HarfBuzz (Old MIT) and woff2 (MIT) for font subsetting.', '']
  for (const name of [...packages].sort()) {
    const directory = join(modules, name)
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
    const files: { name: string; text: string; }[] = []
    for (const entry of await readdir(directory)) {
      if (/^(licen[sc]e|copying)(\.|$)/i.test(entry)) files.push({ name: entry, text: await readFile(join(directory, entry), 'utf8') })
    }
    sections.push(packageNotice(manifest, files))
  }
  sections.push(fontNotice([...fonts.families].sort(), await readFile(join(inputs, 'OFL-1.1.txt'), 'utf8')))
  return { text: sections.join('\n'), packages: packages.size }
}

// The bundle goes to the page's external assets directory (templateDirs): Tendriller's build pins what
// is there by sha256, and a bundle written beside the page's modules is never loaded.
export async function buildExcalidraw(tendriller: string, artifacts = resolve(here, '../../artifacts/desktop'),
  destination = templateDirs(tendriller).external) {
  const helpers = join(tendriller, 'docs/tutorial/shared/helpers')
  await mkdir(artifacts, { recursive: true })
  const staging = await mkdtemp(join(artifacts, '.excalidraw-'))
  try {
    for (const file of ['package.json', 'package-lock.json']) await copyFile(join(inputs, file), join(staging, file))
    // The lockfile pins every package by integrity hash.
    await promisify(execFile)('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'],
      { cwd: staging, maxBuffer: 16 * 1024 * 1024 })
    const fontsDir = join(staging, 'node_modules/@excalidraw/excalidraw/dist/prod/fonts')
    const fonts: FontsTracker = { families: new Set<string>(), read: (file: string) => readFileSync(join(fontsDir, file)) }
    const { build } = createRequire(join(staging, 'package.json'))('esbuild') as {
      build: (options: Record<string, unknown>) => Promise<{
        outputFiles: { path: string, text: string }[]
        metafile: { inputs: Record<string, unknown> }
      }>
    }
    const result = await build({
      entryPoints: [join(here, 'excalidraw-view.ts')],
      absWorkingDir: staging, nodePaths: [join(staging, 'node_modules')],
      bundle: true, minify: true, write: false, metafile: true, outdir: join(staging, 'out'),
      format: 'iife', platform: 'browser', target: 'es2022', conditions: ['production'], legalComments: 'none',
      define: { 'process.env.NODE_ENV': '"production"', 'import.meta.url': 'undefined' },
      loader: { '.woff2': 'dataurl', '.png': 'dataurl', '.svg': 'dataurl' },
      alias: {
        'chronolog-format-lens': join(helpers, 'format-lens.mjs'),
        'chronolog-excalidraw-lens': join(helpers, 'excalidraw-lens.mjs'),
      },
      plugins: [offline(fonts)],
      logLevel: 'warning',
    })
    const script = result.outputFiles.find(file => file.path.endsWith('.js'))
    const css = result.outputFiles.find(file => file.path.endsWith('.css'))
    if (!script || !css) throw Error('esbuild produced no script or style sheet.')
    if (!fonts.families.has('Excalifont')) throw Error('Excalifont was not embedded.')
    const license = await notices(staging, Object.keys(result.metafile.inputs), fonts)
    const page = excalidrawPage({ script: script.text, css: css.text, notices: license.text })
    const { manifest, parts } = packDocument(page)
    for (const name of await readdir(destination)) if (/^excalidraw(-\d+)?\.json$/.test(name)) await rm(join(destination, name))
    for (const [i, part] of parts.entries()) await writeFile(join(destination, `excalidraw-${i}.json`), JSON.stringify(part) + '\n')
    await writeFile(join(destination, 'excalidraw.json'), JSON.stringify(manifest) + '\n')
    return { digest: manifest.digest, html: Buffer.byteLength(page), parts: parts.length,
      packages: license.packages, fonts: [...fonts.families].sort() }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
