// SPDX-License-Identifier: MIT
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { adaptPortableNetHack } from './nethack-portable.ts'

export type TextEditFn = (root: string, path: string, from: string, to: string) => Promise<void>

async function edit(root: string, path: string, from: string, to: string) {
  const file = join(root, path)
  const source = await readFile(file, 'utf8')
  if (!source.includes(from)) throw new Error(`NetHackWeb upstream changed ${path}`)
  await writeFile(file, source.replace(from, to))
}

export async function adaptNethackCheckpoints(project: string) {
  await writeFile(join(project, 'src/desktop-checkpoint.ts'), `
import type { NetHack } from './nethack';
import { loadSettings, saveSettings, type Settings } from './settings';

type Hooks = {
  manual: true;
  save: () => Promise<Uint8Array>;
  restore: (bytes: Uint8Array) => Promise<void>;
  label: () => string;
  observe: () => string;
  describe: () => { summary:string; scope:string; command:string[] | null };
  perform: (command:unknown) => Promise<void>;
};

export const desktopCheckpoint = (globalThis as typeof globalThis & {
  chronologDesktop?: { branchId: string; register: (hooks: Hooks) => void; changed: () => void };
}).chronologDesktop;
export const branchId = desktopCheckpoint?.branchId;

const sizeLimit = 32 * 1024 * 1024;
type Save = {version: 1; settings: Settings; playerName: string; turn: string; files: [string, string][]};
let pending: [string, Uint8Array][] | undefined;

function filesInSave(fs: typeof FS) {
  return fs.readdir('/save').filter(name => name !== '.' && name !== '..').sort();
}

export function usePendingSave(fs: typeof FS) {
  if (!pending) return;
  for (const name of filesInSave(fs)) fs.unlink('/save/' + name);
  for (const [name, bytes] of pending) fs.writeFile('/save/' + name, bytes);
  pending = undefined;
}

function encodeFile(data: Uint8Array) {
  let binary = '';
  for (let offset = 0; offset < data.length; offset += 8192) {
    binary += String.fromCharCode(...data.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function decode(bytes: Uint8Array) {
  if (bytes.length > sizeLimit) throw new Error('NetHack save exceeds the 32 MiB checkpoint limit.');
  const saved = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)) as Save;
  if (saved?.version !== 1 || typeof saved.turn !== 'string' || !Array.isArray(saved.files) ||
      typeof saved.playerName !== 'string' || !saved.playerName || saved.playerName.includes('\\0') ||
      saved.settings?.version !== 1 || typeof saved.settings.playerName !== 'string' ||
      !saved.settings.playerName || typeof saved.settings.nethackrc !== 'string' ||
      !Array.isArray(saved.settings.gridButtons) || !Array.isArray(saved.settings.scrollButtons) ||
      !Array.isArray(saved.settings.customButtons)) {
    throw new Error('Invalid NetHack checkpoint.');
  }
  const names = new Set<string>();
  const files: [string, Uint8Array][] = [];
  for (const entry of saved.files) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Invalid NetHack save file.');
    const [name, encoded] = entry;
    if (typeof name !== 'string' || name === '.' || name === '..' || !name ||
        name.includes('/') || name.includes('\\0') || typeof encoded !== 'string' || names.has(name)) {
      throw new Error('Invalid NetHack save file.');
    }
    names.add(name);
    files.push([name, Uint8Array.from(atob(encoded), c => c.charCodeAt(0))]);
  }
  if (![...names].some(name => /^\\d/.test(name))) throw new Error('NetHack checkpoint has no dungeon save.');
  return {saved, files};
}

function isPlaying(game: NetHack) {
  return game.waitingForInput && game.atCommandBoundary && !game.eofPending;
}

function turnAt(game: NetHack) {
  return String(game.status.values.BL_TIME?.value ?? '');
}

async function until(ready: () => boolean, error: string) {
  const deadline = performance.now() + 12000;
  while (!ready()) {
    if (performance.now() > deadline) throw new Error(error);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

export function registerCheckpoint(current: () => NetHack, restart: (playerName: string) => NetHack) {
  const bridge = desktopCheckpoint;
  if (!bridge) return;
  let operation = false;
  let label = 'NetHack';
  let last: string[] | null = null;

  bridge.register({
    manual: true,
    observe() {
      const game = current();
      if (!isPlaying(game)) throw Error('Finish the NetHack prompt before saving a dungeon checkpoint.');
      const values = game.status.values;
      const position = game.windows[nethackGlobal.globals.WIN_MAP] as {cursor?:{x:number;y:number}} | undefined;
      return JSON.stringify([turnAt(game),position?.cursor,values.BL_HP?.value,values.BL_LEVELDESC?.value,
        values.BL_GOLD?.value,values.BL_XP?.value,values.BL_ENE?.value]);
    },
    describe() {
      return { summary: last ? 'Play ' + last[1].length + ' dungeon commands' : label,
        scope:'Turn, location and player status', command:last };
    },
    async perform(command) {
      if (!Array.isArray(command) || command.length!==2 || command[0]!=='turns' ||
          typeof command[1]!=='string' || !/^[.shjklyubn]{1,32}$/.test(command[1]))
        throw Error('Invalid dungeon commands.');
      for (const key of command[1]) {
        const game = current();
        if (!isPlaying(game)) throw Error('Dungeon needs input.');
        game.resolveInput(key);
        await until(()=>game.waitingForInput, 'Dungeon did not reach a prompt.');
        if (!isPlaying(game)) throw Error('Dungeon needs a decision.');
      }
    },
    label: () => {
      const turn = turnAt(current());
      return turn ? 'NetHack · Turn ' + turn : label;
    },
    async save() {
      if (operation) throw new Error('A NetHack checkpoint is already in progress.');
      const game = current();
      if (!isPlaying(game)) throw new Error('Finish the NetHack prompt before saving a dungeon checkpoint.');
      const turn = turnAt(game);
      last = game.replayKeys && game.replayKeys.length <= 32 ? ['turns',game.replayKeys] : null;
      const settings = loadSettings();
      const playerName = nethackGlobal.globals.svp.plname;
      if (turn) label = 'NetHack · Turn ' + turn;
      operation = true;
      try {
        game.triggerEof();
        await until(() => game.savedAndExited, 'NetHack could not save the dungeon at this prompt.');
        try {
          const names = filesInSave(FS);
          if (!names.some(name => /^\\d/.test(name))) throw new Error('NetHack could not save the dungeon.');
          const files: Save['files'] = names.map(name => [name, encodeFile(FS.readFile('/save/' + name))]);
          const bytes = new TextEncoder().encode(JSON.stringify({version: 1, settings, playerName, turn, files} satisfies Save));
          if (bytes.length > sizeLimit) throw new Error('NetHack save exceeds the 32 MiB checkpoint limit.');
          return bytes;
        } finally {
          const resumed = restart(playerName);
          await until(() => isPlaying(resumed), 'NetHack saved the dungeon but did not resume it.');
          if (turn && turnAt(resumed) !== turn) throw new Error('NetHack reopened at a different turn.');
        }
      } finally {
        operation = false;
      }
    },
    async restore(bytes) {
      if (operation) throw new Error('A NetHack checkpoint is already in progress.');
      const {saved, files} = decode(bytes);
      operation = true;
      try {
        const original = current();
        await until(() => original.waitingForInput, 'NetHack startup did not reach an input prompt.');
        original.detachInputForRestore();
        saveSettings(saved.settings);
        window.dispatchEvent(new Event('nethack:checkpoint-settings'));
        pending = files;
        last = null;
        const resumed = restart(saved.playerName);
        await until(() => isPlaying(resumed), 'NetHack could not reopen the saved dungeon.');
        if (saved.turn && turnAt(resumed) !== saved.turn) throw new Error('NetHack reopened at a different turn.');
        if (saved.turn) label = 'NetHack · Turn ' + saved.turn;
      } finally {
        operation = false;
      }
    },
  });
}
`)
  await edit(project, 'src/settings.ts',
    'const STORAGE_KEY = "nethackweb";',
    `const branch = (window as Window & { chronologDesktop?: { branchId: string } }).chronologDesktop?.branchId;
export const STORAGE_KEY = branch ? "nethackweb:" + branch : "nethackweb";`)
  await edit(project, 'src/SettingsDialog.tsx',
    'localStorage.removeItem("nethackweb");', 'localStorage.removeItem(STORAGE_KEY);')
  const settingsDialogPath = join(project, 'src/SettingsDialog.tsx')
  await writeFile(settingsDialogPath, 'import { STORAGE_KEY } from "./settings";\n' + await readFile(settingsDialogPath, 'utf8'))
  await edit(project, 'lib/nethackInterface.ts',
    'const isPromise = (obj: unknown)',
    'import { branchId, usePendingSave } from "../src/desktop-checkpoint";\n\nconst isPromise = (obj: unknown)')
  await edit(project, 'lib/nethackInterface.ts',
    '\tconst nethackGlobal: {\n\t\tglobals: {',
    '\tconst nethackGlobal: {\n\t\tshimFunctionRunning?: string | null;\n\t\tglobals: {\n\t\t\tWIN_INVEN: number;')
  await edit(project, 'lib/nethackInterface.ts',
    '\t\t\t\tModule.FS.mkdir("/save");',
    `				if (branchId) {
					const idb = Module.IDBFS as typeof Module.IDBFS & { getDB: (name: string, callback: unknown) => void };
					const getDB = idb.getDB.bind(idb);
					idb.getDB = (name, callback) => getDB(name + ":chronolog:" + branchId, callback);
				}
				Module.FS.mkdir("/save");`)
  await edit(project, 'lib/nethackInterface.ts',
    '\t\t\t\t\tModule.ENV.NETHACKOPTIONS',
    '\t\t\t\t\tusePendingSave(Module.FS);\n\t\t\t\t\tModule.ENV.NETHACKOPTIONS')
  await edit(project, 'src/nethack.ts',
    'import { loadSettings } from "./settings";',
    'import { loadSettings } from "./settings";\nimport { desktopCheckpoint, registerCheckpoint } from "./desktop-checkpoint";')
  await edit(project, 'src/nethack.ts',
    '\tconstructor(public onChange: () => void) {',
    '\tconstructor(public onChange: () => void, private reopeningCheckpoint = false, playerName?: string) {')
  await edit(project, 'src/nethack.ts', 'this.start(settings.playerName);', 'this.start(playerName ?? settings.playerName);')
  await edit(project, 'src/nethack.ts',
    '\tresolveInput: (input: Input) => void = () => {};',
    `	private removeInputListener = () => {};
	private nextCommandInput = false;
	replayKeys: string | null = '';
	atCommandBoundary = false;
	detachInputForRestore() {
		this.removeInputListener();
		this.onChange = () => {};
		// The previous instance is suspended in its own Asyncify context.
		// Its listener is removed and it cannot reenter the shared shim.
		nethackGlobal.shimFunctionRunning = null;
	}
	resolveInput: (input: Input) => void = () => {};`)
  await edit(project, 'src/nethack.ts',
    '\t\t\twindow.addEventListener("keydown", callback);',
    '\t\t\twindow.addEventListener("keydown", callback);\n\t\t\tthis.removeInputListener = () => window.removeEventListener("keydown", callback);')
  await edit(project, 'src/nethack.ts', '\tgetNhEvent() {}',
    `	getNhEvent() {
		// NetHack calls get_nh_event once at the start of moveloop_core.
		this.nextCommandInput = true;
	}`)
  await edit(project, 'src/nethack.ts', '\tasync getInput(): Promise<Input> {',
    '\tasync getInput(): Promise<Input> {\n\t\tthis.nextCommandInput = false;\n\t\tif (!this.atCommandBoundary && this.replayKeys) this.replayKeys = null;')
  await edit(project, 'src/nethack.ts',
    '\t\tconst result = await this.getCharOrPos();',
    `		this.reopeningCheckpoint = false;
		this.atCommandBoundary = this.nextCommandInput;
		const resultPromise = this.getCharOrPos();
		const turn = this.status.values.BL_TIME?.value;
		if (desktopCheckpoint && this.atCommandBoundary && this.waitingForInput && (turn == null || turn !== lastAnnouncedTurn)) {
			lastAnnouncedTurn = turn;
			desktopCheckpoint.changed();
		}
		const result = await resultPromise;
		if (this.atCommandBoundary && result !== -1) {
			this.replayKeys = this.replayKeys!==null && this.replayKeys.length<32 && typeof result==='string' && /^[.shjklyubn]$/.test(result)
				? this.replayKeys + result : null;
		}
		this.atCommandBoundary = false;`)
  await edit(project, 'src/nethack.ts',
    '\t\twin.displayed = true;\n\t\treturn await win.selectMenu',
    `		// The engine shows the read-only inventory while reopening a dungeon.
		// Close that startup popup to return to the saved command boundary.
		if (this.reopeningCheckpoint && how === "PICK_NONE" && windowId === nethackGlobal.globals.WIN_INVEN) {
			this.reopeningCheckpoint = false;
			win.displayed = false;
			return [];
		}
		win.displayed = true;
		return await win.selectMenu`)
  await edit(project, 'src/nethack.ts',
    'let nethack: NetHack | undefined;',
    'let nethack: NetHack | undefined;\nlet registered = false;\nlet lastAnnouncedTurn: unknown;')
  await edit(project, 'src/nethack.ts',
    'export const startNetHack = (onChange: (nethack: NetHack) => void) => {',
    'export const startNetHack = (onChange: (nethack: NetHack) => void, playerName?: string) => {')
  await edit(project, 'src/nethack.ts',
    '\t\tnethack = new NetHack(() => onChange(nethack!));',
    `		nethack = new NetHack(() => onChange(nethack!), playerName !== undefined, playerName);
		if (!registered && desktopCheckpoint) {
			registered = true;
			registerCheckpoint(() => nethack!, playerName => restartNetHack(onChange, playerName));
		}`)
  await edit(project, 'src/nethack.ts',
    'export const restartNetHack = (onChange: (nethack: NetHack) => void) => {\n\tnethack = undefined;\n\treturn startNetHack(onChange);',
    'export const restartNetHack = (onChange: (nethack: NetHack) => void, playerName?: string) => {\n\tnethack = undefined;\n\treturn startNetHack(onChange, playerName);')
  await edit(project, 'src/App.tsx',
    'import { loadSettings, saveSettings, Settings } from "./settings";',
    'import { loadSettings, saveSettings, Settings } from "./settings";\nimport { desktopCheckpoint } from "./desktop-checkpoint";')
  await edit(project, 'src/App.tsx',
    '\tconst [settings, setSettings] = useState<Settings>(loadSettings);',
    `	const [settings, setSettings] = useState<Settings>(loadSettings);
	useEffect(() => {
		const refresh = () => setSettings(loadSettings());
		window.addEventListener('nethack:checkpoint-settings', refresh);
		return () => window.removeEventListener('nethack:checkpoint-settings', refresh);
	}, []);`)
  await edit(project, 'src/App.tsx',
    'if (settings.saveOnHide && !sentEofRef.current)',
    'if (!desktopCheckpoint && settings.saveOnHide && !sentEofRef.current)')
  await adaptPortableNetHack(project, edit)
}
