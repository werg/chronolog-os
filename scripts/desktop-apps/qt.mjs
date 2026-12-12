// SPDX-License-Identifier: MIT
import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)
const demo = 'https://www.qt.io/hubfs/Qt%20for%20WebAssembly/robotarm/'
const qtVersion = '6.8.0'
const exampleRevision = '24d3c2de623c8ac3cdd6c6f7d245c6aa216eb465'
const qtLicenses = `https://raw.githubusercontent.com/qt/qtbase/v${qtVersion}/LICENSES/`
const exampleLicenses = `https://raw.githubusercontent.com/qt/qtdoc/${exampleRevision}/LICENSES/`
const emscripten = 'https://github.com/emscripten-core/emscripten/tree/3.1.56'

const files = [
  ['RobotArmApp.wasm', `${demo}RobotArmApp.wasm`, '67fcbc77cd99ab96cdccb399414e059bbd479583475e8a5d705cea9ce5e6a232'],
  ['RobotArmApp.js', `${demo}RobotArmApp.js`, '3f6206e3da6fd54e36cdfc87fc33d38c004f4b95d42037b3114cfc90e70da63e'],
  ['qtloader.js', `${demo}qtloader.js`, 'cea6b197476a2e44be30716dd733aa78d58db994a84a55cc554295a558ef4bd7'],
  ['GPL-3.0-only.txt', `${qtLicenses}GPL-3.0-only.txt`, '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903'],
  ['LGPL-3.0-only.txt', `${qtLicenses}LGPL-3.0-only.txt`, 'da7eabb7bafdf7d3ae5e9f223aa5bdc1eece45ac569dc21b3b037520b4464768'],
  ['BSD-3-Clause.txt', `${exampleLicenses}BSD-3-Clause.txt`, '9f0490f18656c6f2435bd14f603ef0c96434d1825615363dce43abb42ed1dcce'],
  ['Emscripten.txt', 'https://raw.githubusercontent.com/emscripten-core/emscripten/3.1.56/LICENSE', '620a78084fc7ca97c0b5dea9abf891f3ffcadfdbf305276f099c9c4e12fc1d86'],
]

const index = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Qt Robot Arm</title>
  <style>
    html, body, #screen { width: 100%; height: 100%; margin: 0; overflow: hidden; }
    body { font: 16px/1.5 system-ui, sans-serif; background: #f7faf8; color: #172f2b; }
    #loading { position: absolute; inset: 0; display: grid; align-content: center; justify-items: center; padding: 1rem; text-align: center; }
    #loading[hidden] { display: none; }
    #loading h1, #loading p { margin: .25rem; }
    .credits { position: absolute; right: .6rem; bottom: .6rem; padding: .2rem .55rem; z-index: 1; background: #f7faf8; color: #244e44; border-radius: .2rem; font-size: .75rem; }
    #screen[data-replay-viewport] > #qt-shadow-container { transform: scale(var(--robot-scale)); transform-origin: top left; }
  </style>
  <script defer src="RobotArmApp.js"></script>
  <script defer src="qtloader.js"></script>
  <script type="module" src="start.js"></script>
</head>
<body>
  <div id="screen" aria-label="Robot Arm workspace"></div>
  <section id="loading">
    <h1>Qt Robot Arm</h1>
    <p id="status" role="status">Loading the 3D workspace…</p>
    <noscript>Enable JavaScript to run Robot Arm.</noscript>
  </section>
  <a class="credits" href="licenses.html">Source and licenses</a>
</body>
</html>
`

const start = `
import { prepareViewport, registerReplay } from './checkpoint.mjs';

async function startRobotArm() {
  const screen = document.querySelector('#screen');
  const loading = document.querySelector('#loading');
  const status = document.querySelector('#status');
  const probe = document.createElement('canvas').getContext('webgl2');
  if (!probe) {
    status.textContent = 'Robot Arm needs WebGL 2.';
    return;
  }
  probe.getExtension('WEBGL_lose_context')?.loseContext();
  const desktop = globalThis.chronologDesktop;
  const viewport = desktop?.connected ? prepareViewport(screen) : undefined;
  try {
    await qtLoad({ qt: {
      entryFunction: window.RobotArmApp_entry,
      containerElements: [screen],
      onLoaded: () => { if (!desktop?.connected) loading.hidden = true; },
      onExit: () => {
        status.textContent = 'Robot Arm closed. Reload to start again.';
        loading.hidden = false;
      },
    } });
  } catch (error) {
    viewport?.finish();
    console.error(error);
    status.textContent = 'Robot Arm could not start.';
    loading.hidden = false;
    return;
  }
  if (viewport) {
    try {
      await registerReplay(screen, desktop, viewport);
    } catch (error) {
      console.error(error);
    } finally {
      viewport.finish();
    }
    loading.hidden = true;
  }
}
void startRobotArm();
`

const credits = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Qt Robot Arm source and licenses</title>
<h1>Qt Robot Arm source and licenses</h1>
<p>Robot Arm is an example by The Qt Company Ltd. This package imports the official Qt for WebAssembly build based on Qt ${qtVersion}.</p>
<p>Robot Arm example copyright © 2022 The Qt Company Ltd.</p>
<ul>
  <li><a href="https://github.com/qt/qtdoc/tree/${exampleRevision}/examples/demos/robotarm">Robot Arm example source and 3D assets</a> and <a href="BSD-3-Clause.txt">BSD 3-Clause license</a></li>
  <li><a href="https://download.qt.io/archive/qt/6.8/${qtVersion}/single/qt-everywhere-src-${qtVersion}.tar.xz">Qt ${qtVersion} source archive with third-party notices</a>, <a href="GPL-3.0-only.txt">GPL 3.0 license</a>, and <a href="LGPL-3.0-only.txt">LGPL 3.0 license</a></li>
  <li><a href="${emscripten}">Emscripten 3.1.56 source</a> and <a href="Emscripten.txt">license</a></li>
  <li><a href="https://www.qt.io/development/qt-demos/industrial-automation">Qt’s published demo</a> and <a href="upstream.sha256">packaged asset digests</a></li>
</ul>
<a href="index.html">Return to Robot Arm</a>
</html>
`

async function verifiedFile(stage, cache, [name, url, expected]) {
  const target = join(stage, name)
  if (cache) {
    await copyFile(join(cache, name), target)
  } else {
    await execFile('curl', ['--fail', '--location', '--retry', '3', '--max-time', '90', '--silent', '--show-error', '--output', target, url])
  }
  const actual = createHash('sha256').update(await readFile(target)).digest('hex')
  if (actual !== expected) throw new Error(`${name} SHA-256 mismatch: expected ${expected}, got ${actual}`)
}

export async function build(out) {
  const destination = resolve(out)
  await mkdir(destination, { recursive: true })
  const stage = await mkdtemp(join(destination, '.build-qt-'))
  try {
    const cache = process.env.CHRONOLOG_QT_ASSETS
    const verified = await Promise.allSettled(files.map(file => verifiedFile(stage, cache, file)))
    const failed = verified.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
    await writeFile(join(stage, 'index.html'), index)
    await writeFile(join(stage, 'start.js'), start)
    await copyFile(new URL('./qt-replay.mjs', import.meta.url), join(stage, 'checkpoint.mjs'))
    await writeFile(join(stage, 'licenses.html'), credits)
    await writeFile(join(stage, 'upstream.sha256'), files.map(([name, , digest]) => `${digest}  ${name}`).join('\n') + '\n')
    await rename(stage, join(destination, 'qt'))
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
