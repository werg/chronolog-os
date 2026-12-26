// SPDX-License-Identifier: MIT
// Build-time wrapper for trusted, self-contained, control-driven documents.
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { installDesktopBridge } from './bridge.ts'
import { createControlSurface } from '../../packages/wasm-os/src/control-surface.ts'

export function packControlApp(html: string) {
  if (typeof html !== 'string' || !html.trim() || Buffer.byteLength(html) > 16 * 1024 * 1024)
    throw Error('Expected a self-contained HTML document of at most 16 MiB.')
  const policy = "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'"
  // Install policy and channel before any guest markup. The document runs
  // as an opaque-origin Desktop frame, including on disposable probes.
  const source = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">
<script>
(${installDesktopBridge})();
addEventListener('load', () => {
  const desktop = window.chronologDesktop;
  if (!desktop) return;
  const surface = (${createControlSurface})({root:document,onAction:desktop.changed});
  desktop.register({...surface, mode:'controls'});
  addEventListener('pagehide', () => surface.destroy(), {once:true});
}, {once:true});
</script>` + html
  return {
    digest:createHash('sha256').update(source).digest('hex'),
    data:gzipSync(source,{level:9}).toString('base64'),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , file, destination] = process.argv
  if (!file || !destination?.endsWith('.json')) throw Error('Expected app.html destination.json')
  const asset = packControlApp(await readFile(file, 'utf8'))
  await writeFile(destination, JSON.stringify(asset) + '\n')
  console.log(asset.digest, destination)
}
