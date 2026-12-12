// SPDX-License-Identifier: MIT
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { supportCheckpoints } from './art-checkpoint.mjs'

const run = promisify(execFile)
const revision = '13da6650ee5d20d6230a00b274a76476583cdfd5'
const archiveUrl = `https://codeload.github.com/piskelapp/piskel/tar.gz/${revision}`
const archiveSha256 = '6365f3f7aa045cf16537553aa9c42d702ee20837a62b76657a27854b0c2d95dc'
const version = `-${revision.slice(0, 12)}`

const notices = `Piskel
Copyright 2017 Julian Descottes
Apache-2.0. See LICENSE.txt.
Source: https://github.com/piskelapp/piskel/tree/${revision}

Chronolog OS uses a revision-based asset suffix in place of the upstream build
timestamp and omits the development bundle, source maps, and website partials.
Embedded Piskel uses HTML dialogs for confirmations and layer opacity prompts.
Desktop checkpoints use Piskel project serialization and branch-specific storage.

The package also contains Bootstrap tooltip by Twitter, Inc. (Apache-2.0)
and a font with icons from IcoMoon Free by Keyamoon (CC BY 4.0).
https://github.com/Keyamoon/IcoMoon-Free
https://creativecommons.org/licenses/by/4.0/

The following components are distributed under the MIT license below:
jQuery and Sizzle, copyright 2012 jQuery Foundation and other contributors
jQuery UI, copyright 2013 jQuery Foundation and other contributors
jQuery Tiny Pub/Sub, copyright 2011 "Cowboy" Ben Alman
gif.js, copyright 2013–2018 Johan Nordberg
libgif, copyright 2011 Shachaf Ben-Kiki
JSZip, copyright 2009–2014 Stuart Knightley
zlib.js, copyright 2012 imaya
Spectrum / TinyColor, copyright 2013 Brian Grinstead

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
`

const embeddedDialogs = `
function openDialog(message: string, value?: string): Promise<string | null> {
  const dialog = document.createElement('dialog');
  const label = document.createElement('label');
  const text = document.createElement('p');
  text.id = 'desktop-dialog-message';
  text.textContent = message;
  dialog.setAttribute('aria-labelledby', text.id);
  dialog.style.cssText = 'max-width: min(28rem, 80%); padding: 1.25rem; ' +
    'background: #272727; color: white; border: 1px solid #666; border-radius: 4px';
  label.append(text);
  dialog.append(label);
  const input = value === undefined ? undefined : document.createElement('input');
  if (input) {
    input.className = 'textfield';
    input.value = value ?? '';
    label.append(input);
  }
  const actions = document.createElement('div');
  actions.style.cssText = 'display: flex; justify-content: flex-end; gap: .5rem; margin-top: 1rem';
  for (const [name, result] of [['Cancel', 'cancel'], ['OK', 'ok']]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = name;
    button.className = result === 'ok' ? 'button button-primary' : 'button';
    button.addEventListener('click', () => dialog.close(result));
    actions.append(button);
  }
  dialog.append(actions);
  dialog.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === 'Enter' && event.target === input) dialog.close('ok');
  });
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(dialog.returnValue === 'ok' ? input?.value ?? '' : null);
    }, { once: true });
    dialog.showModal();
    input?.focus();
  });
}

export async function desktopConfirm(message: string): Promise<boolean> {
  if (window.self === window.top) return window.confirm(message);
  return (await openDialog(message)) !== null;
}

export async function desktopPrompt(message: string, value: string): Promise<string | null> {
  if (window.self === window.top) return window.prompt(message, value);
  return openDialog(message, value);
}
`

async function supportEmbeddedDialogs(project) {
  const src = join(project, 'src', 'js')
  await writeFile(join(src, 'utils', 'EmbeddedDialogs.ts'), embeddedDialogs)
  // Browsers block window.confirm and window.prompt in a cross-origin sandbox.
  const methods = [
    ['controller/dialogs/BrowseLocalController', 'onPiskelsListClick_(evt: Event): void'],
    ['controller/dialogs/CheatsheetController', 'onRestoreDefaultsClick_(): void'],
    ['controller/dialogs/CreatePaletteController', 'deletePalette_(): void'],
    ['controller/dialogs/backups/steps/SelectSession', 'onContainerClick_(evt: Event): void'],
    ['controller/dialogs/backups/steps/SessionDetails', 'onContainerClick_(evt: Event): void'],
    ['controller/dialogs/importwizard/ImportWizard', 'finalizeImport_(): void'],
    ['controller/settings/ImportController', 'onRestorePreviousSessionClick_(): void'],
    ['service/FileDropperService', 'onPiskelFileLoaded_(piskel: Piskel): void'],
    ['service/storage/LocalStorageService', 'save(piskel: Piskel): Promise<void>'],
    ['controller/LayersListController', 'onClick_(evt: MouseEvent): void', 'prompt'],
  ]
  for (const [file, method, operation = 'confirm'] of methods) {
    const path = join(src, file + '.ts')
    const source = await readFile(path, 'utf8')
    const call = 'window.' + operation + '('
    if (!source.includes(method + ' {') || !source.includes(call)) {
      throw new Error('Piskel dialog implementation changed in ' + file)
    }
    const browserDialog = operation === 'confirm' ? 'desktopConfirm' : 'desktopPrompt'
    const patched = source.replace(method + ' {', 'async ' + method.replace(/: void$/, ': Promise<void>') + ' {')
      .replaceAll(call, 'await ' + browserDialog + '(')
    await writeFile(path, `import { ${browserDialog} } from "@/utils/EmbeddedDialogs";\n` + patched)
  }
}

export async function build(out) {
  const project = await mkdtemp(join(tmpdir(), 'chronolog-piskel-'))
  const archive = join(project, 'piskel.tar.gz')
  const destination = resolve(out, 'art')
  try {
    await run('curl', ['--fail', '--location', '--silent', '--show-error', '--retry', '2',
      '--max-time', '180', '--output', archive, archiveUrl])
    const bytes = await readFile(archive)
    if (createHash('sha256').update(bytes).digest('hex') !== archiveSha256) {
      throw new Error('Piskel source archive SHA-256 mismatch')
    }
    await run('tar', ['-xzf', archive, '--strip-components=1', '-C', project])

    // Piskel embeds this suffix in both the generated asset names and HTML.
    const viteConfig = join(project, 'vite.config.js')
    const original = await readFile(viteConfig, 'utf8')
    const upstreamVersion = "const version = '-' + dateFormat(new Date(), 'yyyy-mm-dd-hh-MM');"
    if (!original.includes(upstreamVersion)) throw new Error('Piskel build version expression changed')
    await writeFile(viteConfig, original.replace(upstreamVersion, `const version = '${version}';`))
    await supportEmbeddedDialogs(project)
    await supportCheckpoints(project)

    const env = { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`, TZ: 'UTC' }
    await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: project, env })
    await run('npm', ['run', 'build'], { cwd: project, env })

    const built = join(project, 'dest', 'prod')
    const script = `piskel-packaged-min${version}.js`
    const bundled = await readFile(join(built, 'js', script), 'utf8')
    await mkdir(join(destination, 'js'), { recursive: true })
    await mkdir(join(destination, 'licenses'), { recursive: true })
    for (const asset of ['index.html', 'logo.png', 'css', 'img']) {
      await cp(join(built, asset), join(destination, asset), { recursive: true })
    }
    await writeFile(join(destination, 'js', script), bundled.replace(/\n\/\/# sourceMappingURL=[^\n]*$/, '\n'))
    await cp(join(project, 'LICENSE'), join(destination, 'LICENSE.txt'))
    await writeFile(join(destination, 'THIRD-PARTY-NOTICES.txt'), notices)
    for (const dependency of ['gifuct-js', 'js-binary-schema-parser', 'pako', 'png-ts']) {
      await cp(join(project, 'node_modules', dependency, 'LICENSE'), join(destination, 'licenses', `${dependency}.txt`))
    }
  } finally {
    await rm(project, { recursive: true, force: true })
  }
}
