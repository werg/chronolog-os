// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { installDesktopBridge } from './bridge.ts'

const sourceInfo = [
  'NetHack and NetHackWeb source',
  'NetHack 5.0: https://github.com/NetHack/NetHack/tree/400c458feef0c095451c8e7e7222eb4385bafced',
  'Lua 5.4.8: https://www.lua.org/ftp/lua-5.4.8.tar.gz',
  'NetHackWeb: https://github.com/guillaumebrunerie/nethackweb/tree/ce394bbc4686d07db14fdacc6f14ab559e85acb4',
].join('\n')

function assetName(files: string[], pattern: RegExp): string {
  const matches = files.filter(name => pattern.test(name))
  const first = matches[0]
  if (matches.length !== 1 || !first) throw Error('Expected exactly one NetHack asset matching ' + pattern)
  return first
}

export async function embed(directory: string, destination: string) {
  const assetDir = join(directory, 'assets')
  const files = await readdir(assetDir)
  const script = await readFile(join(assetDir, assetName(files, /^index-.*\.js$/)), 'utf8')
  if (!script.includes('chronologDesktop') || !script.includes('chronologNetHack') || /<\/script/i.test(script))
    throw Error('Rebuild NetHack with the portable adapter.')
  const wasm = await readFile(join(assetDir, assetName(files, /^nethack-.*\.wasm$/)))
  let css = await readFile(join(assetDir, assetName(files, /^index-.*\.css$/)), 'utf8')
  for (const font of files.filter(name => /\.woff2?$/.test(name))) {
    const data = (await readFile(join(assetDir, font))).toString('base64')
    const type = font.endsWith('woff2') ? 'woff2' : 'woff'
    css = css.replaceAll('url(./' + font + ')', 'url(data:font/' + type + ';base64,' + data + ')')
  }
  if (/url\((?!data:)/.test(css) || /<\/style|@import/i.test(css))
    throw Error('The NetHack stylesheet refers to unbundled assets.')
  const licenses = join(directory, 'licenses')
  const notices = [sourceInfo]
  for (const file of (await readdir(licenses)).filter(name => name.endsWith('.txt')).sort()) {
    notices.push(await readFile(join(licenses, file), 'utf8'))
  }

  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; font-src data:; img-src data:; base-uri 'none'; form-action 'none'">
<title>NetHack</title>
<style>${css}
#footer a[href="./licenses/index.html"]{display:none}
#footer details pre{overflow:auto;max-height:45vh;overflow-wrap:anywhere;user-select:text;touch-action:pan-y}
</style>
<script>
(${installDesktopBridge.toString()})();
{
  const binary = atob("${wasm.toString('base64')}");
  const wasm = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) wasm[i] = binary.charCodeAt(i);
  globalThis.chronologNetHack = {
    wasm,
    notices: ${JSON.stringify(notices.join('\n\n')).replaceAll('<', '\\u003c')},
  };
}
</script>
</head><body><div id="root"></div><script type="module">${script}</script></body></html>
`
  const digest = createHash('sha256').update(page).digest('hex')
  const data = gzipSync(page, { level: 9 }).toString('base64')
  const maximumAsset = 8 * 1024 * 1024
  const pieceLength = 3 * 1024 * 1024
  const parts = data.length + 256 < maximumAsset ? 0 : Math.ceil(data.length / pieceLength)
  for (let i = 0; i < parts; i++) {
    await writeFile(join(destination, `nethack-${i}.json`),
      JSON.stringify(data.slice(i * pieceLength, (i + 1) * pieceLength)) + '\n')
  }
  await writeFile(join(destination, 'nethack.json'), JSON.stringify(parts ? { digest, parts } : { digest, data }) + '\n')
  for (const file of await readdir(destination)) {
    const shard = /^nethack-(\d+)\.json$/.exec(file)
    if (shard && Number(shard[1]) >= parts) await rm(join(destination, file))
  }
  return { digest, parts, bytes: data.length, wasmBytes: wasm.length }
}

if (import.meta.main) {
  const [directory, destination] = process.argv.slice(2)
  if (!directory || !destination) throw Error('Usage: node embed-nethack.ts APP_DIRECTORY DESKTOP_DIRECTORY')
  console.log(await embed(directory, destination))
}
