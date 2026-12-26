// SPDX-License-Identifier: MIT
// Convertibility check and Desktop packaging for Emscripten apps.
//
//   node scripts/desktop-apps/emport.ts check <module.wasm> [glue.js] [--adapter sdl2] [--json]
//   node scripts/desktop-apps/emport.ts wrap <module.wasm> <glue.js> <out.json> [--adapter sdl2]
//        [--title T] [--width W] [--height H] [--seed N] [--fps N] [--arg A]... [--allow-traps]
//
// check exits 0 when every import is kept or replaced, 2 when some imports
// trap if called, and 1 when the module cannot be checkpointed or wrapped.
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { installDesktopBridge } from './bridge.ts'
import { classifyModule, formatReport } from './emport/classify.ts'
import { captureModule } from './emport/embed.ts'
import { exposeWasmGlobals } from './emport/wasm.ts'
import { runCapturedPage } from './emport/page.ts'
import { sdl2Adapter, sdl2Profile } from './emport/sdl2.ts'

const families: Record<string, { runtime: typeof sdl2Adapter, profile: typeof sdl2Profile }> = { sdl2: { runtime: sdl2Adapter, profile: sdl2Profile } }

const familyOf = (name: string) => {
  const family = families[name]
  if (!family) throw new Error(`Unknown adapter ${name}; known: ${Object.keys(families).join(', ')}`)
  return family
}

export function parseArguments(argv: string[]) {
  const [command, ...rest] = argv
  const options: { adapters: string[], args: string[], files: string[], allowTraps: boolean, json: boolean,
     title?: string, width?: number, height?: number, seed?: number, fps?: number } = { adapters: [], args: [], files: [], allowTraps: false, json: false }
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!
    const value = (): string => {
      if (i + 1 >= rest.length) throw new Error(`${flag} needs a value`)
      return rest[++i]!
    }
    if (flag === '--adapter') {
      const name = value()
      familyOf(name)
      options.adapters.push(name)
    } else if (flag === '--title') options.title = value()
    else if (flag === '--width' || flag === '--height' || flag === '--seed' || flag === '--fps') {
      const number = Number(value())
      if (!Number.isSafeInteger(number) || number < 0 || number > 1e9) throw new Error(`${flag} needs a whole number`)
      const key = flag.slice(2) as 'width' | 'height' | 'seed' | 'fps'
      options[key] = number
    } else if (flag === '--arg') options.args.push(value())
    else if (flag === '--allow-traps') options.allowTraps = true
    else if (flag === '--json') options.json = true
    else if (flag.startsWith('--')) throw new Error(`Unknown option ${flag}`)
    else options.files.push(flag)
  }
  if (command === 'check' && (options.files.length < 1 || options.files.length > 2)) throw new Error('Use check <module.wasm> [glue.js]')
  if (command === 'wrap' && (options.files.length !== 3 || !options.files[2]?.endsWith('.json'))) {
    throw new Error('Use wrap <module.wasm> <glue.js> <out.json>')
  }
  if (command !== 'check' && command !== 'wrap') throw new Error('Use check or wrap')
  return { command, ...options }
}

export function check(wasm: Uint8Array, glue = '', adapters: string[] = []) {
  // Checkpoints export mutable globals; check the module as it will run.
  let binary = wasm
  try { binary = exposeWasmGlobals(wasm).binary } catch {}
  return classifyModule({ wasm: binary, glue, adapters: adapters.map(name => familyOf(name).profile) })
}

const policy = "default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' data:; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'"

// A Desktop package: { digest, data } with the gzipped, self-contained page.
export function wrap(wasm: Uint8Array, glue: string, { adapters = [], title = 'Emscripten app', width = 640, height = 480, seed = 1, fps = 60, args = [], allowTraps = false }: { adapters?: string[], title?: string, width?: number, height?: number, seed?: number, fps?: number, args?: string[], allowTraps?: boolean } = {}) {
  const factory = /export\s+default\s+([\w$]+)/.exec(glue)?.[1]
  if (!factory) throw new Error('emport: rebuild with -sMODULARIZE=1 -sEXPORT_ES6=1')
  if (!Number.isSafeInteger(fps) || fps < 1 || fps > 240) throw new Error('emport: fps must be 1 through 240')
  const { text, build, report } = captureModule({
    glue, wasm, name: 'capturedModule', allowTraps,
    runtimes: [...adapters.map(name => familyOf(name).runtime), runCapturedPage],
    profiles: adapters.map(name => familyOf(name).profile),
  })
  const config = { seed, frameMs: 1000 / fps, args: ['./this.program', ...args] }
  const start = `
const canvas = document.getElementById('canvas')
runCapturedPage({
  capture: emscriptenCapture({ ...capturedModule, ...${JSON.stringify(config)},
    adapters: [${adapters.map(name => `${familyOf(name).runtime.name}({ canvas })`).join(', ')}] }),
  factory: ${factory}, canvas, label: ${JSON.stringify(title)}, frameMs: ${config.frameMs},
})
`
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
  const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">
<title>${escape(title)}</title>
<script>(${installDesktopBridge})()</script>
<style>html,body{margin:0;height:100%;background:#101412;color:#e8efe9;font:13px system-ui,sans-serif}body{display:grid;place-items:center;align-content:center}canvas{max-width:100vw;max-height:94vh;image-rendering:pixelated;outline:none}</style>
<canvas id="canvas" width="${width}" height="${height}" tabindex="0"></canvas>
<script type="module" src="data:text/javascript;charset=utf-8;base64,${Buffer.from(text + start).toString('base64')}"></script>
</html>
`
  return {
    build, report,
    asset: { digest: createHash('sha256').update(page).digest('hex'), data: gzipSync(page, { level: 9 }).toString('base64') },
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  let options
  try { options = parseArguments(process.argv.slice(2)) } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
  const [wasmPath, gluePath, out] = options.files
  if (!wasmPath) throw new Error('Missing module.wasm path')
  const wasm = await readFile(wasmPath)
  const glue = gluePath ? await readFile(gluePath, 'utf8') : ''
  if (options.command === 'check') {
    const report = check(wasm, glue, options.adapters)
    console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report))
    process.exitCode = report.verdict === 'convertible' ? 0 : report.verdict === 'guarded' ? 2 : 1
  } else {
    if (!out) throw new Error('Missing out.json path')
    try {
      const { asset, build } = wrap(wasm, glue, options)
      await writeFile(out, JSON.stringify(asset) + '\n')
      console.log(`${out}: build ${build}, page ${asset.digest}`)
    } catch (error) {
      console.error((error as Error).message)
      process.exitCode = 1
    }
  }
}
