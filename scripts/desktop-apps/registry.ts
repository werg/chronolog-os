// SPDX-License-Identifier: MIT
// Every Desktop app bundle: what builds it, what it is built from and where it goes. This is the one
// list `npm run desktop-apps:build` rebuilds from and Tendriller's staleness test checks against, so a
// bundle that is not here is reported as unregistered and one whose inputs changed as stale.
//
// An app is
//   id, title    what `npm run desktop-apps:build -- <id>` takes
//   dir          'inline' (shipped in the kit) or 'external' (served by sha256): see layout.ts
//   bundle       { match, count }: the JSON documents of the app, `{ digest, … }`, which get the provenance
//   parts        the numbered pieces a large bundle may be split into (never stamped; kept in `dir`)
//   extra        other files the build writes in `dir` that carry no digest
//   generated    modules the build writes in the inline directory
//   inputs       what the bundle is built from (provenance.ts): modules (entry points whose relative
//                imports are followed), files, aliases (esbuild aliases into Tendriller), packages
//                (locked in this repo), tendrillerPackages (locked in Tendriller), lock (a directory
//                with its own package.json and package-lock.json)
//   compile      a stage shared with other apps that is slow and needs no Tendriller (see `compiles`)
//   needs        { tools, emscripten }: what the machine must have
//   build(ctx)   writes the bundle with the existing builder; ctx is { tendriller, dirs, artifacts }
// The builders are imported when they run, so reading this list costs nothing.
import { copyFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { SourceInputsSpec } from './provenance.ts'

export interface StageNeeds {
  tools?: string[]
  emscripten?: () => Promise<string>
}

export interface BuildContext {
  repo: string
  tendriller: string
  artifacts: string
  dirs: Readonly<{ inline: string, external: string, manifest: string }>
}

export interface CompileStage {
  artifact: string
  inputs: SourceInputsSpec
  needs?: StageNeeds
  build: (ctx: BuildContext) => Promise<void>
}

export interface AppEntry {
  id: string
  title: string
  dir: 'inline' | 'external'
  bundle: { match: RegExp, count: number }
  parts?: RegExp
  extra?: string[]
  generated?: string[]
  compile?: string
  inputs: SourceInputsSpec
  needs?: StageNeeds
  build: (ctx: BuildContext) => Promise<void>
}

const here = import.meta.dirname
const D = 'scripts/desktop-apps/'
const T = 'docs/tutorial/'
const helper = (name: string) => `${T}shared/helpers/${name}`
const desktopDesign = `${T}templates/desktop/desktop-design.mjs`
const pin = (file: string, name: string) => async (): Promise<string> => {
  const value = ((await import(file)) as Record<string, string>)[name]
  if (value === undefined) throw new Error(`Missing pin ${name} in ${file}`)
  return value
}

/**
 * The slow first half of an app, built into artifacts/desktop/<artifact> and reused while its inputs
 * are unchanged: a bridge or design change repacks the puzzles in seconds, and only a change to the
 * C patches recompiles them. The artifact records what it was built from in `.source.json`.
 */
export const compiles: Record<string, CompileStage> = {
  puzzles: {
    artifact: 'puzzles',
    inputs: { modules: [D + 'puzzles.ts'] },
    needs: { tools: ['curl', 'tar', 'cmake', 'ninja', 'perl'], emscripten: pin('./puzzles.ts', 'emscripten') },
    async build({ artifacts }) {
      const [{ buildApp }, { build }] = await Promise.all([import('./build.ts'), import('./puzzles.ts')])
      await buildApp(artifacts, 'puzzles', build)
    },
  },
  nethack: {
    artifact: 'nethack',
    inputs: { modules: [D + 'nethack.ts'] },
    needs: { tools: ['curl', 'tar', 'npm'] },
    async build({ artifacts }) {
      const [{ buildApp }, { build }] = await Promise.all([import('./build.ts'), import('./nethack.ts')])
      await buildApp(artifacts, 'nethack', build)
    },
  },
  'doom-data': {
    artifact: 'doom-data',
    inputs: { modules: [D + 'doom-data.ts'] },
    needs: { tools: ['curl', 'unzip'] },
    async build({ artifacts }) {
      await (await import('./doom-data.ts')).build(artifacts)
    },
  },
}

export const apps: AppEntry[] = [
  {
    id: 'life',
    title: 'Game of Life',
    dir: 'inline',
    bundle: { match: /^life(?:-engine)?\.json$/, count: 2 },
    generated: ['life-engine.mjs'],
    inputs: { modules: [D + 'life-engine-build.ts'], files: [D + 'life-engine.wat', D + 'life-engine-runtime.ts'], packages: ['binaryen'] },
    async build({ dirs }) {
      await (await import('./life-engine-build.ts')).buildLifeEngine(dirs.inline)
    },
  },
  {
    id: 'notebook',
    title: 'Notebook',
    dir: 'inline',
    bundle: { match: /^notebook\.json$/, count: 1 },
    parts: /^notebook-\d+\.json$/,
    inputs: {
      modules: [D + 'notebook.ts', D + 'notebook-view.ts'],
      aliases: {
        'chronolog-ipynb-lens': helper('ipynb-lens.mjs'),
        'chronolog-notebook-seed': `${T}templates/desktop/notebook-seed.mjs`,
      },
      lock: D + 'notebook',
    },
    needs: { tools: ['npm'] },
    async build({ tendriller, artifacts }) {
      await (await import('./notebook.ts')).buildNotebook(tendriller, artifacts)
    },
  },
  {
    id: 'excalidraw',
    title: 'Excalidraw',
    dir: 'external',
    bundle: { match: /^excalidraw\.json$/, count: 1 },
    parts: /^excalidraw-\d+\.json$/,
    inputs: {
      modules: [D + 'excalidraw.ts', D + 'excalidraw-view.ts'],
      files: [D + 'excalidraw/OFL-1.1.txt'],
      aliases: { 'chronolog-format-lens': helper('format-lens.mjs'), 'chronolog-excalidraw-lens': helper('excalidraw-lens.mjs') },
      lock: D + 'excalidraw',
    },
    needs: { tools: ['npm'] },
    async build({ tendriller, dirs, artifacts }) {
      await (await import('./excalidraw.ts')).buildExcalidraw(tendriller, artifacts, dirs.external)
    },
  },
  {
    id: 'chess',
    title: 'Chess',
    dir: 'external',
    bundle: { match: /^chess\.json$/, count: 1 },
    parts: /^chess-\d+\.json$/,
    inputs: {
      modules: [D + 'chess.ts', D + 'chess-view.ts'],
      aliases: {
        'chronolog-format-lens': helper('format-lens.mjs'),
        'chronolog-chess-lens': helper('chess-lens.mjs'),
        'chronolog-trust': helper('trust.mjs'),
        'chronolog-desktop-design': desktopDesign,
      },
      packages: ['chess.js', 'cm-chessboard'],
      tendrillerPackages: ['esbuild'],
    },
    async build({ tendriller }) {
      const { fetchUpstream, writeChess } = await import('./chess.ts')
      await writeChess(tendriller, await fetchUpstream())
    },
  },
  {
    id: 'fifteen',
    title: 'Fifteen (the demo)',
    dir: 'inline',
    bundle: { match: /^fifteen\.json$/, count: 1 },
    compile: 'puzzles',
    inputs: { modules: [D + 'embed.ts'] },
    async build({ artifacts, dirs }) {
      await (await import('./embed.ts')).embed(join(artifacts, 'puzzles'), dirs.inline)
    },
  },
  {
    id: 'puzzles',
    title: 'The 40 puzzles',
    dir: 'external',
    bundle: { match: /^puzzle-[a-z]+\.json$/, count: 40 },
    generated: ['puzzle-catalog.mjs'],
    compile: 'puzzles',
    inputs: { modules: [D + 'puzzle-pack.ts'] },
    async build({ artifacts, dirs }) {
      await (await import('./puzzle-pack.ts')).bundlePuzzles(join(artifacts, 'puzzles'), dirs.external, dirs.inline)
    },
  },
  {
    id: 'nethack',
    title: 'NetHack',
    dir: 'external',
    bundle: { match: /^nethack\.json$/, count: 1 },
    parts: /^nethack-\d+\.json$/,
    compile: 'nethack',
    inputs: { modules: [D + 'embed-nethack.ts'] },
    async build({ artifacts, dirs }) {
      await (await import('./embed-nethack.ts')).embed(join(artifacts, 'nethack'), dirs.external)
    },
  },
  {
    id: 'freedoom',
    title: 'Freedoom data',
    dir: 'external',
    bundle: { match: /^freedoom\.json$/, count: 1 },
    parts: /^freedoom-\d+\.json$/,
    extra: ['freedoom-licenses.json'],
    compile: 'doom-data',
    inputs: {},
    async build({ artifacts, dirs }) {
      await (await import('./doom-data.ts')).embed(join(artifacts, 'doom-data'), dirs.external)
    },
  },
  {
    id: 'doom',
    title: 'Doom engine',
    dir: 'external',
    bundle: { match: /^doom-(?:engine|source)\.json$/, count: 2 },
    generated: ['doom-engine.mjs'],
    inputs: {
      modules: [D + 'doom-engine-build.ts'],
      files: [D + 'doom-engine-port.c', D + 'doom-engine-runtime.ts'],
    },
    needs: { tools: ['curl', 'tar'], emscripten: pin('./doom-engine-build.ts', 'sdk') },
    // The builder writes its three files to one directory; the module is the kit's, the two JSON
    // documents are served by sha256
    async build({ artifacts, dirs }) {
      const { buildDoomEngine } = await import('./doom-engine-build.ts')
      await mkdir(artifacts, { recursive: true })
      const staging = await mkdtemp(join(artifacts, '.doom-template-'))
      const saved = process.env.CHRONOLOG_DOOM_SOURCE
      try {
        const included = join(here, 'doomgeneric-source.tar.gz')
        if (!saved && await stat(included).then(() => true, () => false)) process.env.CHRONOLOG_DOOM_SOURCE = included
        await buildDoomEngine(join(artifacts, 'doom-engine'), staging)
        await copyFile(join(staging, 'doom-engine.mjs'), join(dirs.inline, 'doom-engine.mjs'))
        for (const file of ['doom-engine.json', 'doom-source.json']) await copyFile(join(staging, file), join(dirs.external, file))
      } finally {
        if (saved === undefined) delete process.env.CHRONOLOG_DOOM_SOURCE; else process.env.CHRONOLOG_DOOM_SOURCE = saved
        await rm(staging, { recursive: true, force: true })
      }
    },
  },
]
