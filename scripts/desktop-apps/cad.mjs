// SPDX-License-Identifier: MIT
import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { adaptCadCheckpoints } from './cad-checkpoint.mjs'

const execFile = promisify(execFileCallback)
const playground = 'd4552def6a9b047b016b321f31cdcdcb7e6cfd5b'
const openscad = 'ce5039f8a9545ad5a8cf197b3ca11c0939bc67f1'
const playgroundUrl = 'https://github.com/openscad/openscad-playground'
const engineUrl = 'https://github.com/openscad/openscad'

async function fetchFile(work, name, url, expected) {
  const path = join(work, name)
  await execFile('curl', ['-fsSL', '--retry', '3', '--max-time', '90', '-o', path, url])
  const actual = createHash('sha256').update(await readFile(path)).digest('hex')
  if (actual !== expected) throw new Error(`${name} SHA-256 mismatch: expected ${expected}, got ${actual}`)
  return path
}

async function edit(root, path, from, to) {
  const file = join(root, path)
  const source = await readFile(file, 'utf8')
  if (!source.includes(from)) throw new Error(`OpenSCAD upstream changed ${path}`)
  await writeFile(file, source.replace(from, to))
}

async function prepare(project, engine, fonts, examples) {
  const libraries = join(project, 'public/libraries')
  const wasm = join(project, 'src/wasm')
  await mkdir(wasm)
  await execFile('unzip', ['-q', engine, '-d', wasm])
  await cp(fonts, join(libraries, 'fonts.zip'))
  await cp(examples, join(libraries, 'openscad.zip'))
  const { stdout } = await execFile('unzip', ['-Z', '-l', examples])
  const files = []
  for (const line of stdout.split('\n')) {
    const file = line.match(/^-\S+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\d+\s+\S+\s+\S+\s+\S+\s+(.+\.scad)$/)
    if (file) files.push([file[2], Number(file[1])])
  }
  files.sort(([a], [b]) => a.localeCompare(b, 'en'))
  if (!files.length) throw new Error('Empty OpenSCAD examples archive')
  await writeFile(join(libraries, 'index.json'), JSON.stringify({
    version: 1,
    libraries: { openscad: { zipBytes: (await readFile(examples)).length, files } },
  }))
  const configPath = join(project, 'libs-config.json')
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  config.libraries = config.libraries.filter(library => library.name === 'openscad')
  await writeFile(configPath, JSON.stringify(config))

  // The local Desktop starts the editor in its iframe. All runtime assets use
  // the app origin, and the Desktop controls their lifetime.
  await edit(project, 'src/state/embed.ts', '?? opts.framed', '?? false')
  await edit(project, 'src/components/EditorPanel.tsx',
    'let monacoInstance:', "loader.config({ paths: { vs: './monaco/vs' } });\n\nlet monacoInstance:")
  await edit(project, 'src/components/App.tsx',
    "import { startBackgroundLoading } from '../background-loading';\n", '')
  await edit(project, 'src/components/App.tsx', `  // Only needed by the file picker, completions, offline use...: once the first render
  // is out of the way (never while it is in progress, however long it takes). With
  // nothing to render, there is no first render to wait for.
  const activeSource = state.params.sources.find(s => s.path === state.params.activePath);
  const nothingToRender = activeSource?.content != null && activeSource.content.trim() === '';
  const firstRenderSettled = state.output != null || state.error != null || nothingToRender;
  useEffect(() => {
    if (firstRenderSettled) {
      startBackgroundLoading();
    }
  }, [firstRenderSettled]);

`, '')
  await edit(project, 'webpack.config.js', "process.env.NODE_ENV === 'production' ? [",
    "process.env.NODE_ENV === 'production' && !process.env.CHRONOLOG_DESKTOP_BUILD ? [")
  await edit(project, 'public/index.html',
    '<link rel="preconnect" href="https://cdn.jsdelivr.net">\n    <link rel="preconnect" href="https://cdn.jsdelivr.net" crossorigin>', '')
  await edit(project, 'src/components/HelpMenu.tsx',
    'https://github.com/openscad/openscad-playground/blob/main/LICENSE.md', './licenses/index.html')
  await adaptCadCheckpoints(project, edit)
}

export async function build(out) {
  const work = await mkdtemp(join(tmpdir(), 'chronolog-desktop-cad-'))
  try {
    const downloads = await Promise.allSettled([
      fetchFile(work, 'playground.tar.gz', `https://codeload.github.com/openscad/openscad-playground/tar.gz/${playground}`,
        '2bd2beca21bf3fd00ae06ec4268575b49aea55f4d06431f962d31d4e88596595'),
      fetchFile(work, 'engine.zip', 'https://files.openscad.org/playground/OpenSCAD-2025.03.25.wasm24456-WebAssembly-web.zip',
        '0968af31b9c9b3bba68d9031de1695ccae51c32231a1aab4ef27b18c86379f3b'),
      fetchFile(work, 'openscad.tar.gz', `https://codeload.github.com/openscad/openscad/tar.gz/${openscad}`,
        'd65f961ed6640b60967a98c1b82f4336e46d3b7ae58231762e70b3c860099253'),
      fetchFile(work, 'fonts.zip', 'https://ochafik.com/openscad2/libraries/fonts.zip',
        '7b0731569b3b815a144fe350b60aa52c12d0b97b3dbfeff0d72a5012f16622f0'),
      fetchFile(work, 'examples.zip', 'https://ochafik.com/openscad2/libraries/openscad.zip',
        'd9b8f1a710f8530225f29292f1499cd63b8c4fd5711949e3305d076a1b8a9d21'),
    ])
    const [source, engine, engineSource, fonts, examples] = downloads.map(result => {
      if (result.status === 'rejected') throw result.reason
      return result.value
    })
    const project = join(work, 'project')
    await mkdir(project)
    await execFile('tar', ['-xzf', source, '--strip-components=1', '-C', project])
    await prepare(project, engine, fonts, examples)
    await execFile('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], { cwd: project })
    await execFile('npm', ['run', 'build'], {
      cwd: project,
      env: { ...process.env, TZ: 'UTC', OPENSCAD_MCP_URL: '', CHRONOLOG_DESKTOP_BUILD: '1' },
    })
    const dist = join(project, 'dist')
    await cp(join(project, 'node_modules/monaco-editor/min/vs'), join(dist, 'monaco/vs'), { recursive: true })
    const licenses = join(dist, 'licenses')
    await mkdir(licenses)
    await cp(source, join(licenses, 'playground.tar.gz'))
    await cp(engineSource, join(licenses, 'openscad.tar.gz'))
    for (const file of ['LICENSE.md', 'LICENSE.monaco', 'LICENSE.viewstl']) {
      await cp(join(project, file), join(licenses, file))
    }
    await writeFile(join(licenses, 'index.html'), `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>OpenSCAD licenses and source</title>
<h1>OpenSCAD licenses and source</h1>
<ul>
<li><a href="LICENSE.md">OpenSCAD Playground and bundled components</a></li>
<li><a href="LICENSE.monaco">Monaco Editor</a> and <a href="LICENSE.viewstl">STL Viewer</a></li>
<li><a href="playground.tar.gz">Playground frontend source</a> at <a href="${playgroundUrl}/tree/${playground}">${playground}</a></li>
<li><a href="openscad.tar.gz">OpenSCAD engine source</a> at <a href="${engineUrl}/tree/${openscad}">${openscad}</a> (upstream Wasm build 2025.03.25.wasm24456)</li>
<li><a href="https://github.com/openscad/openscad-wasm">Upstream WebAssembly build recipes</a></li>
</ul>
</html>
`)
    const destination = join(out, 'cad')
    await rm(destination, { recursive: true, force: true })
    await cp(dist, destination, { recursive: true })
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
