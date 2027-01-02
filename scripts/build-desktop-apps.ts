// SPDX-License-Identifier: MIT
// Rebuilds the Desktop app bundles into a Tendriller checkout, records what each was built from and
// rewrites Tendriller's manifest of the external ones.
//
//   npm run desktop-apps:build -- [ids…] [--tendriller ../tendriller]
//
// No ids: every app (--list names them). The slow compile of the puzzles and NetHack is
// kept in artifacts/desktop and reused while its sources are unchanged, so a bridge or design change
// repacks everything in minutes; Emscripten (~/emsdk/emsdk_env.sh or emcc on PATH) is needed only when
// the puzzles must be compiled.
//
//   --check            build nothing: say which bundles are stale (exit 1), with the command to run
//   --check-inputs     build nothing: verify every app in registry.ts can hash its Chronolog OS inputs (no Tendriller checkout needed)
//   --manifest         only rewrite desktop-assets.ts from the files
//   --force            recompile the shared stages even when their sources are unchanged
//   --adopt-artifacts  declare the existing artifacts/desktop builds current (refused for any whose
//                      sources are newer than the artifact): for the first run after provenance began
//   --list             the apps and where their bundles go
import { parseArgs } from 'node:util'
import { relative, resolve } from 'node:path'
import { buildDesktopApps, checkBundles, checkRegistryInputs, describeFindings } from './desktop-apps/bundles.ts'
import { defaultTendriller, templateDirs } from './desktop-apps/layout.ts'
import { manifestMismatches, writeManifest } from './desktop-apps/manifest.ts'
import { apps } from './desktop-apps/registry.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    tendriller: { type: 'string', default: defaultTendriller },
    check: { type: 'boolean', default: false },
    'check-inputs': { type: 'boolean', default: false },
    manifest: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    'adopt-artifacts': { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
})
const tendriller = resolve(values.tendriller)
const dirs = templateDirs(tendriller)
const here = (path: string) => relative(process.cwd(), path) || '.'

if (values.help) {
  console.log('Usage: npm run desktop-apps:build -- [ids…] [--tendriller DIR] [--check | --check-inputs | --manifest | --force | --adopt-artifacts | --list]')
} else if (values.list) {
  for (const app of apps) console.log(`${app.id.padEnd(11)} ${app.title.padEnd(20)} ${app.dir === 'inline' ? here(dirs.inline) : here(dirs.external)}  ${app.bundle.match}`)
} else if (values['check-inputs']) {
  const findings = await checkRegistryInputs({ ids: positionals.length ? positionals : undefined })
  if (!findings.length) console.log(`Every Desktop app in scripts/desktop-apps/registry.ts hashed its Chronolog OS inputs cleanly.`)
  else {
    console.error(findings.map(finding => `  ${finding.kind}: ${finding.file}: ${finding.detail}`).join('\n'))
    process.exitCode = 1
  }
} else if (values.manifest) {
  const result = await writeManifest(dirs)
  console.log(`${here(dirs.manifest)}: ${result.count} files; added ${result.added.length}, changed ${result.changed.length}, removed ${result.removed.length}`)
} else if (values.check) {
  const findings = await checkBundles({ tendriller, ids: positionals.length ? positionals : undefined })
  const manifest = await manifestMismatches(dirs)
  if (!findings.length && !manifest.length) console.log(`Every bundle in ${here(tendriller)} was built from the sources on disk and the manifest agrees with the files.`)
  else {
    console.error([describeFindings(findings, { chronologOs: null, tendriller: here(tendriller) }),
      ...manifest.map(problem => `  ${problem}`), manifest.length ? `Rewrite the manifest with: npm run desktop-apps:build -- --manifest --tendriller ${here(tendriller)}` : '']
      .filter(Boolean).join('\n'))
    process.exitCode = 1
  }
} else {
  const { built, failed } = await buildDesktopApps({
    tendriller, ids: positionals, force: values.force, adopt: values['adopt-artifacts'],
  })
  console.log(`Built ${built.map(entry => entry.id).join(', ') || 'nothing'}.`)
  if (failed.length) {
    console.error(`${failed.length} problem(s):\n` + failed.map(({ id, error }) => `  ${id}: ${(error as Error).message}`).join('\n'))
    process.exitCode = 1
  } else {
    console.log(`Review and commit in ${here(tendriller)}: git add docs/tutorial/templates/desktop docs/tutorial/templates/desktop-assets`)
  }
}
