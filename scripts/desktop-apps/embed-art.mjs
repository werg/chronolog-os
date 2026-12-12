// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { installAppTheme } from './app-theme.mjs'
import { installDesktopBridge } from './bridge.mjs'

const mime = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf', '.woff': 'font/woff', '.eot': 'application/vnd.ms-fontobject',
  '.woff2': 'font/woff2', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm', '.glb': 'model/gltf-binary',
  '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
}
const hash = data => createHash('sha256').update(data).digest('hex')
const script = js => '<script>' + js.replace(/<\/script/gi, '<\\/script') + '</script>'
const uri = (bytes, type) => 'data:' + type + ';base64,' + bytes.toString('base64')

function documentHead(page, id, body) {
  const base = id === 'cad' ? 'https://chronolog-assets.invalid' : "'none'"
  const compile = id === 'qt' ? "'unsafe-eval'" : "'wasm-unsafe-eval'"
  const policy = "default-src 'none'; script-src 'unsafe-inline' " + compile + " data: blob:; style-src 'unsafe-inline' data: blob:; img-src data: blob:; font-src data: blob:; worker-src blob:; connect-src data: blob:; media-src data: blob:; base-uri " + base + "; form-action 'none'"
  return page.replace(/<head\b[^>]*>/i, head =>
    head + '<meta http-equiv="Content-Security-Policy" content="' + policy + '">' +
    script('(' + installDesktopBridge + ')();(' + installAppTheme + ')(' + JSON.stringify(id) + ')') + body)
}

function replace(text, from, to) {
  if (!text.includes(from)) throw new Error('Portable app asset pattern changed: ' + from)
  return text.replace(from, () => to)
}

function installFrameStorage() {
  const values = Object.create(null)
  const methods = {
    getItem: key => values[key] ?? null,
    setItem: (key, value) => { values[key] = String(value) },
    removeItem: key => { delete values[key] },
    clear: () => { for (const key of Object.keys(values)) delete values[key] },
    key: index => Object.keys(values)[index] ?? null,
  }
  const storage = new Proxy(methods, {
    get(target, key) { return key === 'length' ? Object.keys(values).length : target[key] ?? values[key] },
    set(_target, key, value) { values[key] = String(value); return true },
    deleteProperty(_target, key) { delete values[key]; return true },
  })
  Object.defineProperty(globalThis, 'localStorage', { value: storage })
  Object.defineProperty(globalThis, 'sessionStorage', { value: storage })
}

async function indexedDb() {
  const work = await mkdtemp(join(tmpdir(), 'chronolog-embedded-idb-'))
  try {
    const archive = join(work, 'idb.tgz')
    execFileSync('curl', ['-fsSL', '--retry', '2', '--output', archive,
      'https://registry.npmjs.org/fake-indexeddb/-/fake-indexeddb-6.2.5.tgz'])
    if (hash(await readFile(archive)) !== 'f790f803ae4cfd7ebe2705b0f4c9116a387cd0d6988288eec15ff437e34cd6fb') {
      throw new Error('fake-indexeddb archive SHA-256 mismatch')
    }
    execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', work])
    const dir = join(work, 'build/cjs')
    const paths = (await readdir(dir, {recursive: true})).filter(file => file.endsWith('.js')).sort()
    const files = await Promise.all(paths.map(async path =>
      JSON.stringify(path) + ': function(module,exports,require){\n' + await readFile(join(dir, path), 'utf8') + '\n}'))
    const loader = `(() => {
      const library = {${files.join(',\n')}};
      const cache = {};
      function load(name, parent = '/') {
        const path = new URL(name, 'https://local.invalid' + parent).pathname;
        const key = path.slice(1);
        if (!Object.hasOwn(library, key)) throw new Error('Missing IndexedDB module ' + key);
        if (!Object.hasOwn(cache, key)) {
          const module = cache[key] = { exports: {} };
          library[key](module, module.exports, child => load(child, path));
        }
        return cache[key].exports;
      }
      const api = load('./index.js');
      for (const [name, value] of Object.entries(api)) {
        if (name === 'default') continue;
        Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
      }
    })()`
    return { loader, license: await readFile(join(work, 'LICENSE'), 'utf8') }
  } finally { await rm(work, {recursive: true, force: true}) }
}

async function art(directory) {
  let page = await readFile(join(directory, 'index.html'), 'utf8')
  const css = (await readdir(join(directory, 'css'))).find(file => /^piskel-style-packaged.*\.css$/.test(file))
  const js = (await readdir(join(directory, 'js'))).find(file => /^piskel-packaged-min.*\.js$/.test(file))
  const outer = dirname(join(directory, 'css', css))
  let style = await readFile(join(outer, css), 'utf8')
  const imageUrls = []
  const urls = [...style.matchAll(/url\(\s*["']?([^)"']+)["']?\s*\)/g)]
  for (const [source, url] of new Map(urls.map(match => [match[0], match[1]]))) {
    if (url.startsWith('data:')) continue
    const path = resolve(outer, url.split(/[?#]/)[0])
    if (relative(directory, path).startsWith('..')) throw new Error('Invalid Piskel asset path')
    const dataUrl = 'url("' + uri(await readFile(path), mime[extname(path)]) + '")'
    if (extname(path) === '.png') {
      const property = '--piskel-image-' + imageUrls.length
      style = style.replaceAll(source, 'var(' + property + ')')
      imageUrls.push(property + ':' + dataUrl)
    } else style = style.replaceAll(source, dataUrl)
  }
  style = ':root{' + imageUrls.join(';') + '}\n' + style
  const editor = uri(await readFile(join(directory, 'js', js)), 'text/javascript;charset=utf-8')
  page = replace(page, 'loadStyle("css/piskel-style-packaged" + version + ".css");', '')
  page = replace(page, 'loadScript("js/piskel-packaged-min" + version + ".js", "_onPiskelReady()");',
    'loadScript(' + JSON.stringify(editor) + ', "_onPiskelReady()");')
  const {loader, license} = await indexedDb()
  const notices = [await readFile(join(directory, 'LICENSE.txt'), 'utf8'),
    await readFile(join(directory, 'THIRD-PARTY-NOTICES.txt'), 'utf8'), 'fake-indexeddb', license]
  for (const file of (await readdir(join(directory,'licenses'))).sort()) {
    notices.push(file, await readFile(join(directory,'licenses',file),'utf8'))
  }
  const link = '<a style="position:absolute;left:.6rem;font:12px system-ui;top:.85rem;color:inherit" download="Piskel-LICENSES.txt" href="' +
    uri(Buffer.from(notices.join('\n\n')), 'text/plain') + '">Licenses and source</a>'
  page = replace(page, '<span class="piskel-name"></span>', link + '<span class="piskel-name"></span>')
  page = page.replace('Save offline in Browser', 'Save for this window')
    .replace('value="Save in Browser"', 'value="Save for this window"')
    .replace('Your piskel will be saved locally and will only be accessible from this browser.',
      'This copy lasts until the window closes. Use Desktop history or download a .piskel file to reopen it later.')
    .replace('Load from Browser', 'Load from this window')
    .replace('saved in this Browser', 'saved in this window')
  return documentHead(page, 'art', script('(' + installFrameStorage + ')();' + loader) +
    '<style>' + style + '</style>')
}

async function qt(directory) {
  let page = await readFile(join(directory, 'index.html'), 'utf8')
  const wasm = gzipSync(await readFile(join(directory, 'RobotArmApp.wasm')), {level: 9}).toString('base64')
  for (const asset of ['RobotArmApp.js', 'qtloader.js']) {
    page = replace(page, '<script defer src="' + asset + '"></script>',
      '<script defer src="' + uri(await readFile(join(directory, asset)), 'text/javascript') + '"></script>')
  }
  const checkpoint = (await readFile(join(directory, 'checkpoint.mjs'), 'utf8')).replaceAll('export function ', 'function ')
    .replaceAll('export async function ', 'async function ')
  let start = await readFile(join(directory, 'start.js'), 'utf8')
  start = replace(start, "import { prepareViewport, registerReplay } from './checkpoint.mjs';", checkpoint)
  start = replace(start, 'await qtLoad({ qt: {', `const bytes = Uint8Array.from(atob(document.getElementById('qt-wasm').textContent), c => c.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const wasmBinary = new Uint8Array(await new Response(stream).arrayBuffer());
    await qtLoad({ wasmBinary, qt: {`)
  page = replace(page, '<script type="module" src="start.js"></script>',
    '<script type="application/octet-stream" id="qt-wasm">' + wasm + '</script>' +
    '<script type="module">' + start.replace(/<\/script/gi, '<\\/script') + '</script>')
  const notices = []
  for (const file of ['licenses.html','BSD-3-Clause.txt','LGPL-3.0-only.txt','GPL-3.0-only.txt','Emscripten.txt','upstream.sha256']) {
    notices.push(file, await readFile(join(directory, file), 'utf8'))
  }
  page = replace(page, 'href="licenses.html"', 'download="RobotArm-LICENSES.txt" href="' +
    uri(Buffer.from(notices.join('\n\n')), 'text/plain') + '"')
  return documentHead(page, 'qt', '')
}

function installCadAssets(encoded) {
  const base = 'https://chronolog-assets.invalid/'
  const cache = new Map()
  function localAsset(value) {
    const url = new URL(value, base)
    if (url.origin !== new URL(base).origin || !Object.hasOwn(encoded, url.pathname.slice(1))) return
    return url.pathname.slice(1)
  }
  function blob(name) {
    if (!cache.has(name)) {
      const [type, data] = encoded[name]
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
      cache.set(name, new Blob([bytes], {type}))
    }
    return cache.get(name)
  }
  const urls = new Map()
  function objectUrl(name) {
    if (!urls.has(name)) urls.set(name, URL.createObjectURL(blob(name)))
    return urls.get(name)
  }
  const nativeFetch = globalThis.fetch.bind(globalThis)
  globalThis.fetch = async (input, options) => {
    const url = typeof input === 'string' ? input : input.url ?? input.href
    const name = localAsset(url)
    if (name) return new Response(options?.method === 'HEAD' ? null : blob(name),
      {headers: {'content-type': encoded[name][0]}})
    if (/^(blob|data):/.test(url)) return nativeFetch(input, options)
    return new Response(null, {status: 404})
  }
  const descriptor = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src')
  Object.defineProperty(HTMLScriptElement.prototype, 'src', {
    ...descriptor,
    set(value) {
      const name = localAsset(value)
      descriptor.set.call(this, name ? objectUrl(name) : value)
    },
  })
  const setAttribute = HTMLScriptElement.prototype.setAttribute
  HTMLScriptElement.prototype.setAttribute = function (key, value) {
    const name = key.toLowerCase() === 'src' && localAsset(value)
    return setAttribute.call(this, key, name ? objectUrl(name) : value)
  }
  globalThis.chronologCadWorker = () => {
    // Opaque workers inherit the sandbox. Transfer only bundled runtime files.
    const resources = Object.fromEntries(Object.keys(encoded).filter(name =>
      name.startsWith('libraries/') || name === 'openscad.wasm')
      .map(name => [name, encoded[name]]))
    const setup = `const files=${JSON.stringify(resources)};
      const realImport=importScripts.bind(self);
      const realFetch=fetch.bind(self);
      function path(url) {return new URL(url,'${base}').pathname.slice(1);}
      const preloaded=new Set(['browserfs.min.js']);
      self.importScripts=(...urls)=>realImport(...urls.filter(url=>!preloaded.has(path(url))));
      self.fetch=async (input,init)=>{const s=typeof input==='string'?input:input.url;const f=files[path(s)];
        if(f) return new Response(init?.method==='HEAD'?null:Uint8Array.from(atob(f[1]),c=>c.charCodeAt(0)),{headers:{'content-type':f[0]}});
        return /^(blob|data):/.test(s)?realFetch(input,init):new Response(null,{status:404});};
    `
    return new Worker(URL.createObjectURL(new Blob([setup, blob('browserfs.min.js'), '\n',
      blob('openscad-worker.js')], {type:'text/javascript'})))
  }
  globalThis.chronologCadAsset = name => objectUrl(name)
}

async function cad(directory) {
  const cached = {}
  const paths = (await readdir(directory, {recursive:true, withFileTypes:true}))
    .filter(entry => entry.isFile())
    .map(entry => relative(directory, join(entry.parentPath, entry.name)))
    .filter(path => (!path.includes('/') && /\.(js|wasm|glb|jpg|ogg|m4a)$/.test(path)) ||
      path.startsWith('libraries/') || path.startsWith('fonts/')).sort()
  const fonts = await Promise.all(paths.filter(path => path.startsWith('fonts/')).map(async path =>
    [path, uri(await readFile(join(directory,path)), mime[extname(path)] ?? 'application/octet-stream')]))
  const regular = fonts.find(([path]) => path === 'fonts/InterVariable.woff2')
  if (regular) fonts.push(['fonts/InterVariable-Italic.woff2', regular[1]])
  for (const path of paths) {
    const file = await readFile(join(directory, path))
    let bytes = file
    if (path.endsWith('.index.js') || path === 'index.js' || path === 'openscad-worker.js') {
      let js = file.toString('utf8')
      if (path === 'index.js') {
        js = replace(js, "const r=(0,Y.s)();let n,a;if", "const r=false;let n,a;if")
        js = replace(js, 'if(await a(A,"/",h.zipArchives),u)', 'if(u)')
      }
      if (path === 'openscad-worker.js') {
        js = replace(js, 'new URL(t(812),t.b).href', '"https://chronolog-assets.invalid/openscad.wasm"')
      }
      if (path === '5.index.js') {
        const begin = 'r=function(e){try{if(new URL(e,location.href)'
        const end = '("./openscad-worker.js"))'
        const at = js.indexOf(begin), stop = js.indexOf(end, at)
        if (at < 0 || stop < at) throw new Error('OpenSCAD worker launcher changed')
        js = js.slice(0,at) + 'r=globalThis.chronologCadWorker()' + js.slice(stop+end.length)
      }
      // Use the upstream plain editor on opaque origins. Its code model,
      // render commands, and checkpoints are the same as the Monaco path.
      js = js.replace(/\(\(\)=>\{const e=window\.navigator\.userAgent,[^;]+;return!\([^;]+\)\}\)\(\)/g, 'false')
      for (const [path, font] of fonts) js = js.replaceAll('./' + path, font)
      js = js.replace(/\/\/# sourceMappingURL=[^\n]*$/, '')
      bytes = Buffer.from(js)
    }
    cached[path] = [mime[extname(path)] ?? 'application/octet-stream', bytes.toString('base64')]
  }
  let page = await readFile(join(directory, 'index.html'), 'utf8')
  page = page.replace(/<link\b[^>]*>/gi, '')
    .replace(/<script>location\.hash\|\|document\.head\.insertAdjacentHTML[\s\S]*?<\/script>/, '')
    .replace(/<a target=_blank class=github-fork-ribbon[\s\S]*?<\/a>/, '')
    .replace(/<source\b[^>]*>/g, '')
  for (const file of ['model-viewer.min.js', 'browserfs.min.js', 'index.js']) {
    const pattern = new RegExp('<script[^>]*src=\\./' + file.replaceAll('.', '\\.') + '[^>]*><\\/script>')
    if (!pattern.test(page)) throw new Error('OpenSCAD asset entry changed ' + file)
    page = page.replace(pattern, () => file === 'model-viewer.min.js' ?
      '<script type="module">import(globalThis.chronologCadAsset("model-viewer.min.js"))</script>' :
      script('document.write(\'<script defer src="\' + globalThis.chronologCadAsset(' + JSON.stringify(file) + ') + \'"><\\/script>\')'))
  }
  const titles = await Promise.all(['LICENSE.md','LICENSE.monaco','LICENSE.viewstl'].map(file =>
    readFile(join(directory,'licenses',file),'utf8')))
  const licenses = 'OpenSCAD Playground source: https://github.com/openscad/openscad-playground/tree/d4552def6a9b047b016b321f31cdcdcb7e6cfd5b\n' +
    'OpenSCAD source: https://github.com/openscad/openscad/tree/ce5039f8a9545ad5a8cf197b3ca11c0939bc67f1\n\n' + titles.join('\n\n')
  page = replace(page, '</body>', '<a style="position:fixed;right:.4rem;bottom:.4rem;z-index:20;font:12px system-ui" download="OpenSCAD-LICENSES.txt" href="' +
    uri(Buffer.from(licenses), 'text/plain') + '">Licenses and source</a></body>')
  const base = 'https://chronolog-assets.invalid/'
  return documentHead(page, 'cad', '<base href="' + base + '"><meta name="openscad-base-url" content="' + base + '">' +
    script('(' + installFrameStorage + ')();(' + installCadAssets + ')(' + JSON.stringify(cached) + ')'))
}

const builders = { art, qt, cad }
export async function embedApps(source, destination, names) {
  await mkdir(destination, {recursive: true})
  for (const id of names) {
    if (!Object.hasOwn(builders, id)) throw new Error('Unknown portable app ' + id)
    const page = await builders[id](resolve(source, id))
    const data = gzipSync(page, {level: 9}).toString('base64')
    const split = 3 * 1024 * 1024
    const digest = hash(page)
    let file
    if (data.length > split) {
      const parts = Math.ceil(data.length / split)
      for (let i = 0; i < parts; i++) {
        await writeFile(join(destination, id + '-' + i + '.json'), JSON.stringify(data.slice(i * split, (i + 1) * split)) + '\n')
      }
      file = JSON.stringify({digest, parts}) + '\n'
    } else file = JSON.stringify({digest, data}) + '\n'
    await writeFile(join(destination, id + '.json'), file)
    console.log(id, Buffer.byteLength(page), 'HTML bytes,', data.length, 'base64 bytes')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await embedApps(resolve(import.meta.dirname, '../../artifacts/desktop'),
    resolve(import.meta.dirname, '../../../tendriller/docs/tutorial/templates/desktop'),
    process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(builders))
}
