// SPDX-License-Identifier: MIT
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function adaptCadCheckpoints(project, edit) {
  await writeFile(join(project, 'src/desktop-checkpoint.ts'), `
import type { State, StatePersister } from './state/app-state.ts';
import { createInitialState } from './state/initial-state.ts';

type Hooks = {
  save: () => Promise<Uint8Array>;
  restore: (bytes: Uint8Array) => Promise<void>;
  label: () => string;
};

export const desktopCheckpoint = (globalThis as typeof globalThis & {
  chronologDesktop?: { register: (hooks: Hooks) => void; changed: () => void };
}).chronologDesktop;

const limit = 32 * 1024 * 1024;
type Project = Pick<State, 'params' | 'view'>;

function projectState({params, view}: State): Project {
  return {
    params,
    view: {...view, embed: undefined, customizerOverlay: undefined, fullReady: undefined, layoutError: undefined},
  };
}

function portable(project: Project): Project {
  const {params, view} = project;
  if (!params || !view || !['multi', 'single'].includes(view.layout?.mode) ||
      !Array.isArray(params.features) || !Array.isArray(params.sources) ||
      !params.sources.some(source => source?.path === params.activePath)) {
    throw new Error('Invalid OpenSCAD project checkpoint.');
  }
  const sources = params.sources.map(source => {
    if (!source || typeof source.path !== 'string' || source.path.includes('\\0') ||
        source.path.split('/').includes('..') ||
        (source.content !== undefined && typeof source.content !== 'string')) {
      throw new Error('Invalid OpenSCAD project source.');
    }
    const {path, content, url} = source;
    if (content !== undefined) return {path, content};
    if (!url && path.startsWith('/libraries/openscad/')) return {path};
    if (typeof url === 'string' && url.startsWith('data:')) return {path, url};
    throw new Error('Wait for OpenSCAD to load the project sources before saving.');
  });
  return {params: {...params, sources}, view};
}

export function startDesktopProject(initial: State,
    mount: (state: State, persister: StatePersister, generation: number) => void) {
  if (!desktopCheckpoint) return;
  const bridge = desktopCheckpoint;
  let revision = projectState(initial);
  let serialized = JSON.stringify(revision);
  let generation = 0;
  let restoring = false;
  function show(state: State) {
    const current = ++generation;
    mount(state, {
      set: async state => {
        if (current !== generation) return;
        const next = projectState(state);
        const text = JSON.stringify(next);
        if (serialized === text) return;
        revision = next;
        serialized = text;
        if (!restoring) bridge.changed();
      },
    }, current);
  }
  show(initial);
  bridge.register({
    label: () => 'OpenSCAD · ' + (revision.params.activePath.split('/').pop() || 'Project'),
    async save() {
      const bytes = new TextEncoder().encode(JSON.stringify({version: 1, project: portable(revision)}));
      if (bytes.length > limit) throw new Error('OpenSCAD project exceeds the 32 MiB checkpoint limit.');
      return bytes;
    },
    async restore(bytes) {
      if (bytes.length > limit) throw new Error('OpenSCAD project exceeds the 32 MiB checkpoint limit.');
      const checkpoint = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
      if (checkpoint?.version !== 1 || !checkpoint.project) throw new Error('Invalid OpenSCAD project checkpoint.');
      const state = createInitialState(portable(checkpoint.project));
      restoring = true;
      try {
        revision = projectState(state);
        serialized = JSON.stringify(revision);
        show(state);
      } finally {
        restoring = false;
      }
    },
  });
}
`)
  await edit(project, 'src/index.tsx',
    "import ReactDOM from 'react-dom/client';",
    "import ReactDOM from 'react-dom/client';\nimport { flushSync } from 'react-dom';\nimport { desktopCheckpoint, startDesktopProject } from './desktop-checkpoint.ts';")
  await edit(project, 'src/index.tsx',
    'allowPersistence: !mcpMode && isInStandaloneMode()',
    'allowPersistence: !desktopCheckpoint && !mcpMode && isInStandaloneMode()')
  await edit(project, 'src/index.tsx', "  let statePersister: StatePersister;",
    `  if (desktopCheckpoint) {
    const initial = createInitialState(await readStateFromFragment());
    startDesktopProject(initial, (state, persister, generation) => {
      flushSync(() => root.render(
        <App key={generation} initialState={state} statePersister={persister} fs={fs} />
      ));
    });
    return;
  }

  let statePersister: StatePersister;`)
}
