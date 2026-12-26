// SPDX-License-Identifier: MIT
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { TextEditFn } from './nethack-checkpoint.ts'

export async function adaptPortableNetHack(project: string, edit: TextEditFn) {
  // The pinned guest calls these Emscripten imports only from get_nhuuid()
  // (sys/libnh/libnhmain.c). Bind those two calls without evaluating scripts.
  await edit(project, 'build/nethack.js', '_emscripten_run_script_int=ptr=>eval(UTF8ToString(ptr))|0',
    `_emscripten_run_script_int=ptr=>{
      if(UTF8ToString(ptr)!=="typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'")
        throw new Error("Unexpected NetHack integer script");
      return typeof globalThis.crypto?.randomUUID === "function" ? 1 : 0;
    }`)
  await edit(project, 'build/nethack.js', '_emscripten_run_script_string=ptr=>{var s=eval(UTF8ToString(ptr));',
    `_emscripten_run_script_string=ptr=>{
      if(UTF8ToString(ptr)!=="crypto.randomUUID()") throw new Error("Unexpected NetHack string script");
      var s=globalThis.crypto?.randomUUID?.();`)
  await writeFile(join(project, 'src/desktop-portable.ts'), `
const assets = (globalThis as typeof globalThis & {
  chronologNetHack?: { wasm: Uint8Array; notices: string };
}).chronologNetHack;
export const portableWasm = assets?.wasm;
export const portableNotices = assets?.notices;
`)

  await edit(project, 'src/settings.ts',
    'import nethackrcContents from "./nethackrc.txt?raw";',
    'import nethackrcContents from "./nethackrc.txt?raw";\nimport { portableWasm } from "./desktop-portable";')
  await edit(project, 'src/settings.ts', 'export const loadSettings = (): Settings => {',
    'let settingsInFrame: string | null = null;\n\nexport const loadSettings = (): Settings => {')
  await edit(project, 'src/settings.ts', 'const raw = localStorage.getItem(STORAGE_KEY);',
    'const raw = portableWasm ? settingsInFrame : localStorage.getItem(STORAGE_KEY);')
  await edit(project, 'src/settings.ts', 'localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));', `
  const JSONSettings = JSON.stringify(settings);
  if (portableWasm) settingsInFrame = JSONSettings;
  else localStorage.setItem(STORAGE_KEY, JSONSettings);
};

export function clearSettings() {
  if (portableWasm) settingsInFrame = null;
  else localStorage.removeItem(STORAGE_KEY);`)
  await edit(project, 'src/SettingsDialog.tsx', 'import { STORAGE_KEY } from "./settings";',
    'import { clearSettings } from "./settings";')
  await edit(project, 'src/SettingsDialog.tsx', 'localStorage.removeItem(STORAGE_KEY);', 'clearSettings();')

  await edit(project, 'src/desktop-checkpoint.ts', 'import type { NetHack } from \'./nethack\';',
    'import type { NetHack } from \'./nethack\';\nimport { portableWasm } from "./desktop-portable";')
  await edit(project, 'src/desktop-checkpoint.ts', 'export function usePendingSave(fs: typeof FS) {\n  if (!pending) return;\n  for (const name of filesInSave(fs)) fs.unlink(\'/save/\' + name);\n  for (const [name, bytes] of pending) fs.writeFile(\'/save/\' + name, bytes);\n  pending = undefined;\n}', `
let filesInFrame: [string, Uint8Array][] | undefined;

export function rememberPortableSave(fs: typeof FS) {
  if (portableWasm) filesInFrame = filesInSave(fs).map(name => [name, fs.readFile('/save/' + name)]);
}

export function usePendingSave(fs: typeof FS) {
  const files = pending ?? filesInFrame;
  if (!files) return;
  for (const name of filesInSave(fs)) fs.unlink('/save/' + name);
  for (const [name, bytes] of files) fs.writeFile('/save/' + name, bytes);
  if (portableWasm) filesInFrame = files;
  pending = undefined;
}`)
  await edit(project, 'lib/nethackInterface.ts',
    'import { branchId, usePendingSave } from "../src/desktop-checkpoint";',
    'import { branchId, usePendingSave, rememberPortableSave } from "../src/desktop-checkpoint";\nimport { portableWasm } from "../src/desktop-portable";')
  await edit(project, 'lib/nethackInterface.ts', 'Module.FS.mount(Module.IDBFS, {}, "/save");',
    'if (!portableWasm) Module.FS.mount(Module.IDBFS, {}, "/save");')
  await edit(project, 'lib/nethackInterface.ts', 'shuttleIntoSave();\n\t\t\tFS.syncfs',
    'shuttleIntoSave();\n\t\t\trememberPortableSave(FS);\n\t\t\tFS.syncfs')
  await edit(project, 'lib/wasmBindings.ts', 'type NethackCallback =',
    'import { portableWasm } from "../src/desktop-portable";\n\ntype NethackCallback =')
  await edit(project, 'lib/wasmBindings.ts', 'const M = await createModule(Module);',
    'if (portableWasm) Object.assign(Module, { wasmBinary: portableWasm, locateFile: () => "nethack.wasm" });\n\tconst M = await createModule(Module);')

  for (const name of ['App.tsx', 'Modal.tsx']) {
    await edit(project, 'src/' + name, 'import {', 'import { portableWasm } from "./desktop-portable";\nimport {')
    await edit(project, 'src/' + name, 'history.pushState(null, "");',
      'if (!portableWasm) history.pushState(null, "");')
  }
  await edit(project, 'src/App.tsx', '\t\thistory.pushState(null, "");',
    '\t\tif (!portableWasm) history.pushState(null, "");')

  await edit(project, 'src/Footer.tsx',
    'export const Footer = () => {\n\treturn (',
    'import { portableNotices } from "./desktop-portable";\n\nexport const Footer = () => {\n\treturn (')
  await edit(project, 'src/Footer.tsx', '\t\t<div id="footer">', '\t\t<div id="footer">{portableNotices ? (')
  // Leave the closing div for the regular builder's local license link. Put
  // the bundled notice around the upstream footer's existing credit text.
  await edit(project, 'src/Footer.tsx', '\t\t\tBrowser/mobile version', `
      <details>
        <summary>Licenses and source</summary>
        <pre style={{whiteSpace: "pre-wrap", textAlign: "left"}}>{portableNotices}</pre>
      </details>
    ) : <>
			Browser/mobile version`)
  await edit(project, 'src/Footer.tsx', '\t\t</div>', '\t\t</>}\n\t\t</div>')
}
