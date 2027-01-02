// SPDX-License-Identifier: MIT
// Rebuilding the Desktop app bundles, and finding the ones that need it.
//
//   buildDesktopApps(…)  runs the builders of the chosen apps, puts each bundle in the directory it
//                        belongs in, records what it was built from (provenance.ts) and rewrites
//                        Tendriller's manifest from the files (manifest.ts).
//   checkBundles(…)      compares what the bundles in a Tendriller checkout record with what their
//                        inputs are now. Tendriller's test and `--check` both call it.
//
// The one command: `npm run desktop-apps:build -- [ids…] [--tendriller ../tendriller]`
// (scripts/build-desktop-apps.ts).
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { repo as defaultRepo, templateDirs } from './layout.ts'
import { manifestMismatches, writeManifest } from './manifest.ts'
import { compareRecords, describeDifference, mergeInputs, recordIsConsistent, sourceInputs, sourceRecord, stampBundle } from './provenance.ts'
import type { SourceRecord } from './provenance.ts'
import * as registry from './registry.ts'
import type { AppEntry, BuildContext, CompileStage } from './registry.ts'
export type { AppEntry }
import { activateEmscripten, missingTools } from './toolchain.ts'

const SLACK = 1000 // file times come from a coarser clock than Date.now()

const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
const jsonFiles = async (directory: string) => (await readdir(directory).catch(() => [] as string[])).filter(name => name.endsWith('.json')).sort()
const exists = (path: string) => stat(path).then(() => true, () => false)

export interface BundleFinding {
  app: string | null
  file: string
  kind: string
  detail: string
}

/** The record an app's bundles should carry for the inputs on disk now. */
export async function currentRecord(app: AppEntry, { repo = defaultRepo, tendriller, compiles = registry.compiles }: { repo?: string, tendriller?: string, compiles?: Record<string, CompileStage> }): Promise<SourceRecord> {
  const inputs = mergeInputs(app.compile ? compiles[app.compile]?.inputs : undefined, app.inputs)
  return sourceRecord(await sourceInputs(inputs, { repo, tendriller }))
}

const names = (app: AppEntry, listing: string[]) => ({
  bundles: listing.filter(name => app.bundle.match.test(name)),
  mine: listing.filter(name => app.bundle.match.test(name) || app.parts?.test(name) || app.extra?.includes(name)),
})

/** The command that rebuilds `ids`, as a person in the Tendriller checkout would type it. */
export const rebuildCommand = (ids: string[], { chronologOs = '../chronolog-os', tendriller = '../tendriller' }: { chronologOs?: string | null, tendriller?: string } = {}) =>
  `${chronologOs ? `cd ${chronologOs} && ` : ''}npm run desktop-apps:build -- ${ids.join(' ')} --tendriller ${tendriller}`

/**
 * What is wrong with the bundles in a Tendriller checkout: `[{ app, file, kind, detail }]`, empty when
 * every bundle is where it belongs, records its inputs and was built from the inputs on disk now.
 * kinds: misplaced, missing, unreadable, no-source, inconsistent, stale, unregistered, cannot-compute.
 */
export async function checkBundles({ tendriller, repo = defaultRepo, apps = registry.apps, compiles = registry.compiles, ids }: { tendriller: string, repo?: string, apps?: AppEntry[], compiles?: Record<string, CompileStage>, ids?: string[] }): Promise<BundleFinding[]> {
  const dirs = templateDirs(tendriller)
  const listing: Record<'inline' | 'external', string[]> = { inline: await jsonFiles(dirs.inline), external: await jsonFiles(dirs.external) }
  const findings: BundleFinding[] = []
  const add = (app: AppEntry | null, file: string, kind: string, detail: string) => findings.push({ app: app?.id ?? null, file, kind, detail })

  for (const app of apps.filter(candidate => !ids || ids.includes(candidate.id))) {
    const other: 'inline' | 'external' = app.dir === 'inline' ? 'external' : 'inline'
    for (const file of names(app, listing[other]).mine)
      add(app, file, 'misplaced', `is in ${dirs[other]}, but ${app.id} belongs in ${dirs[app.dir]}: the page loads it from there, so a copy here changes nothing`)
    const { bundles } = names(app, listing[app.dir])
    if (bundles.length !== app.bundle.count)
      add(app, String(app.bundle.match), 'missing', `${app.id} needs ${app.bundle.count} bundle(s) in ${dirs[app.dir]}, found ${bundles.length}`)
    let current: SourceRecord
    try { current = await currentRecord(app, { repo, tendriller, compiles }) } catch (error) {
      add(app, bundles[0] ?? app.id, 'cannot-compute', `cannot hash its inputs: ${(error as Error).message}`)
      continue
    }
    for (const file of bundles) {
      let bundle: { source?: unknown }
      try { bundle = await readJson(join(dirs[app.dir], file)) } catch (error) { add(app, file, 'unreadable', (error as Error).message); continue }
      if (!bundle.source) add(app, file, 'no-source', 'records no source (not built by the build command)')
      else if (!recordIsConsistent(bundle.source)) add(app, file, 'inconsistent', 'its recorded source does not match its own hash (edited by hand?)')
      else {
        const difference = compareRecords(bundle.source, current)
        if (!difference.fresh) add(app, file, 'stale', describeDifference(difference))
      }
    }
  }

  const registered = (file: string) => apps.some(app => app.bundle.match.test(file) || app.parts?.test(file) || app.extra?.includes(file))
  for (const dir of ['inline', 'external'] as const) {
    for (const file of listing[dir].filter(name => !registered(name))) {
      const content = await readJson(join(dirs[dir], file)).catch(() => null)
      if (typeof content?.digest === 'string' && !ids)
        add(null, file, 'unregistered', `looks like an app bundle (it has a digest) but no app in scripts/desktop-apps/registry.ts builds it`)
    }
  }
  return findings
}

/**
 * Verifies every compile stage and app in the registry can hash its Chronolog OS inputs (every
 * local file exists, every non-builtin runtime import is classified, every locked package resolves),
 * without requiring a Tendriller checkout.
 */
export async function checkRegistryInputs({ repo = defaultRepo, apps = registry.apps, compiles = registry.compiles, ids }: { repo?: string, apps?: AppEntry[], compiles?: Record<string, CompileStage>, ids?: string[] } = {}): Promise<BundleFinding[]> {
  const findings: BundleFinding[] = []
  for (const [id, compile] of Object.entries(compiles)) {
    if (ids && !ids.includes(id)) continue
    try { await sourceInputs(compile.inputs, { repo, repoOnly: true }) } catch (error) {
      findings.push({ app: id, file: `compile:${id}`, kind: 'cannot-compute', detail: `cannot hash its inputs: ${(error as Error).message}` })
    }
  }
  for (const app of apps.filter(candidate => !ids || ids.includes(candidate.id))) {
    const inputs = mergeInputs(app.compile ? compiles[app.compile]?.inputs : undefined, app.inputs)
    try { await sourceInputs(inputs, { repo, repoOnly: true }) } catch (error) {
      findings.push({ app: app.id, file: app.id, kind: 'cannot-compute', detail: `cannot hash its inputs: ${(error as Error).message}` })
    }
  }
  return findings
}

/** The findings as lines (one per kind of problem, naming every bundle), then the command that fixes the apps among them. */
export function describeFindings(findings: BundleFinding[], options?: { chronologOs?: string | null, tendriller?: string }) {
  if (!findings.length) return ''
  const groups = new Map<string, BundleFinding[]>()
  for (const finding of findings) {
    const key = [finding.app, finding.kind, finding.detail].join('\0')
    groups.set(key, [...(groups.get(key) ?? []), finding])
  }
  const lines = [...groups.values()].map(group => {
    const first = group[0]
    if (!first) return ''
    const { kind, detail } = first
    const files = group.map(finding => finding.file)
    return `  ${kind}: ${files.join(', ')}${files.length > 1 ? ` (${files.length} files)` : ''}: ${detail}`
  }).filter(Boolean)
  const ids = [...new Set<string>(findings.map(finding => finding.app).filter((id): id is string => Boolean(id)))]
  return [...lines, ids.length ? `Rebuild with: ${rebuildCommand(ids, options)}` : ''].filter(Boolean).join('\n')
}

// ---------------------------------------------------------------------------------------------

interface ArtifactState {
  directory: string
  record: SourceRecord
  present: boolean
  fresh: boolean
}

async function artifactState(compile: CompileStage, context: BuildContext): Promise<ArtifactState> {
  const directory = join(context.artifacts, compile.artifact)
  const record = sourceRecord(await sourceInputs(compile.inputs, context))
  const stored = await readJson(join(directory, '.source.json')).catch(() => null)
  const present = await exists(directory)
  return { directory, record, present, fresh: present && recordIsConsistent(stored) && stored.sha256 === record.sha256 }
}

/** Says an artifact was built from today's inputs, when nothing it is built from is newer than it. */
async function adoptArtifact(_compile: CompileStage, state: ArtifactState, context: BuildContext) {
  const built = (await stat(state.directory)).mtimeMs
  for (const key of Object.keys(state.record.files)) {
    const path = join(context.repo, key.replace(/^chronolog-os\//, ''))
    if ((await stat(path)).mtimeMs > built)
      throw Error(`Cannot adopt ${relative(process.cwd(), state.directory)}: ${key} is newer than the artifact, so it was not built from it`)
  }
  await writeFile(join(state.directory, '.source.json'), JSON.stringify(state.record, null, 2) + '\n')
}

async function verifyWrote(app: AppEntry, dirs: BuildContext['dirs'], startedAt: number) {
  const problems: string[] = []
  const wanted: ['inline' | 'external', string][] = [...(app.generated ?? []).map((file): ['inline' | 'external', string] => ['inline', file]), ...(app.extra ?? []).map((file): ['inline' | 'external', string] => [app.dir, file])]
  const listing = await jsonFiles(dirs[app.dir])
  const bundles = listing.filter(name => app.bundle.match.test(name))
  if (bundles.length !== app.bundle.count)
    problems.push(`expected ${app.bundle.count} bundle(s) ${app.bundle.match} in ${dirs[app.dir]}, found ${bundles.length}`)
  for (const file of bundles) wanted.push([app.dir, file])
  for (const [dir, file] of wanted) {
    const info = await stat(join(dirs[dir], file)).catch(() => null)
    if (!info) problems.push(`${file} was not written to ${dirs[dir]}`)
    else if (info.mtimeMs < startedAt - SLACK)
      problems.push(`${file} in ${dirs[dir]} was not rewritten by the build (last written ${new Date(info.mtimeMs).toISOString()})`)
  }
  const other: 'inline' | 'external' = app.dir === 'inline' ? 'external' : 'inline'
  for (const file of names(app, await jsonFiles(dirs[other])).mine) {
    const info = await stat(join(dirs[other], file))
    if (info.mtimeMs >= startedAt - SLACK) problems.push(`${file} was written to ${dirs[other]}; ${app.id} belongs in ${dirs[app.dir]}`)
  }
  return { problems, bundles }
}

/**
 * Rebuilds the chosen apps (all when `ids` is empty) into the Tendriller checkout.
 * Resolves with `{ built, failed, manifest }`; each failure carries the app and its error, and the
 * manifest is rewritten from the files whatever failed, so the checkout never disagrees with itself.
 */
export async function buildDesktopApps({
  tendriller, ids = [], repo = defaultRepo, artifacts = join(repo, 'artifacts/desktop'),
  apps = registry.apps, compiles = registry.compiles, force = false, adopt = false,
  log = console.log, activate = activateEmscripten, missing = missingTools,
}: { tendriller: string, ids?: string[], repo?: string, artifacts?: string, apps?: AppEntry[], compiles?: Record<string, CompileStage>, force?: boolean, adopt?: boolean, log?: (...args: unknown[]) => void, activate?: (options?: { pin?: string }) => Promise<{ version?: string }>, missing?: (tools: Iterable<string>) => string[] }) {
  const unknown = ids.filter(id => !apps.some(app => app.id === id))
  if (unknown.length) throw Error(`Unknown app ${unknown.join(', ')}. Choose from: ${apps.map(app => app.id).join(', ')}`)
  const chosen = ids.length ? apps.filter(app => ids.includes(app.id)) : apps
  const dirs = templateDirs(tendriller)
  for (const dir of [dirs.inline, dirs.external]) {
    if (!await exists(dir)) throw Error(`${dir} does not exist: --tendriller must name a Tendriller checkout`)
  }
  const context = { repo, tendriller, artifacts, dirs }

  // Plan: which compile stages are out of date, then check the machine before the first step
  const stages = new Map<string, ArtifactState>()
  for (const app of chosen) {
    const compile = app.compile ? compiles[app.compile] : undefined
    if (compile && app.compile && !stages.has(app.compile)) stages.set(app.compile, await artifactState(compile, context))
  }
  for (const [id, state] of stages) {
    const compile = compiles[id]
    if (adopt && compile && state.present && !state.fresh) {
      await adoptArtifact(compile, state, context)
      state.fresh = true
      log(`adopted artifacts/desktop/${compile.artifact} as built from the current ${id} sources (nothing it depends on is newer)`)
    }
  }
  const rebuilding = [...stages].filter(([, state]) => force || !state.fresh).map(([id]) => id)
  const needs = [...rebuilding.map(id => compiles[id]?.needs), ...chosen.map(app => app.needs)].filter((n): n is NonNullable<typeof n> => Boolean(n))
  const absent = missing(needs.flatMap(need => need.tools ?? []))
  if (absent.length) throw Error(`Missing tools: ${absent.join(', ')}. Install them and run again (nothing was built).`)
  const pins = await Promise.all(needs.filter((need): need is { tools?: string[], emscripten: () => Promise<string> } => Boolean(need.emscripten)).map(need => need.emscripten()))
  for (const pin of new Set(pins)) log(`emscripten ${(await activate({ pin })).version}`)

  const failed: { id: string | null, error: Error }[] = []
  const built: { id: string, bundles: string[], source: string }[] = []
  const failedStages = new Set<string>()
  const started = new Map<string, boolean>()
  for (const app of chosen) {
    const compile = app.compile ? compiles[app.compile] : undefined
    try {
      if (compile && app.compile) {
        if (failedStages.has(app.compile)) throw Error(`the ${app.compile} compile stage failed`)
        const state = stages.get(app.compile)!
        if (!started.has(app.compile) && (force || !state.fresh)) {
          log(`compiling ${app.compile} (artifacts/desktop/${compile.artifact}): ${force ? 'forced' : state.present ? 'its sources changed' : 'not built yet'}`)
          started.set(app.compile, true)
          try {
            await compile.build(context)
            const after = await artifactState(compile, context)
            if (after.record.sha256 !== state.record.sha256) throw Error(`the ${app.compile} sources changed while they were compiled; run again`)
            await writeFile(join(state.directory, '.source.json'), JSON.stringify(state.record, null, 2) + '\n')
          } catch (error) { failedStages.add(app.compile); throw error }
        }
      }
      const before = await currentRecord(app, { repo, tendriller, compiles })
      const startedAt = Date.now()
      log(`building ${app.id}…`)
      await app.build(context)
      const after = await currentRecord(app, { repo, tendriller, compiles })
      if (after.sha256 !== before.sha256) throw Error(`the sources of ${app.id} changed while it was built; run again`)
      const { problems, bundles } = await verifyWrote(app, dirs, startedAt)
      if (problems.length) throw Error(problems.join('; '))
      for (const file of bundles) {
        const path = join(dirs[app.dir], file)
        await writeFile(path, stampBundle(await readFile(path, 'utf8'), after))
      }
      built.push({ id: app.id, bundles, source: after.sha256 })
      log(`  ${app.id}: ${bundles.length} bundle(s) in ${relative(process.cwd(), dirs[app.dir])}, source ${after.sha256.slice(0, 12)}`)
    } catch (error) {
      failed.push({ id: app.id, error: (error as Error) })
      log(`  ${app.id} FAILED: ${(error as Error).message}`)
    }
  }

  await mkdir(dirs.external, { recursive: true })
  const manifest = await writeManifest(dirs)
  log(`manifest: ${manifest.count} files; added ${manifest.added.length}, changed ${manifest.changed.length}, removed ${manifest.removed.length}`)
  // The whole checkout must now agree with itself
  const findings = await checkBundles({ tendriller, repo, apps, compiles, ids: built.map(entry => entry.id) })
  for (const finding of findings) failed.push({ id: finding.app, error: Error(`${finding.file} (${finding.kind}): ${finding.detail}`) })
  const mismatches = await manifestMismatches(dirs)
  for (const problem of mismatches) failed.push({ id: 'manifest', error: Error(problem) })
  return { built, failed, manifest }
}
